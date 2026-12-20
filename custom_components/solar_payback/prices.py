"""Price lists (today + tomorrow) for exact current prices and Predbat forecasts.

Sources, in order:
1. A sensor chosen in the options whose attributes hold a list of slots
   (``raw_today``/``raw_tomorrow``, ``prices``, ``forecast`` or ``data``),
   each with a start, optional end and a ``value``/``price``.
2. Otherwise the Nord Pool integration (quarter-hour day-ahead prices), via
   ``nordpool.get_prices_for_date`` (EUR/MWh, excluding VAT).
3. Otherwise the EnergyZero integration (also used by ANWB Energie), via its
   ``energyzero.get_energy_prices`` action, requested excluding VAT.

Afterwards :func:`apply_interval` merges quarter-hour slots into hourly
averages on days whose rate period says the supplier bills per hour
(``price_interval: hour``), so the switch follows the rate schedule.

Optionally a prediction sensor (e.g. the EPEX Predictor integration) fills
the time after the last published slot, see :func:`predictions_after`. Those
slots only go to the Predbat forecast sensors, never into the payback money.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta
import logging
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.util import dt as dt_util

_LOGGER = logging.getLogger(__name__)

ENERGYZERO_DOMAIN = "energyzero"
NORDPOOL_DOMAIN = "nordpool"
NORDPOOL_PREFERRED_AREA = "NL"
LIST_ATTRIBUTES = ("raw_today", "raw_tomorrow", "prices", "forecast", "data")
START_KEYS = ("start", "timestamp", "from", "startsAt", "start_time")
END_KEYS = ("end", "till", "to", "endsAt", "end_time")
VALUE_KEYS = ("value", "price", "total", "price_eur_kwh")


@dataclass(frozen=True)
class PriceSlot:
    """Spot price (EUR/kWh excl. VAT) for [start, end) in UTC."""

    start: datetime
    end: datetime
    spot_excl_vat: float


def _first(item: dict[str, Any], keys: Iterable[str]) -> Any:
    for key in keys:
        if key in item and item[key] is not None:
            return item[key]
    return None


def _as_utc(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, str):
        dt = dt_util.parse_datetime(value)
    else:
        return None
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=dt_util.get_default_time_zone())
    return dt_util.as_utc(dt)


def parse_price_items(
    items: Iterable[Any],
    includes_vat: bool,
    vat_for: Callable[[date], float],
    per_mwh: bool = False,
) -> list[PriceSlot]:
    """Turn a list of price dicts into sorted, de-duplicated slots."""
    raw: list[tuple[datetime, datetime | None, float]] = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        start = _as_utc(_first(item, START_KEYS))
        value = _first(item, VALUE_KEYS)
        if start is None or value is None:
            continue
        try:
            price = float(value)
        except (TypeError, ValueError):
            continue
        if per_mwh:
            price /= 1000
        if includes_vat:
            price /= 1 + vat_for(dt_util.as_local(start).date())
        raw.append((start, _as_utc(_first(item, END_KEYS)), price))

    raw.sort(key=lambda r: r[0])
    slots: list[PriceSlot] = []
    seen: set[datetime] = set()
    for idx, (start, end, price) in enumerate(raw):
        if start in seen:
            continue
        seen.add(start)
        if end is None or end <= start:
            if idx + 1 < len(raw) and raw[idx + 1][0] > start:
                end = raw[idx + 1][0]
            elif slots:
                end = start + (slots[-1].end - slots[-1].start)
            else:
                end = start + timedelta(hours=1)
        slots.append(PriceSlot(start, end, price))
    return slots


def read_entity_prices(
    hass: HomeAssistant, entity_id: str, includes_vat: bool, vat_for: Callable[[date], float]
) -> list[PriceSlot] | None:
    """Read a price list from a sensor's attributes, or None if there is none."""
    state = hass.states.get(entity_id)
    if state is None:
        return None
    items: list[Any] = []
    for attr in LIST_ATTRIBUTES:
        value = state.attributes.get(attr)
        if isinstance(value, list):
            items.extend(value)
    if not items:
        return None
    unit = str(state.attributes.get("unit_of_measurement", ""))
    return parse_price_items(items, includes_vat, vat_for, per_mwh="MWh" in unit)


