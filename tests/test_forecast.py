"""Price list parsing, slot pricing and the Predbat forecast sensors."""

from datetime import date, datetime, timedelta, timezone

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_fire_time_changed

from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.util import dt as dt_util

from custom_components.solar_payback.const import DOMAIN
from custom_components.solar_payback.engine import Engine
from custom_components.solar_payback.prices import parse_price_items, slot_at
from custom_components.solar_payback.rates import RateSchedule, parse_schedule

from .test_integration import SOURCES, set_sources, tick

UTC = timezone.utc
TZ = timezone(timedelta(hours=1))
ANWB = [
    {"from": "2026-01-01", "energy_tax": 0.09161, "purchase_fee": 0.014876, "vat": 0.21,
     "net_metering": True, "net_metering_includes_purchase_fee": True},
    {"from": "2027-01-01", "energy_tax": 0.08802, "net_metering": False},
]


def vat(_day: date) -> float:
    return 0.21


# ------------------------------------------------------------------ parsing
def test_parse_start_end_and_timestamp_formats():
    a = parse_price_items(
        [{"start": "2026-11-25T10:00:00+01:00", "end": "2026-11-25T11:00:00+01:00", "price": 0.2},
         {"start": "2026-11-25T09:00:00+01:00", "end": "2026-11-25T10:00:00+01:00", "price": 0.1}],
        includes_vat=False, vat_for=vat)
    assert [s.spot_excl_vat for s in a] == [0.1, 0.2]  # sorted
    b = parse_price_items(
        [{"timestamp": "2026-11-25 09:00:00+00:00", "price": 0.121},
         {"timestamp": "2026-11-25 09:15:00+00:00", "price": 0.242}],
        includes_vat=True, vat_for=vat)
    assert b[0].end == datetime(2026, 11, 25, 9, 15, tzinfo=UTC)  # inferred from next
    assert b[1].end == datetime(2026, 11, 25, 9, 30, tzinfo=UTC)  # same length as previous
    assert b[0].spot_excl_vat == pytest.approx(0.1)
    c = parse_price_items([{"start": "2026-11-25T09:00:00+00:00", "value": 100}], False, vat, per_mwh=True)
    assert c[0].spot_excl_vat == pytest.approx(0.1)
    assert slot_at(b, datetime(2026, 11, 25, 9, 20, tzinfo=UTC)).spot_excl_vat == pytest.approx(0.2)
    assert slot_at(b, datetime(2026, 11, 25, 10, 0, tzinfo=UTC)) is None


# ------------------------------------------------------------- slot pricing
def anwb_engine(schedule=ANWB):
    e = Engine()
    e.schedule = RateSchedule(parse_schedule(schedule))
    e.export_keeps_vat = False
    e.rollover(datetime(2026, 12, 31, 12, tzinfo=TZ))
    return e


def test_slot_prices_net_metering_then_2027():
    e = anwb_engine()
    e.counters["grid_import_year"], e.counters["grid_export_year"] = 3000, 1000
    p_in, p_out = e.slot_prices(datetime(2026, 12, 31, 18, tzinfo=TZ), 0.20, None, None)
    assert p_in == pytest.approx((0.20 + 0.014876 + 0.09161) * 1.21)
    assert p_out == pytest.approx(0.20 + (0.09161 + 0.014876) * 1.21)  # VAT-registered: spot excl VAT
    p_in27, p_out27 = e.slot_prices(datetime(2027, 1, 1, 18, tzinfo=TZ), 0.20, None, None)
    assert p_in27 == pytest.approx((0.20 + 0.014876 + 0.08802) * 1.21)
    assert p_out27 == pytest.approx(0.20)
    # surplus: export above import this year -> no netting
    e.counters["grid_export_year"] = 4000
    assert e.slot_prices(datetime(2026, 12, 31, 18, tzinfo=TZ), 0.20, None, None)[1] == pytest.approx(0.20)


def test_slot_prices_bonus_window_and_cap():
    sched = [{"from": "2027-01-01", "energy_tax": 0.08802, "net_metering": False,
              "feed_in_bonus": [{"name": "b", "percent": 50, "from": "06:00", "until": "22:00",
                                 "max_kwh_per_year": 10}]}]
    e = anwb_engine(sched)
    e.rollover(datetime(2027, 1, 2, 12, tzinfo=TZ))
    assert e.slot_prices(datetime(2027, 1, 2, 19, tzinfo=TZ), 0.20, None, None)[1] == pytest.approx(0.30)
    assert e.slot_prices(datetime(2027, 1, 2, 23, tzinfo=TZ), 0.20, None, None)[1] == pytest.approx(0.20)
    e.bonus_kwh_year["b"] = 10  # cap used up
    assert e.slot_prices(datetime(2027, 1, 2, 19, tzinfo=TZ), 0.20, None, None)[1] == pytest.approx(0.20)


