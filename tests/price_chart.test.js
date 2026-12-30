// Tests for the price chart card's data and model code, on plain Node (run by tests/test_price_chart.py).
// The drawing needs a browser; everything it draws from is checked here.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Just enough of a browser for the card file to load.
const registry = {};
globalThis.HTMLElement = class {};
globalThis.customElements = { get: (n) => registry[n], define: (n, c) => { registry[n] = c; } };
globalThis.window = globalThis;
globalThis.document = { createElement: () => ({ getContext: () => null }) };
console.info = () => {};
const file = path.join(__dirname, "..", "custom_components", "solar_payback", "frontend", "solar-payback-price-chart.js");
vm.runInThisContext(fs.readFileSync(file, "utf8"), { filename: file });
const Card = registry["solar-payback-price-chart"];
assert.ok(Card, "card registered");
assert.ok(registry["solar-payback-price-chart-editor"], "editor registered");
const { seriesFromRows, readSeries, chartModel, chartOptions, makeZone, holdAverage, C } = Card._internals;

const HOUR = 3600000;
const AMS = makeZone("Europe/Amsterdam");
const at = (iso) => Date.parse(iso);
const theme = { text: C.parse("#e1e1e1"), muted: C.parse("#9b9b9b"), primary: C.parse("#03a9f4"), card: C.parse("#1c1c1c"), dark: true, font: "sans-serif" };
const opts = (config) => chartOptions(config || {}, theme);
let checks = 0;
const test = (name, fn) => {
  try {
    fn();
    checks++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
};

/** Quarter-hour buy and sell prices from local midnight: 0.30, 0.31, 0.32, 0.33 each hour; predicted from a time on. */
function quarterHours(now, hours, predictedFrom) {
  const day = AMS.startOfDay(now);
  const buy = [], sell = [];
  for (let q = 0; q < hours * 4; q++) {
    const s = day + q * 900000;
    const p = predictedFrom !== undefined && s >= predictedFrom;
    buy.push({ start: s, end: s + 900000, value: 0.3 + (q % 4) / 100, predicted: p });
    sell.push({ start: s, end: s + 900000, value: 0.1, predicted: p });
  }
  return { buy, sell, forecast: [], actual: [], liveKw: NaN, liveAt: 0, loaded: true };
}

test("rows: sorting, duplicates and inferred ends", () => {
  const s = seriesFromRows([[3600000, 0, 2], [0, 0, 1], [0, 0, 9], [90000000, 0, 3]], 900000);
  assert.equal(s.length, 3);
  assert.equal(s[0].value, 1, "first row for a start wins");
  assert.equal(s[0].end, 3600000, "end at next start");
  assert.equal(s[1].end, 7200000, "end before a gap uses the usual length");
  assert.equal(s[2].end, 93600000, "last end uses the usual length");
});

test("attributes: raw_today with predicted slots, Solcast and number strings", () => {
  const hass = {
    states: {
      "sensor.buy": { state: "0.3", attributes: { raw_today: [
        { start: "2026-12-20T23:00:00+01:00", end: "2026-12-21T00:00:00+01:00", value: 0.31 },
        { start: "2026-12-21T00:00:00+01:00", end: "2026-12-21T01:00:00+01:00", value: "0.25", predicted: true },
        { start: "bad", value: 1 },
      ] } },
      "sensor.fc": { state: "1", attributes: { detailedForecast: [
        { period_start: "2026-12-21T10:00:00+01:00", pv_estimate: 1.5 },
        { period_start: "2026-12-21T10:30:00+01:00", pv_estimate: 2.0 },
      ] } },
    },
  };
  const buy = readSeries(hass, ["sensor.buy", "sensor.missing"], HOUR);
  assert.equal(buy.length, 2);
  assert.equal(buy[0].predicted, false);
  assert.equal(buy[1].predicted, true);
  assert.equal(buy[1].value, 0.25);
  const fc = readSeries(hass, ["sensor.fc"], 30 * 60000);
  assert.equal(fc[1].end - fc[1].start, 30 * 60000, "Solcast half hours");
});

test("time zone: midnights, hours and the short spring day", () => {
  const t = at("2026-12-09T17:52:00+01:00");
  assert.equal(AMS.startOfDay(t), at("2026-12-09T00:00:00+01:00"));
  assert.equal(AMS.floorTo(t, HOUR), at("2026-12-09T17:00:00+01:00"));
  assert.equal(AMS.hourOfDay(t), 17);
  const spring = at("2027-03-28T12:00:00+02:00");
  const d = AMS.startOfDay(spring);
  assert.equal(AMS.addDays(d, 1) - d, 23 * HOUR, "spring forward day has 23 hours");
  const m = chartModel(quarterHours(spring, 23), opts({ span: "today" }), spring, AMS);
  assert.equal(m.buy.length, 23);
});

test("hourly bars, current hour and midnight", () => {
  const now = at("2026-12-09T17:52:00+01:00");
  const m = chartModel(quarterHours(now, 48), opts({ span: "today_tomorrow" }), now, AMS);
  assert.equal(m.buy.length, 48);
  assert.ok(Math.abs(m.buy[0].value - 0.315) < 1e-9, "hourly mean of four quarters");
  assert.equal(m.buy[0].start, at("2026-12-09T00:00:00+01:00"));
  assert.equal(m.current, 17);
  assert.deepEqual(m.midnights, [at("2026-12-10T00:00:00+01:00")]);
  const q = chartModel(quarterHours(now, 48), opts({ span: "today_tomorrow", resolution: "native" }), now, AMS);
  assert.equal(q.buy.length, 192);
  assert.equal(q.current, 17 * 4 + 3);
});

test("time spans", () => {
  const now = at("2026-12-09T09:30:00+01:00");
  assert.equal(chartModel(quarterHours(now, 24), opts(), now, AMS).to - AMS.startOfDay(now), 24 * HOUR, "auto without tomorrow");
  const both = chartModel(quarterHours(now, 48), opts(), now, AMS);
  assert.equal(both.to - both.from, 48 * HOUR, "auto with tomorrow");
  const rolling = chartModel(quarterHours(now, 48), opts({ span: "rolling" }), now, AMS);
  assert.equal(rolling.from, at("2026-12-09T07:00:00+01:00"));
  assert.equal(rolling.buy.length, 24);
});

test("predicted prices", () => {
  const now = at("2026-12-20T11:00:00+01:00");
  const tomorrow = at("2026-12-21T00:00:00+01:00");
  const data = quarterHours(now, 48, tomorrow);
  const m = chartModel(data, opts(), now, AMS);
  assert.equal(m.to - m.from, 48 * HOUR, "predicted prices show tomorrow before publication");
  assert.equal(m.predictedFrom, tomorrow);
  assert.ok(!m.buy[23].predicted && m.buy[24].predicted, "hourly bars keep the flag");
  assert.ok(m.sell[24].predicted);
  const hidden = chartModel(data, opts({ show_predicted: false }), now, AMS);
  assert.equal(hidden.to - hidden.from, 24 * HOUR, "hidden: today only");
  assert.equal(hidden.predictedFrom, Infinity);
  const published = chartModel(quarterHours(now, 48), opts(), now, AMS);
  assert.equal(published.predictedFrom, Infinity);
});

test("axes and extremes", () => {
  const now = at("2027-05-18T13:00:00+02:00");
  const day = AMS.startOfDay(now);
  const buy = [], sell = [], forecast = [];
  for (let h = 0; h < 24; h++) {
    const s = day + h * HOUR;
    buy.push({ start: s, end: s + HOUR, value: 0.12 + h / 100, predicted: false });
    sell.push({ start: s, end: s + HOUR, value: h === 12 ? -0.06 : 0.05, predicted: false });
    forecast.push({ start: s, end: s + HOUR, value: h === 13 ? 6.3 : 1, predicted: false });
  }
  const m = chartModel({ buy, sell, forecast, actual: [], liveKw: NaN, liveAt: 0, loaded: true }, opts({ span: "today" }), now, AMS);
  assert.ok(m.priceMin <= -0.06 + 1e-9, "reaches the negative sell price");
  assert.ok(m.priceMax >= 0.4 - 1e-9, "reaches the minimum top");
  assert.ok(m.up + m.down <= 5, "at most five grid steps");
  assert.ok(m.kwStep * m.up >= 6.3 - 1e-9 && m.kwStep * m.up < 6.3 * 1.5, "kW axis fits the forecast peak");
  assert.equal(m.cheapest, 13, "cheapest ahead ignores the past");
  assert.equal(m.dearest, 23);
  const empty = chartModel(null, opts({ span: "today" }), now, AMS);
  assert.equal(empty.hasData, false);
});

test("colors", () => {
  const o = opts();
  assert.deepEqual(o.priceColor(-0.05), C.parse("#1b9fd5"), "negative is blue, unblended");
  assert.deepEqual(o.priceColor(0.9), C.parse("#f24949"));
  const half = o.priceColor(0.3);
  assert.equal(Math.round(half.r), Math.round((0xf5 + 0xff) / 2), "blended halfway");
  const custom = opts({ thresholds: [{ value: 0.3, color: "#ff0000" }, { value: "0.1", color: "#00ff00" }], blend: false });
  assert.deepEqual(custom.priceColor(0.2), C.parse("#00ff00"), "custom thresholds are sorted");
  assert.deepEqual(C.parse("rgba(255, 0, 0, 0.5)"), { r: 255, g: 0, b: 0, a: 0.5 });
  assert.deepEqual(C.parse("#11223380"), { r: 0x11, g: 0x22, b: 0x33, a: 0x80 / 255 });
});

test("production from raw history", () => {
  const s = holdAverage([[0, 1000], [120000, 4000]], 0, 300000, 300000, 0.001);
  assert.equal(s.length, 1);
  assert.ok(Math.abs(s[0].value - 2.8) < 1e-9, "time weighted mean in kW");
});

test("entity discovery", () => {
  const hass = {
    entities: {
      "sensor.house_import_price_forecast": { platform: "solar_payback", translation_key: "import_price_forecast" },
      "sensor.house_export_price_forecast": { platform: "solar_payback", translation_key: "export_price_forecast" },
      "sensor.other": { platform: "nordpool", translation_key: "import_price_forecast" },
    },
    states: {
      // Solcast's peak sensors end the same way and come first, but have no forecast list.
      "sensor.solcast_pv_forecast_peak_forecast_today": { attributes: {} },
      "sensor.solcast_pv_forecast_peak_forecast_tomorrow": { attributes: {} },
      "sensor.solcast_pv_forecast_forecast_today": { attributes: { detailedForecast: [] } },
      "sensor.solcast_pv_forecast_forecast_tomorrow": { attributes: { detailedHourly: [] } },
      "sensor.inverter_pv_power": { attributes: { device_class: "power" } },
      "sensor.inverter_total_pv_power": { attributes: { device_class: "power" } },
      "sensor.inverter_pv_power_text": { attributes: {} },
    },
  };
  assert.deepEqual(Card.discover(hass), {
    entity: "sensor.house_import_price_forecast",
    sell_entity: "sensor.house_export_price_forecast",
    forecast_today: "sensor.solcast_pv_forecast_forecast_today",
    forecast_tomorrow: "sensor.solcast_pv_forecast_forecast_tomorrow",
    pv_power: "sensor.inverter_total_pv_power",
  });
  // With the entity registry, by Solcast's own keys, whatever the entity IDs are.
  hass.entities["sensor.roof_today"] = { platform: "solcast_solar", translation_key: "total_kwh_forecast_today" };
  hass.entities["sensor.roof_peak_today"] = { platform: "solcast_solar", translation_key: "peak_w_today" };
  hass.entities["sensor.roof_tomorrow"] = { platform: "solcast_solar", translation_key: "total_kwh_forecast_tomorrow" };
  const found = Card.discover(hass);
  assert.equal(found.forecast_today, "sensor.roof_today");
  assert.equal(found.forecast_tomorrow, "sensor.roof_tomorrow");
  // No Solcast at all: nothing guessed.
  assert.equal(Card.discover({ entities: {}, states: { "sensor.solcast_peak_forecast_today": { attributes: {} } } }).forecast_today, undefined);
});

test("Solcast hourly list when the half-hourly one is off, never both", () => {
  const half = [{ period_start: "2026-12-21T10:00:00+01:00", pv_estimate: 1 }, { period_start: "2026-12-21T10:30:00+01:00", pv_estimate: 2 }];
  const hourly = [{ period_start: "2026-12-21T10:00:00+01:00", pv_estimate: 1.5 }, { period_start: "2026-12-21T11:00:00+01:00", pv_estimate: 3 }];
  const only = readSeries({ states: { "sensor.fc": { attributes: { detailedHourly: hourly } } } }, ["sensor.fc"], 30 * 60000);
  assert.equal(only.length, 2);
  assert.equal(only[1].start - only[0].start, HOUR);
  const both = readSeries({ states: { "sensor.fc": { attributes: { detailedForecast: half, detailedHourly: hourly } } } }, ["sensor.fc"], 30 * 60000);
  assert.deepEqual(both.map((s) => s.value), [1, 2], "half-hourly wins");
});

test("a saved forecast sensor without a list gives way to the detected one", () => {
  const card = new Card();
  card._config = { forecast_today: "sensor.solcast_pv_forecast_peak_forecast_today", forecast_tomorrow: "sensor.mine" };
  card._hass = {
    entities: { "sensor.solcast_pv_forecast_forecast_today": { platform: "solcast_solar", translation_key: "total_kwh_forecast_today" } },
    states: {
      "sensor.solcast_pv_forecast_peak_forecast_today": { attributes: {} },
      "sensor.solcast_pv_forecast_forecast_today": { attributes: { detailedForecast: [] } },
      "sensor.mine": { attributes: { forecast: [] } },
    },
  };
  const ids = card._ids();
  assert.equal(ids.forecast_today, "sensor.solcast_pv_forecast_forecast_today", "peak sensor replaced");
  assert.equal(ids.forecast_tomorrow, "sensor.mine", "a sensor with a list is kept");
});

console.log(`price chart: ${checks} tests passed`);