def energyzero_entry_id(hass: HomeAssistant) -> str | None:
    """The first EnergyZero (or ANWB Energie) config entry, if installed."""
    entries = hass.config_entries.async_entries(ENERGYZERO_DOMAIN)
    return entries[0].entry_id if entries else None


async def _energyzero_call(
    hass: HomeAssistant, entry_id: str, start: datetime, end: datetime
) -> list[Any]:
    response = await hass.services.async_call(
        ENERGYZERO_DOMAIN,
        "get_energy_prices",
        {
            "config_entry": entry_id,
            "start": start.isoformat(),
            "end": end.isoformat(),
            "incl_vat": False,
        },
        blocking=True,
        return_response=True,
    )
    prices = (response or {}).get("prices") if isinstance(response, dict) else None
    return prices if isinstance(prices, list) else []


async def fetch_energyzero_prices(
    hass: HomeAssistant, vat_for: Callable[[date], float]
) -> list[PriceSlot] | None:
    """Today's and (when published) tomorrow's spot prices excl. VAT."""
    entry_id = energyzero_entry_id(hass)
    if entry_id is None or not hass.services.has_service(ENERGYZERO_DOMAIN, "get_energy_prices"):
        return None
    today = dt_util.start_of_local_day()
    items: list[Any] = []
    try:
        items += await _energyzero_call(hass, entry_id, today, today + timedelta(days=1, seconds=-1))
    except (HomeAssistantError, ValueError) as err:
        _LOGGER.debug("EnergyZero prices for today unavailable: %s", err)
        return None
    try:  # tomorrow is published around 14:00; failing before that is normal
        items += await _energyzero_call(
            hass, entry_id, today + timedelta(days=1), today + timedelta(days=2, seconds=-1)
        )
    except (HomeAssistantError, ValueError) as err:
        _LOGGER.debug("EnergyZero prices for tomorrow not yet available: %s", err)
    return parse_price_items(items, includes_vat=False, vat_for=vat_for) or None


def nordpool_entry(hass: HomeAssistant) -> tuple[str, str | None] | None:
    """(entry_id, area) of the first Nord Pool config entry, preferring area NL."""
    entries = hass.config_entries.async_entries(NORDPOOL_DOMAIN)
    if not entries:
        return None
    entry = entries[0]
    areas = [str(a) for a in (entry.data.get("areas") or [])]
    area = NORDPOOL_PREFERRED_AREA if NORDPOOL_PREFERRED_AREA in areas else (areas[0] if areas else None)
    return entry.entry_id, area


async def _nordpool_call(hass: HomeAssistant, entry_id: str, area: str | None, day: date) -> list[Any]:
    data: dict[str, Any] = {"config_entry": entry_id, "date": day.isoformat(), "currency": "EUR"}
    if area:
        data["areas"] = area
    response = await hass.services.async_call(
        NORDPOOL_DOMAIN, "get_prices_for_date", data, blocking=True, return_response=True
    )
    if not isinstance(response, dict) or not response:
        return []
    items = response.get(area) if area else None
    if items is None:
        items = next(iter(response.values()))
    return items if isinstance(items, list) else []


async def fetch_nordpool_prices(
    hass: HomeAssistant, vat_for: Callable[[date], float]
) -> list[PriceSlot] | None:
    """Today's and (when published) tomorrow's quarter-hour spot prices excl. VAT."""
    found = nordpool_entry(hass)
    if found is None or not hass.services.has_service(NORDPOOL_DOMAIN, "get_prices_for_date"):
        return None
    entry_id, area = found
    today = dt_util.now().date()
    try:
        items = await _nordpool_call(hass, entry_id, area, today)
    except (HomeAssistantError, ValueError) as err:
        _LOGGER.debug("Nord Pool prices for today unavailable: %s", err)
        return None
    try:  # tomorrow is published around 13:00-14:00; failing before that is normal
        items += await _nordpool_call(hass, entry_id, area, today + timedelta(days=1))
    except (HomeAssistantError, ValueError) as err:
        _LOGGER.debug("Nord Pool prices for tomorrow not yet available: %s", err)
    return parse_price_items(items, includes_vat=False, vat_for=vat_for, per_mwh=True) or None


