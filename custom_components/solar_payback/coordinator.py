"""Reads the source sensors, runs the engine and stores the state.

Energy is integrated on every state change of a source sensor (and on a
10 s heartbeat): the previous readings are held until the change (left
Riemann sum), so no reading of the source integration is skipped.
Grid import/export can come from real kWh counters (P1 meter) instead.
"""

from __future__ import annotations

from datetime import date, datetime
import logging
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import (
    STATE_UNAVAILABLE,
    STATE_UNKNOWN,
    SUN_EVENT_SUNRISE,
    SUN_EVENT_SUNSET,
)
from homeassistant.core import CALLBACK_TYPE, Event, EventStateChangedData, HomeAssistant, callback
from homeassistant.helpers.event import (
    async_track_state_change_event,
    async_track_time_change,
    async_track_time_interval,
)
from homeassistant.helpers.storage import Store
from homeassistant.helpers.sun import get_astral_event_date
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator
from homeassistant.util import dt as dt_util

from .const import (
    CONF_BATTERY_DISCHARGE,
    CONF_BATTERY_IN_USE_YEAR,
    CONF_EXPORT_KEEPS_VAT,
    CONF_GRID_EXPORT,
    CONF_GRID_EXPORT_ENERGY,
    CONF_GRID_IMPORT,
    CONF_GRID_IMPORT_ENERGY,
    CONF_HOUSE_LOAD,
    CONF_PREDICTION_DAMPING,
    CONF_PREDICTION_ENTITY,
    CONF_PRICE_LIST_ENTITY,
    CONF_RATE_SCHEDULE,
    CONF_SPOT_INCLUDES_VAT,
    CONF_SPOT_PRICE,
    DOMAIN,
    GRID_SOURCE_COUNTERS,
    GRID_SOURCE_POWER,
    GRID_SOURCE_POWER_FALLBACK,
    MAX_COUNTER_STEP_KWH,
    MAX_GAP,
    NOTIFY_INTERVAL,
    POWER_SOURCES,
    PRICE_SOURCE_ENERGYZERO,
    PRICE_SOURCE_ENTITY,
    PRICE_SOURCE_NONE,
    PRICE_SOURCE_NORDPOOL,
    PRICE_MAX_AGE,
    SAVE_DELAY_SECONDS,
    STORAGE_VERSION,
    TICK_INTERVAL,
)
from .engine import Engine, Inputs
from .prices import (
    PriceSlot,
    apply_interval,
    dampen,
    fetch_energyzero_prices,
    fetch_nordpool_prices,
    predictions_after,
    read_entity_prices,
    slot_at,
)
from .rates import DEFAULT_SCHEDULE, RateSchedule, parse_schedule

_LOGGER = logging.getLogger(__name__)

_POWER_FACTORS = {"W": 1.0, "kW": 1000.0, "MW": 1_000_000.0}
_ENERGY_FACTORS = {"Wh": 0.001, "kWh": 1.0, "MWh": 1000.0}


def _as_list(value: Any) -> list[str]:
    if not value:
        return []
    return [value] if isinstance(value, str) else list(value)