# --------------------------------------------------- Home Assistant, EnergyZero
def energyzero_service(hass, calls):
    """Fake energyzero.get_energy_prices with hourly prices (excl. VAT): 0.10 + hour/100."""

    async def handler(call: ServiceCall):
        calls.append(dict(call.data))
        start = dt_util.parse_datetime(call.data["start"])
        end = dt_util.parse_datetime(call.data["end"])
        if start.date() > dt_util.now().date() and dt_util.now().hour < 14:
            raise ValueError("tomorrow not published yet")
        out, t = [], dt_util.as_utc(start)
        while t < dt_util.as_utc(end):
            local = dt_util.as_local(t)
            out.append({"start": t.isoformat(), "end": (t + timedelta(hours=1)).isoformat(),
                        "price": round(0.10 + local.hour / 100, 4)})
            t += timedelta(hours=1)
        return {"prices": out}

    hass.services.async_register("energyzero", "get_energy_prices", handler,
                                 supports_response=SupportsResponse.ONLY)
    MockConfigEntry(domain="energyzero", entry_id="ez1").add_to_hass(hass)


async def setup_with(hass, schedule, extra=None):
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": "user"})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {**SOURCES, **(extra or {})})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"rate_schedule": schedule})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done()
    return result["result"]


async def test_energyzero_forecast_over_new_year(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2026-12-31 15:00:00+01:00")
    calls: list = []
    energyzero_service(hass, calls)
    set_sources(hass, imp=2000, load=2000, spot_incl_vat=0.999)  # sensor price must NOT be used
    entry = await setup_with(hass, ANWB)
    entry.runtime_data.engine.counters.update(grid_import_year=3000, grid_export_year=1000)
    await tick(hass, freezer, 60)
    assert calls and calls[0]["incl_vat"] is False and calls[0]["config_entry"] == "ez1"

    imp = hass.states.get("sensor.solar_battery_import_price_forecast")
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert imp.attributes["source"] == "energyzero"
    assert imp.attributes["slots"] == 48  # today + tomorrow (published after 14:00)
    by_start = {s["start"]: s["value"] for s in exp.attributes["raw_today"]}
    # 31 Dec 18:00: net metering -> feed-in worth spot + (tax + fee) incl VAT
    assert by_start["2026-12-31T18:00:00+01:00"] == pytest.approx(0.28 + (0.09161 + 0.014876) * 1.21, abs=1e-5)
    # 1 Jan 18:00: bare spot
    assert by_start["2027-01-01T18:00:00+01:00"] == pytest.approx(0.28, abs=1e-5)
    # state = current slot (15:00 -> spot 0.25), and the money uses the list, not the 0.999 sensor
    assert float(imp.state) == pytest.approx((0.25 + 0.014876 + 0.09161) * 1.21, abs=1e-4)
    assert float(hass.states.get("sensor.solar_battery_import_price_all_in").state) == pytest.approx(
        float(imp.state), abs=1e-4)

    # exact switch at the hour: 15:59:30 -> 16:00:01
    freezer.move_to("2026-12-31 15:59:30+01:00")
    async_fire_time_changed(hass); await hass.async_block_till_done()
    freezer.move_to("2026-12-31 16:00:01+01:00")
    async_fire_time_changed(hass); await hass.async_block_till_done()
    imp = hass.states.get("sensor.solar_battery_import_price_forecast")
    assert float(imp.state) == pytest.approx((0.26 + 0.014876 + 0.09161) * 1.21, abs=1e-4)
    assert float(hass.states.get("sensor.solar_battery_import_price_all_in").state) == pytest.approx(
        float(imp.state), abs=1e-4)


async def test_price_list_entity_source(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2027-03-10 12:00:00+01:00")
    today = dt_util.start_of_local_day()
    raw = [{"start": (today + timedelta(hours=h)).isoformat(),
            "end": (today + timedelta(hours=h + 1)).isoformat(),
            "value": round(0.121 * (1 + h / 10), 5)} for h in range(24)]
    hass.states.async_set("sensor.my_prices", "0.1", {"raw_today": raw, "unit_of_measurement": "€/kWh"})
    set_sources(hass)
    sched = [{"from": "2027-01-01", "energy_tax": 0.08802, "net_metering": False, "feed_in_credit": 0.02}]
    await setup_with(hass, sched, {"price_list_entity": "sensor.my_prices"})
    await tick(hass, freezer, 20)
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["source"] == "entity"
    noon = next(s for s in exp.attributes["raw_today"] if s["start"].startswith("2027-03-10T12:00"))
    # list includes VAT (default option on): spot = 0.121*2.2/1.21 = 0.22; + credit 0.02
    assert noon["value"] == pytest.approx(0.24, abs=1e-5)


# ------------------------------------------------- Nord Pool + price_interval
from custom_components.solar_payback.prices import PriceSlot, apply_interval  # noqa: E402

ANWB_TO_ZONNEPLAN = [
    {"from": "2026-01-01", "energy_tax": 0.09161, "purchase_fee": 0.014876, "vat": 0.21,
     "net_metering": True, "net_metering_includes_purchase_fee": True, "price_interval": "hour"},
    {"from": "2027-01-01", "energy_tax": 0.08802, "purchase_fee": 0.016529, "net_metering": False,
     "price_interval": "quarter_hour"},
]


def test_price_interval_parsing():
    p = parse_schedule(ANWB_TO_ZONNEPLAN)
    assert (p[0].price_interval, p[1].price_interval) == ("hour", "quarter_hour")
    assert parse_schedule([{"from": "2027-01-01", "price_interval": 15}])[0].price_interval == "quarter_hour"
    assert parse_schedule([{"from": "2027-01-01"}])[0].price_interval is None
    from custom_components.solar_payback.rates import RateScheduleError
    with pytest.raises(RateScheduleError, match="price_interval"):
        parse_schedule([{"from": "2027-01-01", "price_interval": "day"}])


def test_apply_interval_averages_only_hourly_days():
    def quarters(start, prices):
        return [PriceSlot(start + timedelta(minutes=15 * i), start + timedelta(minutes=15 * (i + 1)), p)
                for i, p in enumerate(prices)]

    # midday slots, so the local date is the same in any test time zone
    dec31 = quarters(datetime(2026, 12, 31, 12, 0, tzinfo=UTC), [0.1, 0.2, 0.3, 0.4])
    jan1 = quarters(datetime(2027, 1, 1, 12, 0, tzinfo=UTC), [0.5, 0.6, 0.7, 0.8])
    sched = RateSchedule(parse_schedule(ANWB_TO_ZONNEPLAN))
    out = apply_interval(dec31 + jan1, lambda d: sched.at(d).price_interval)
    assert len(out) == 1 + 4
    assert out[0].start == dec31[0].start and out[0].end == dec31[0].start + timedelta(hours=1)
    assert out[0].spot_excl_vat == pytest.approx(0.25)
    assert [s.spot_excl_vat for s in out[1:]] == pytest.approx([0.5, 0.6, 0.7, 0.8])
    # incomplete hour stays as published; None keeps everything
    assert apply_interval(dec31[:3], lambda d: "hour") == dec31[:3]
    assert apply_interval(dec31, lambda d: None) == dec31


def nordpool_service(hass, calls):
    async def handler(call: ServiceCall):
        calls.append(dict(call.data))
        day = date.fromisoformat(str(call.data["date"]))
        if day > dt_util.now().date() and dt_util.now().hour < 13:
            raise ValueError("tomorrow not published yet")
        t = dt_util.as_utc(datetime.combine(day, datetime.min.time(), dt_util.get_default_time_zone()))
        out = []
        for i in range(96):
            s = t + timedelta(minutes=15 * i)
            out.append({"start": s.isoformat(), "end": (s + timedelta(minutes=15)).isoformat(),
                        "price": 100.0 + (i % 4) * 10})  # EUR/MWh: 100,110,120,130 per hour
        return {"NL": out}

    hass.services.async_register("nordpool", "get_prices_for_date", handler,
                                 supports_response=SupportsResponse.ONLY)
    MockConfigEntry(domain="nordpool", entry_id="np1", data={"areas": ["NL"], "currency": "EUR"}).add_to_hass(hass)


async def test_nordpool_hourly_then_quarter_hour_from_new_year(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2026-12-31 15:00:00+01:00")
    np_calls: list = []
    ez_calls: list = []
    nordpool_service(hass, np_calls)
    energyzero_service(hass, ez_calls)  # installed too, but Nord Pool wins
    set_sources(hass)
    await setup_with(hass, ANWB_TO_ZONNEPLAN)
    await tick(hass, freezer, 20)
    assert np_calls and np_calls[0]["areas"] == "NL" and np_calls[0]["currency"] == "EUR"
    assert not ez_calls
    imp = hass.states.get("sensor.solar_battery_import_price_forecast")
    assert imp.attributes["source"] == "nordpool"
    assert imp.attributes["slots"] == 24 + 96  # 31 Dec hourly, 1 Jan per quarter
    by_start = {s["start"]: s["value"] for s in imp.attributes["raw_today"]}
    # 31 Dec 18:00 = average of 0.100..0.130 = 0.115
    assert by_start["2026-12-31T18:00:00+01:00"] == pytest.approx((0.115 + 0.014876 + 0.09161) * 1.21, abs=1e-5)
    assert "2026-12-31T18:15:00+01:00" not in by_start
    # 1 Jan 18:15 = own quarter price 0.110
    assert by_start["2027-01-01T18:15:00+01:00"] == pytest.approx((0.110 + 0.016529 + 0.08802) * 1.21, abs=1e-5)


# ------------------------------------------------------- price predictions
from custom_components.solar_payback.prices import dampen, predictions_after  # noqa: E402


def hours(start, prices, minutes=60):
    return [PriceSlot(start + timedelta(minutes=minutes * i), start + timedelta(minutes=minutes * (i + 1)), p)
            for i, p in enumerate(prices)]


def test_predictions_after_published_end():
    known = hours(datetime(2026, 12, 20, 10, tzinfo=UTC), [0.1, 0.1])  # until 12:00
    predicted = hours(datetime(2026, 12, 20, 9, tzinfo=UTC), [0.5] * 6)  # 09:00-15:00
    out = predictions_after(known, predicted, datetime(2026, 12, 20, 10, 30, tzinfo=UTC))
    assert [s.start.hour for s in out] == [12, 13, 14]  # never overlaps a published price
    # nothing published: from the current quarter hour; slots that are over are dropped
    out = predictions_after([], hours(datetime(2026, 12, 20, 9, tzinfo=UTC), [0.5] * 16, 15),
                            datetime(2026, 12, 20, 10, 20, tzinfo=UTC))
    assert out[0].start == datetime(2026, 12, 20, 10, 15, tzinfo=UTC) and len(out) == 11


def test_dampen_towards_daily_average():
    day1 = hours(datetime(2026, 12, 21, 8, tzinfo=UTC), [0.10, 0.30])  # mean 0.20
    day2 = hours(datetime(2026, 12, 22, 8, tzinfo=UTC), [0.40, 0.60])  # mean 0.50
    out = dampen(day1 + day2, 0.5)
    assert [s.spot_excl_vat for s in out] == pytest.approx([0.15, 0.25, 0.45, 0.55])
    assert [s.start for s in out] == [s.start for s in day1 + day2]
    assert dampen(day1, 0) == day1
    assert [s.spot_excl_vat for s in dampen(day1, 1)] == pytest.approx([0.20, 0.20])


# Bare rates, so the export value of a slot is exactly its spot price.
BARE = [{"from": "2026-01-01", "energy_tax": 0.1, "purchase_fee": 0.0, "vat": 0.0, "net_metering": False}]


def set_prediction(hass, value_for):
    """Fake EPEX Predictor 'Price prediction' sensor: quarter hours from today 00:00 for 3 days."""
    today = dt_util.start_of_local_day()
    prices = []
    for i in range(3 * 96):
        t = today + timedelta(minutes=15 * i)
        prices.append({"startsAt": t.isoformat(), "total": value_for(t)})
    hass.states.async_set("sensor.epex_prediction", str(prices[0]["total"]), {
        "prices": prices, "knownUntil": (today + timedelta(days=1)).isoformat(),
        "unit_of_measurement": "€/kWh"})


def day_night(t):
    return 0.30 if dt_util.as_local(t).hour >= 12 else 0.10  # daily mean 0.20


async def test_prediction_fills_tomorrow_until_published(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2026-12-20 11:00:00+01:00")
    nordpool_service(hass, [])
    set_prediction(hass, day_night)
    set_sources(hass)
    await setup_with(hass, BARE, {"price_prediction_entity": "sensor.epex_prediction"})
    await tick(hass, freezer, 20)

    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["source"] == "nordpool"
    assert exp.attributes["predicted_from"] == "2026-12-21T00:00:00+01:00"
    raw = exp.attributes["raw_today"]
    published = [s for s in raw if not s.get("predicted")]
    predicted = [s for s in raw if s.get("predicted")]
    assert len(published) == 96 and all(s["start"].startswith("2026-12-20") for s in published)
    assert predicted[0]["start"] == "2026-12-21T00:00:00+01:00"
    assert predicted[-1]["end"] == "2026-12-23T00:00:00+01:00"
    assert exp.attributes["predicted_slots"] == len(predicted) == 2 * 96
    by_start = {s["start"]: s["value"] for s in raw}
    assert by_start["2026-12-21T18:00:00+01:00"] == pytest.approx(0.30)  # predicted
    assert by_start["2026-12-20T18:15:00+01:00"] == pytest.approx(0.11)  # published wins today
    imp = hass.states.get("sensor.solar_battery_import_price_forecast")
    assert {s["start"]: s["value"] for s in imp.attributes["raw_today"]}[
        "2026-12-21T18:00:00+01:00"] == pytest.approx(0.30 + 0.1)  # rate schedule applied

    # a new prediction is picked up straight away
    set_prediction(hass, lambda t: 0.50)
    await hass.async_block_till_done()
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert {s["start"]: s["value"] for s in exp.attributes["raw_today"]}[
        "2026-12-21T18:00:00+01:00"] == pytest.approx(0.50)

    # 13:00: tomorrow is published and replaces the prediction
    freezer.move_to("2026-12-20 13:00:01+01:00")
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    await tick(hass, freezer, 20)
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["predicted_from"] == "2026-12-22T00:00:00+01:00"
    by_start = {s["start"]: s for s in exp.attributes["raw_today"]}
    assert by_start["2026-12-21T18:00:00+01:00"]["value"] == pytest.approx(0.10)
    assert "predicted" not in by_start["2026-12-21T18:00:00+01:00"]
    assert by_start["2026-12-22T18:00:00+01:00"]["predicted"] is True


async def test_prediction_damping_and_never_used_for_money(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2026-12-20 11:00:00+01:00")
    set_prediction(hass, day_night)
    set_sources(hass, spot_incl_vat=0.121)  # no Nord Pool/EnergyZero: money uses this sensor
    entry = await setup_with(hass, BARE, {"price_prediction_entity": "sensor.epex_prediction",
                                          "price_prediction_damping": 50})
    assert entry.options["price_prediction_damping"] == 50
    await tick(hass, freezer, 20)

    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["source"] == "none"
    raw = exp.attributes["raw_today"]
    assert raw and all(s["predicted"] for s in raw)
    assert raw[0]["start"] == "2026-12-20T11:00:00+01:00"  # nothing published: from now
    by_start = {s["start"]: s["value"] for s in raw}
    assert by_start["2026-12-21T06:00:00+01:00"] == pytest.approx(0.15)  # 0.10 pulled halfway to 0.20
    assert by_start["2026-12-21T18:00:00+01:00"] == pytest.approx(0.25)
    # the savings never run on a prediction: the current price comes from the spot sensor
    # (0.121 incl. 0 % VAT as configured by "includes VAT" -> 0.121 + tax 0.1)
    assert float(hass.states.get("sensor.solar_battery_import_price_all_in").state) == pytest.approx(
        0.121 + 0.1, abs=1e-4)


async def test_no_prediction_entity_leaves_forecast_unchanged(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2026-12-20 11:00:00+01:00")
    nordpool_service(hass, [])
    set_prediction(hass, day_night)  # present, but not selected
    set_sources(hass)
    entry = await setup_with(hass, BARE)
    assert "price_prediction_entity" not in entry.options
    assert "price_prediction_damping" not in entry.options
    await tick(hass, freezer, 20)
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["slots"] == 96 and exp.attributes["predicted_slots"] == 0
    assert exp.attributes["predicted_from"] is None
    assert not any("predicted" in s for s in exp.attributes["raw_today"])


async def test_prediction_kept_while_sensor_unavailable(hass: HomeAssistant, freezer) -> None:
    await hass.config.async_update(time_zone="Europe/Amsterdam")
    freezer.move_to("2026-12-20 11:00:00+01:00")
    nordpool_service(hass, [])
    set_prediction(hass, day_night)
    set_sources(hass)
    await setup_with(hass, BARE, {"price_prediction_entity": "sensor.epex_prediction"})
    await tick(hass, freezer, 20)
    hass.states.async_set("sensor.epex_prediction", "unavailable", {})
    await hass.async_block_till_done()
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["predicted_from"] == "2026-12-21T00:00:00+01:00"  # last prediction kept

    # tomorrow is published while the prediction is still unavailable: no overlap
    freezer.move_to("2026-12-20 13:00:01+01:00")
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    exp = hass.states.get("sensor.solar_battery_export_price_forecast")
    assert exp.attributes["predicted_from"] == "2026-12-22T00:00:00+01:00"
    starts = [s["start"] for s in exp.attributes["raw_today"]]
    assert len(starts) == len(set(starts))