def apply_interval(
    slots: list[PriceSlot], interval_for: Callable[[date], str | None]
) -> list[PriceSlot]:
    """Average shorter slots per clock hour on days billed per hour.

    ``interval_for(local_date)`` returns ``"hour"``, ``"quarter_hour"`` or None
    (keep the slots as published). An hour is only merged when its slots cover
    the whole hour; slots are never split.
    """
    out: list[PriceSlot] = []
    group: list[PriceSlot] = []

    def flush() -> None:
        if not group:
            return
        hour = group[0].start.replace(minute=0, second=0, microsecond=0)
        covered = sum((s.end - s.start).total_seconds() for s in group)
        if len(group) > 1 and covered == 3600 and group[-1].end == hour + timedelta(hours=1):
            avg = sum(s.spot_excl_vat * (s.end - s.start).total_seconds() for s in group) / covered
            out.append(PriceSlot(hour, hour + timedelta(hours=1), avg))
        else:
            out.extend(group)
        group.clear()

    for slot in slots:
        hourly = interval_for(dt_util.as_local(slot.start).date()) == "hour"
        if not hourly or slot.end - slot.start >= timedelta(hours=1):
            flush()
            out.append(slot)
            continue
        if group and slot.start.replace(minute=0, second=0, microsecond=0) != group[0].start.replace(
            minute=0, second=0, microsecond=0
        ):
            flush()
        group.append(slot)
    flush()
    return out


def predictions_after(
    known: list[PriceSlot], predicted: list[PriceSlot], now: datetime
) -> list[PriceSlot]:
    """Predicted slots that start where the published prices end.

    Only slots starting at or after the end of the last known slot (or at the
    current slot when nothing is known) are kept, so a published price always
    wins and the two lists never overlap. Slots that are already over are dropped.
    """
    now = dt_util.as_utc(now)
    if known:
        cutoff = max(s.end for s in known)
    else:
        cutoff = now.replace(minute=now.minute // 15 * 15, second=0, microsecond=0)
    return [s for s in predicted if s.start >= cutoff and s.end > now]


def dampen(slots: list[PriceSlot], fraction: float) -> list[PriceSlot]:
    """Pull predicted prices towards their daily average by ``fraction`` (0..1).

    A prediction gets the daily shape right more often than the exact height
    of a peak or dip; damping makes Predbat less eager to cycle the battery for
    a predicted price spread that may not happen. 0 leaves the slots unchanged.
    """
    fraction = min(max(fraction, 0.0), 1.0)
    if not slots or fraction == 0:
        return list(slots)
    by_day: dict[date, list[PriceSlot]] = {}
    for slot in slots:
        by_day.setdefault(dt_util.as_local(slot.start).date(), []).append(slot)
    out: list[PriceSlot] = []
    for day_slots in by_day.values():
        seconds = sum((s.end - s.start).total_seconds() for s in day_slots)
        mean = sum(s.spot_excl_vat * (s.end - s.start).total_seconds() for s in day_slots) / seconds
        out.extend(
            PriceSlot(s.start, s.end, s.spot_excl_vat + (mean - s.spot_excl_vat) * fraction)
            for s in day_slots
        )
    return out


def slot_at(slots: list[PriceSlot], when: datetime) -> PriceSlot | None:
    """The slot containing ``when`` (UTC or aware), if any."""
    when = dt_util.as_utc(when)
    for slot in slots:
        if slot.start <= when < slot.end:
            return slot
    return None