class SolarPaybackCoordinator(DataUpdateCoordinator[None]):
    """Owns the engine; entities read from ``coordinator.engine``."""

    config_entry: ConfigEntry

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        super().__init__(hass, _LOGGER, name=DOMAIN, config_entry=entry)
        self._store: Store[dict] = Store(hass, STORAGE_VERSION, f"{DOMAIN}.{entry.entry_id}")
        self.engine = Engine()
        self._unsubs: list[CALLBACK_TYPE] = []
        # Held readings since ``_held_at`` (None = unavailable)
        self._held: dict[str, float | None] = {}
        self._held_price: float | None = None
        self._held_at: datetime | None = None
        self._last_price: float | None = None
        self._last_price_at: datetime | None = None
        self._counter_last: dict[str, float] = {}
        self._last_notify: datetime | None = None
        self.input_problem: str | None = None
        self._sun_cache: dict[date, tuple[datetime | None, datetime | None]] = {}
        self.price_slots: list[PriceSlot] = []
        self.price_source: str = PRICE_SOURCE_NONE
        self._price_list_entity: str | None = entry.options.get(CONF_PRICE_LIST_ENTITY) or None
        # Predicted prices after the published ones: Predbat forecast only, never the money.
        self.predicted_slots: list[PriceSlot] = []
        self._prediction_entity: str | None = entry.options.get(CONF_PREDICTION_ENTITY) or None
        self._prediction_damping = float(entry.options.get(CONF_PREDICTION_DAMPING) or 0) / 100
        self.grid_source: str = GRID_SOURCE_POWER

        options = entry.options
        self._import_counters = _as_list(options.get(CONF_GRID_IMPORT_ENERGY))
        self._export_counters = _as_list(options.get(CONF_GRID_EXPORT_ENERGY))
        self._use_counters = bool(self._import_counters and self._export_counters)

    # ------------------------------------------------------------- lifecycle
    async def async_initialize(self) -> None:
        """Load stored counters and apply the configuration."""
        data = await self._store.async_load()
        self.engine = Engine(data)
        options = self.config_entry.options
        self.engine.schedule = RateSchedule(
            parse_schedule(options.get(CONF_RATE_SCHEDULE, DEFAULT_SCHEDULE))
        )
        self.engine.export_keeps_vat = bool(options.get(CONF_EXPORT_KEEPS_VAT, False))
        year = options.get(CONF_BATTERY_IN_USE_YEAR)
        self.engine.battery_in_use_year = int(year) if year else None
        self.engine.rollover(dt_util.now())

    @callback
    def async_start(self) -> None:
        """Start listening to the sources."""
        now = dt_util.utcnow()
        self._refresh_held(now)
        self._rebaseline_counters()
        options = self.config_entry.options
        watched = [options[k] for k in POWER_SOURCES if options.get(k)]
        watched += [options[CONF_SPOT_PRICE]] if options.get(CONF_SPOT_PRICE) else []
        watched += self._import_counters + self._export_counters
        self._unsubs.append(
            async_track_state_change_event(self.hass, watched, self._async_source_changed)
        )
        self._unsubs.append(
            async_track_time_interval(self.hass, self._async_heartbeat, TICK_INTERVAL)
        )
        # Price list: refresh at every quarter hour (also switches prices on time)
        self._unsubs.append(
            async_track_time_change(
                self.hass, self._async_quarter_hour, minute=[0, 15, 30, 45], second=1
            )
        )
        if self._price_list_entity:
            self._unsubs.append(
                async_track_state_change_event(
                    self.hass, [self._price_list_entity], self._async_price_list_changed
                )
            )
        if self._prediction_entity:
            self._unsubs.append(
                async_track_state_change_event(
                    self.hass, [self._prediction_entity], self._async_prediction_changed
                )
            )
        self.config_entry.async_create_background_task(
            self.hass, self.async_refresh_prices(), f"{DOMAIN} initial price list"
        )

    async def async_stop(self) -> None:
        """Stop listening and write the state to disk."""
        while self._unsubs:
            self._unsubs.pop()()
        await self._store.async_save(self.engine.to_dict())

    async def _async_update_data(self) -> None:
        """Not polled; updates are pushed."""
        return None

    @callback
    def async_save_soon(self) -> None:
        """Schedule a (debounced) write to disk."""
        self._store.async_delay_save(self.engine.to_dict, SAVE_DELAY_SECONDS)

    @callback
    def async_notify(self) -> None:
        """Push the current state to all entities."""
        self._last_notify = dt_util.utcnow()
        self.async_set_updated_data(None)

    # --------------------------------------------------------------- reading
    def _state_float(self, entity_id: str | None) -> tuple[float, str] | None:
        state = self.hass.states.get(entity_id) if entity_id else None
        if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
            return None
        try:
            return float(state.state), str(state.attributes.get("unit_of_measurement", ""))
        except ValueError:
            return None

    def _read_power(self, key: str) -> float | None:
        reading = self._state_float(self.config_entry.options.get(key))
        if reading is None:
            return None
        value, unit = reading
        return max(value * _POWER_FACTORS.get(unit, 1.0), 0.0)

    def _read_energy(self, entity_id: str) -> float | None:
        reading = self._state_float(entity_id)
        if reading is None:
            return None
        value, unit = reading
        return value * _ENERGY_FACTORS.get(unit, 1.0)

    # ------------------------------------------------------------ price list
    def _vat_for(self, day: date) -> float:
        return self.engine.schedule.at(day).vat

    async def async_refresh_prices(self) -> None:
        """Reload today's/tomorrow's prices; keep the old list if this fails."""
        slots: list[PriceSlot] | None = None
        source = PRICE_SOURCE_NONE
        if self._price_list_entity:
            slots = read_entity_prices(
                self.hass,
                self._price_list_entity,
                bool(self.config_entry.options.get(CONF_SPOT_INCLUDES_VAT, True)),
                self._vat_for,
            )
            source = PRICE_SOURCE_ENTITY
        else:
            slots = await fetch_nordpool_prices(self.hass, self._vat_for)
            source = PRICE_SOURCE_NORDPOOL
            if not slots:
                slots = await fetch_energyzero_prices(self.hass, self._vat_for)
                source = PRICE_SOURCE_ENERGYZERO
        if slots:
            slots = apply_interval(slots, lambda day: self.engine.schedule.at(day).price_interval)
            self.price_slots = slots
            self.price_source = source
        else:
            # Drop slots that are over; keep the rest until a refresh works.
            now = dt_util.utcnow()
            self.price_slots = [s for s in self.price_slots if s.end > now]
            if not self.price_slots:
                self.price_source = PRICE_SOURCE_NONE
        self._refresh_predictions()

    def _refresh_predictions(self) -> None:
        """Predicted spot prices for the time after the last published slot.

        Read from the prediction sensor (e.g. EPEX Predictor, set up without
        surcharge and tax, so it gives the bare spot price excl. VAT).
        """
        if not self._prediction_entity:
            self.predicted_slots = []
            return
        slots = read_entity_prices(self.hass, self._prediction_entity, False, self._vat_for)
        if not slots:
            # Keep the last prediction until the sensor is back, minus what is
            # over or has been published meanwhile.
            self.predicted_slots = predictions_after(
                self.price_slots, self.predicted_slots, dt_util.utcnow()
            )
            return
        slots = apply_interval(slots, lambda day: self.engine.schedule.at(day).price_interval)
        slots = predictions_after(self.price_slots, slots, dt_util.utcnow())
        self.predicted_slots = dampen(slots, self._prediction_damping)

    async def _async_quarter_hour(self, now: datetime) -> None:
        await self.async_refresh_prices()
        self._integrate(dt_util.utcnow())
        self.async_notify()

    @callback
    def _async_price_list_changed(self, event: Event[EventStateChangedData]) -> None:
        self.config_entry.async_create_background_task(
            self.hass, self.async_refresh_prices(), f"{DOMAIN} price list update"
        )

    @callback
    def _async_prediction_changed(self, event: Event[EventStateChangedData]) -> None:
        # Only re-read the prediction; published prices refresh on their own schedule.
        self._refresh_predictions()
        self.async_notify()

    @property
    def predicted_from(self) -> datetime | None:
        """Start of the first predicted slot in the forecast, if any."""
        return self.predicted_slots[0].start if self.predicted_slots else None

    def forecast(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Import and export price per slot (EUR/kWh) in Predbat's raw_today format.

        Published slots first, then predicted ones (marked ``predicted: true``).
        """
        imports: list[dict[str, Any]] = []
        exports: list[dict[str, Any]] = []
        known = [(slot, False) for slot in self.price_slots]
        predicted = [(slot, True) for slot in self.predicted_slots]
        for slot, is_predicted in known + predicted:
            start = dt_util.as_local(slot.start)
            rise, sets = self._sun_times(start)
            p_in, p_out = self.engine.slot_prices(start, slot.spot_excl_vat, rise, sets)
            end = dt_util.as_local(slot.end).isoformat()
            item_in = {"start": start.isoformat(), "end": end, "value": round(p_in, 5)}
            item_out = {"start": start.isoformat(), "end": end, "value": round(p_out, 5)}
            if is_predicted:
                item_in["predicted"] = item_out["predicted"] = True
            imports.append(item_in)
            exports.append(item_out)
        return imports, exports

    def _read_spot_price(self, now: datetime) -> float | None:
        """Spot price in EUR/kWh excl. VAT: from the price list when it covers
        ``now`` (exact slot switching), else the price sensor (last good value
        if briefly missing)."""
        slot = slot_at(self.price_slots, now)
        if slot is not None:
            self._last_price, self._last_price_at = slot.spot_excl_vat, now
            return slot.spot_excl_vat
        options = self.config_entry.options
        reading = self._state_float(options.get(CONF_SPOT_PRICE))
        if reading is not None:
            value, unit = reading
            if "MWh" in unit:
                value /= 1000
            if options.get(CONF_SPOT_INCLUDES_VAT, True):
                value /= 1 + self.engine.schedule.at(dt_util.as_local(now).date()).vat
            self._last_price, self._last_price_at = value, now
            return value
        if self._last_price_at is not None and now - self._last_price_at <= PRICE_MAX_AGE:
            return self._last_price
        return None

    def _sun_times(self, local_when: datetime) -> tuple[datetime | None, datetime | None]:
        """Local sunrise/sunset for that day (cached) for bonus windows."""
        day = local_when.date()
        if day not in self._sun_cache:
            try:
                rise = get_astral_event_date(self.hass, SUN_EVENT_SUNRISE, day)
                sets = get_astral_event_date(self.hass, SUN_EVENT_SUNSET, day)
            except (ValueError, AttributeError):  # e.g. polar day/night
                rise = sets = None
            if len(self._sun_cache) > 7:
                self._sun_cache.clear()
            self._sun_cache[day] = (
                dt_util.as_local(rise) if rise else None,
                dt_util.as_local(sets) if sets else None,
            )
        return self._sun_cache[day]

    def _refresh_held(self, now: datetime) -> None:
        self._held = {key: self._read_power(key) for key in POWER_SOURCES}
        self._held_price = self._read_spot_price(now)
        self._held_at = now

    def _rebaseline_counters(self) -> None:
        self._counter_last = {}
        for entity_id in self._import_counters + self._export_counters:
            value = self._read_energy(entity_id)
            if value is not None:
                self._counter_last[entity_id] = value

    def _counter_deltas(self) -> tuple[float, float] | None:
        """kWh imported/exported since the last call, or None if unusable."""
        values: dict[str, float] = {}
        for entity_id in self._import_counters + self._export_counters:
            value = self._read_energy(entity_id)
            if value is None or entity_id not in self._counter_last:
                self._rebaseline_counters()
                return None
            values[entity_id] = value
        deltas = {eid: values[eid] - self._counter_last[eid] for eid in values}
        if any(d < 0 or d > MAX_COUNTER_STEP_KWH for d in deltas.values()):
            _LOGGER.warning("Ignoring implausible P1 counter step: %s", deltas)
            self._counter_last = values
            return None
        self._counter_last = values
        return (
            sum(deltas[e] for e in self._import_counters),
            sum(deltas[e] for e in self._export_counters),
        )

    # ----------------------------------------------------------- integration
    @callback
    def _integrate(self, now: datetime) -> None:
        """Integrate the held readings from ``_held_at`` to ``now``, then refresh."""
        start = self._held_at or now
        dt_seconds = max((now - start).total_seconds(), 0.0)
        local_now = dt_util.as_local(now)
        rolled = False

        if dt_seconds > MAX_GAP.total_seconds():
            # HA was busy or stopped: don't guess what happened meanwhile.
            self._rebaseline_counters()
            rolled = self.engine.rollover(local_now)
        else:
            missing = [key for key, value in self._held.items() if value is None]
            imp_kwh = exp_kwh = None
            if self._use_counters:
                deltas = self._counter_deltas()
                if deltas is not None:
                    imp_kwh, exp_kwh = deltas
                    self.grid_source = GRID_SOURCE_COUNTERS
                else:
                    self.grid_source = GRID_SOURCE_POWER_FALLBACK
            if missing:
                self.input_problem = f"unavailable: {', '.join(missing)}"
                rolled = self.engine.rollover(local_now)
            else:
                self.input_problem = None if self._held_price is not None else "no price"
                sunrise, sunset = self._sun_times(local_now)
                rolled = self.engine.step(
                    local_now,
                    dt_seconds / 3600,
                    Inputs(
                        battery_discharge_w=self._held[CONF_BATTERY_DISCHARGE],
                        grid_import_w=self._held[CONF_GRID_IMPORT],
                        grid_export_w=self._held[CONF_GRID_EXPORT],
                        load_w=self._held[CONF_HOUSE_LOAD],
                        spot_excl_vat=self._held_price,
                        sunrise=sunrise,
                        sunset=sunset,
                    ),
                    grid_import_kwh=imp_kwh,
                    grid_export_kwh=exp_kwh,
                )

        self._refresh_held(now)
        if self._held_price is not None:
            # Show the price that applies from now on (the step above used the
            # previous reading), so displayed prices switch exactly at slot starts.
            rise, sets = self._sun_times(local_now)
            p_in, p_out = self.engine.slot_prices(local_now, self._held_price, rise, sets)
            self.engine.last.import_price, self.engine.last.export_price = p_in, p_out
        self.async_save_soon()
        if (
            rolled
            or self._last_notify is None
            or now - self._last_notify >= NOTIFY_INTERVAL
        ):
            self.async_notify()

    @callback
    def _async_source_changed(self, event: Event[EventStateChangedData]) -> None:
        self._integrate(dt_util.utcnow())

    @callback
    def _async_heartbeat(self, now: datetime) -> None:
        self._integrate(dt_util.utcnow())
