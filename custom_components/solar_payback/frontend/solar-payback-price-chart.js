/*
 * Solar & Battery price chart card
 * Ships with the solar_payback integration and is loaded automatically.
 *
 * Buy price per hour as bars colored by price, the sell (feed-in) price as a step line or markers, the solar
 * forecast (Solcast) and production, for today and tomorrow. Predicted prices (slots with predicted: true) are
 * hatched bars and a dotted sell line on a tinted stretch, so they never pass for published ones.
 *
 * Port of the Energy Price Chart card for Kiosk Satellite (github.com/AivarasAukselis/ks-energy-chart).
 */

const CHART_VERSION = "1.8.1";
const CHART_PLATFORM = "solar_payback";
const HOUR = 3600000;
const MINUTE = 60000;
const TOOLTIP_MS = 4000;
const PRODUCTION_REFRESH_MS = 5 * MINUTE;

const DEFAULT_THRESHOLDS = [
  [-999, "#1b9fd5"], [0, "#1aa000"], [0.15, "#8ada61"], [0.2, "#f5ff57"], [0.4, "#ff7400"], [0.6, "#f24949"],
];
const NEGATIVE_EXPORT = "#f24949";

const LIST_KEYS = ["raw_today", "raw_tomorrow", "detailedForecast", "prices", "forecast"];
// Solcast publishes half-hourly (detailedForecast) and/or hourly (detailedHourly) lists, each one optional.
const HOURLY_FALLBACK = "detailedHourly";
const START_KEYS = ["start", "period_start", "startsAt", "from", "time", "timestamp"];
const END_KEYS = ["end", "period_end", "endsAt", "till", "to"];
const VALUE_KEYS = ["value", "price", "total", "pv_estimate"];

const chartEsc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/* ---------- colors: {r, g, b, a} with a from 0 to 1 ---------- */

const C = {
  parse(value, fallback) {
    if (Array.isArray(value) && value.length >= 3) return { r: +value[0], g: +value[1], b: +value[2], a: 1 };
    if (typeof value !== "string") return fallback;
    const s = value.trim().toLowerCase();
    let m = s.match(/^#([0-9a-f]{3,8})$/);
    if (m) {
      const h = m[1];
      if (h.length === 3) return { r: parseInt(h[0], 16) * 17, g: parseInt(h[1], 16) * 17, b: parseInt(h[2], 16) * 17, a: 1 };
      if (h.length === 6 || h.length === 8) {
        return {
          r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16),
          a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
        };
      }
      return fallback;
    }
    m = s.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      if (p.length >= 3 && p.slice(0, 3).every(Number.isFinite)) {
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 && Number.isFinite(p[3]) ? p[3] : 1 };
      }
      return fallback;
    }
    // A color name: let the browser resolve it.
    if (!/^[a-z]+$/.test(s)) return fallback;
    const ctx = C._ctx || (C._ctx = document.createElement("canvas").getContext("2d"));
    ctx.fillStyle = "#010203";
    ctx.fillStyle = s;
    return ctx.fillStyle === "#010203" && s !== "#010203" ? fallback : C.parse(ctx.fillStyle, fallback);
  },
  css(c) {
    return `rgba(${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)},${Math.max(0, Math.min(1, c.a)).toFixed(3)})`;
  },
  /** The color with its alpha scaled by f. */
  fade(c, f) {
    return { ...c, a: c.a * Math.max(0, Math.min(1, f)) };
  },
  /** The color with alpha set to a. */
  withAlpha(c, a) {
    return { ...c, a: Math.max(0, Math.min(1, a)) };
  },
  mix(a, b, t) {
    t = Math.max(0, Math.min(1, t));
    return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: a.a + (b.a - a.a) * t };
  },
  luminance(c) {
    return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
  },
};

/* ---------- time in the dashboard's time zone ---------- */

function makeZone(timeZone) {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch (e) {
    fmt = new Intl.DateTimeFormat("en-US", {
      hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    timeZone = undefined;
  }
  const cache = new Map();
  const parts = (t) => {
    const p = {};
    for (const x of fmt.formatToParts(new Date(t))) p[x.type] = x.value;
    return p;
  };
  /** Milliseconds to add to UTC to get local wall time at t. */
  const offset = (t) => {
    const key = Math.floor(t / 900000);
    if (cache.has(key)) return cache.get(key);
    const p = parts(t);
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    const o = wall - Math.floor(t / 1000) * 1000;
    if (cache.size > 500) cache.clear();
    cache.set(key, o);
    return o;
  };
  const zone = {
    timeZone,
    offset,
    /** Floors to a local bucket boundary, so half-hour time zones get their own whole hours. */
    floorTo(t, length) {
      const o = offset(t);
      return Math.floor((t + o) / length) * length - o;
    },
    startOfDay(t) {
      const o = offset(t);
      const wall = Math.floor((t + o) / 86400000) * 86400000;
      let r = wall - o;
      const o2 = offset(r);
      if (o2 !== o) r = wall - o2;
      return r;
    },
    addDays(t, days) {
      const o = offset(t);
      const wall = t + o + days * 86400000;
      let r = wall - o;
      const o2 = offset(r);
      if (o2 !== o) r = wall - o2;
      return r;
    },
    hourOfDay(t) {
      return new Date(t + offset(t)).getUTCHours();
    },
  };
  return zone;
}

/* ---------- series: sorted slots {start, end, value, predicted} ---------- */

function toMs(v) {
  if (typeof v === "number") return v < 1e11 ? v * 1000 : v;
  if (typeof v === "string") {
    const n = Date.parse(v.trim().replace(" ", "T"));
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function first(e, keys) {
  for (const k of keys) if (e[k] !== undefined && e[k] !== null) return e[k];
  return undefined;
}

/**
 * Builds a series from rows of [start ms, end ms or 0, value, predicted]. Rows are sorted, a repeated start keeps its
 * first row and a missing end becomes the next start, or the usual slot length for the last one.
 */
function seriesFromRows(rows, fallbackLength) {
  const sorted = rows.filter((r) => Number.isFinite(r[0]) && Number.isFinite(r[2])).sort((a, b) => a[0] - b[0]);
  const unique = [];
  for (const r of sorted) if (!unique.length || unique[unique.length - 1][0] !== r[0]) unique.push(r);
  let usual = fallbackLength;
  if (unique.length > 1) {
    const gaps = [];
    for (let k = 1; k < unique.length; k++) gaps.push(unique[k][0] - unique[k - 1][0]);
    gaps.sort((a, b) => a - b);
    let bestCount = 0;
    for (let a = 0; a < gaps.length; ) {
      let b = a;
      while (b < gaps.length && gaps[b] === gaps[a]) b++;
      if (b - a > bestCount && gaps[a] > 0) { bestCount = b - a; usual = gaps[a]; }
      a = b;
    }
  }
  return unique.map((r, k) => {
    let end = r[1];
    if (!(end > r[0])) {
      const next = k + 1 < unique.length ? unique[k + 1][0] : Infinity;
      end = next - r[0] <= usual * 2 ? next : r[0] + usual;
    }
    return { start: r[0], end, value: r[2], predicted: !!r[3] };
  });
}

/** Slots from the price or forecast lists in these entities' attributes. */
function readSeries(hass, ids, fallbackLength) {
  const rows = [];
  for (const id of ids) {
    const st = id && hass.states[id];
    if (!st) continue;
    // The hourly Solcast list only when the half-hourly one is off, so the two never mix.
    const keys = Array.isArray(st.attributes.detailedForecast) ? LIST_KEYS : LIST_KEYS.concat([HOURLY_FALLBACK]);
    for (const key of keys) {
      const items = st.attributes[key];
      if (!Array.isArray(items)) continue;
      for (const e of items) {
        if (!e || typeof e !== "object") continue;
        const s = toMs(first(e, START_KEYS));
        const v = Number(first(e, VALUE_KEYS));
        if (!Number.isFinite(s) || !Number.isFinite(v)) continue;
        const end = toMs(first(e, END_KEYS));
        rows.push([s, Number.isFinite(end) ? end : 0, v, e.predicted === true]);
      }
    }
  }
  return seriesFromRows(rows, fallbackLength);
}

/** Time-weighted means over fixed buckets of held values, from raw history points [t ms, value]. */
function holdAverage(points, from, to, bucket, factor) {
  if (!points.length) return [];
  points.sort((a, b) => a[0] - b[0]);
  const rows = [];
  for (let b0 = from - (((from % bucket) + bucket) % bucket); b0 < to; b0 += bucket) {
    const b1 = Math.min(b0 + bucket, to);
    let sum = 0, covered = 0;
    for (let k = 0; k < points.length; k++) {
      const t0 = points[k][0], t1 = k + 1 < points.length ? points[k + 1][0] : to, v = points[k][1];
      const a = Math.max(t0, b0), b = Math.min(t1, b1);
      if (b <= a || !Number.isFinite(v)) continue;
      sum += v * (b - a);
      covered += b - a;
    }
    if (covered > 0) rows.push([b0, b1, (sum / covered) * factor, false]);
  }
  return seriesFromRows(rows, bucket);
}

function kwFactor(unit, sample) {
  const u = typeof unit === "string" ? unit.trim() : "";
  if (u === "W") return 0.001;
  if (u === "kW") return 1;
  if (u === "MW") return 1000;
  return Math.abs(sample) > 100 ? 0.001 : 1;
}

/* ---------- options ---------- */

function chartOptions(config, theme) {
  const bool = (v, fallback) => (typeof v === "boolean" ? v : v === "on" || v === "true" ? true : v === "off" || v === "false" ? false : fallback);
  let thresholds = [];
  if (Array.isArray(config.thresholds)) {
    for (const t of config.thresholds) {
      const v = Number(t && t.value);
      const c = C.parse(t && t.color, null);
      if (Number.isFinite(v) && c) thresholds.push([v, c]);
    }
    thresholds.sort((a, b) => a[0] - b[0]);
  }
  if (!thresholds.length) thresholds = DEFAULT_THRESHOLDS.map(([v, c]) => [v, C.parse(c)]);
  const top = Number(config.price_top);
  const o = {
    span: ["today_tomorrow", "today", "rolling"].includes(config.span) ? config.span : "auto",
    hourly: config.resolution !== "native",
    sellStyle: ["marker", "off"].includes(config.sell_style) ? config.sell_style : "step",
    sellColor: C.parse(config.sell_color, C.parse("#b388ff")),
    solarColor: C.parse(config.solar_color, C.parse("#ffd400")),
    showForecast: bool(config.show_forecast, true),
    showActual: bool(config.show_actual, true),
    showExtremes: bool(config.show_extremes, true),
    dimPast: bool(config.dim_past, true),
    showPredicted: bool(config.show_predicted, true),
    blend: bool(config.blend, true),
    priceTop: Number.isFinite(top) && config.price_top !== "" && config.price_top !== null ? Math.max(0, top) / 100 : 0.4,
    thresholds,
    ...theme,
  };
  o.priceColor = (v) => {
    const tv = o.thresholds;
    if (!Number.isFinite(v)) return o.muted;
    let i = -1;
    while (i + 1 < tv.length && v >= tv[i + 1][0]) i++;
    if (i < 0) return tv[0][1];
    if (i >= tv.length - 1 || !o.blend || tv[i][0] < 0) return tv[i][1];
    return C.mix(tv[i][1], tv[i + 1][1], (v - tv[i][0]) / (tv[i + 1][0] - tv[i][0]));
  };
  return o;
}

/* ---------- model: what the chart shows, in time and value units ---------- */

function ladder(rough, mantissas) {
  const out = [];
  const r = rough > 0 && Number.isFinite(rough) ? rough : 0.01;
  let p = Math.pow(10, Math.floor(Math.log10(r)));
  for (let k = 0; k < 4; k++, p *= 10) for (const m of mantissas) if (m * p >= r * 0.999) out.push(m * p);
  return out;
}

function chartModel(data, o, now, zone) {
  const d = data || { buy: [], sell: [], forecast: [], actual: [], liveKw: NaN, liveAt: 0 };
  const m = { now, zone };
  const buyS = o.showPredicted ? d.buy : d.buy.filter((s) => !s.predicted);
  const sellS = o.showPredicted ? d.sell : d.sell.filter((s) => !s.predicted);
  const midnight = zone.startOfDay(now);
  const tomorrow = zone.addDays(midnight, 1);
  let span = o.span;
  if (span === "auto") {
    // Predicted prices count: they show tomorrow before the published prices are out.
    const known = buyS.length > 0 && buyS[buyS.length - 1].end > tomorrow + HOUR;
    span = known ? "today_tomorrow" : "today";
  }
  if (span === "today") { m.from = midnight; m.to = tomorrow; }
  else if (span === "rolling") { m.from = zone.floorTo(now, HOUR) - 2 * HOUR; m.to = m.from + 24 * HOUR; }
  else { m.from = midnight; m.to = zone.addDays(midnight, 2); }
  m.midnights = [];
  for (let t = tomorrow; t < m.to; t = zone.addDays(t, 1)) if (t > m.from) m.midnights.push(t);
  if (m.from < midnight && midnight < m.to) m.midnights.unshift(midnight);

  const bucket = (series, length, limit) => {
    const out = [];
    if (!series || !series.length) return out;
    if (length <= 0) {
      for (const s of series) {
        if (s.end <= m.from || s.start >= m.to) continue;
        const end = Math.min(s.end, limit);
        out.push({ start: s.start, end: s.end, value: s.value, x: (s.start + Math.max(s.start, end)) / 2, predicted: s.predicted });
      }
      return out;
    }
    const push = (b, value, dataEnd, predicted) => {
      const end = b + length;
      const covered = Math.max(b, Math.min(end, dataEnd));
      out.push({ start: b, end, value, x: covered >= end ? b + length / 2 : (b + covered) / 2, predicted });
    };
    let b0 = null, dataEnd = 0, sum = 0, weight = 0, predicted = false;
    for (const s of series) {
      if (s.end <= m.from || s.start >= m.to) continue;
      const b = zone.floorTo(s.start, length);
      if (b !== b0) {
        if (weight > 0) push(b0, sum / weight, dataEnd, predicted);
        b0 = b; sum = 0; weight = 0; dataEnd = 0; predicted = false;
      }
      const w = Math.max(1, Math.min(s.end, b + length) - s.start);
      sum += s.value * w;
      weight += w;
      dataEnd = Math.max(dataEnd, Math.min(s.end, limit));
      predicted = predicted || s.predicted;
    }
    if (weight > 0) push(b0, sum / weight, dataEnd, predicted);
    return out;
  };

  m.buy = bucket(buyS, o.hourly ? HOUR : 0, Infinity);
  m.sell = o.sellStyle === "off" ? [] : bucket(sellS, o.hourly ? HOUR : 0, Infinity);
  m.forecast = o.showForecast ? bucket(d.forecast, o.hourly ? HOUR : 0, Infinity) : [];
  m.actual = o.showActual ? bucket(d.actual, o.hourly ? HOUR : 15 * MINUTE, now) : [];
  m.liveKw = o.showActual && Number.isFinite(d.liveKw) && now - d.liveAt < 15 * MINUTE ? d.liveKw : NaN;
  m.hasData = m.buy.length > 0 || m.sell.length > 0 || m.forecast.length > 0 || m.actual.length > 0;
  m.predictedFrom = Infinity;
  for (const list of [m.buy, m.sell]) {
    const p = list.find((s) => s.predicted);
    if (p) m.predictedFrom = Math.min(m.predictedFrom, p.start);
  }

  // Value axes: the price axis (left) and the kW axis (right) share their zero line and grid.
  let lo = 0, hi = Math.max(o.priceTop, 0);
  for (const s of m.buy.concat(m.sell)) { lo = Math.min(lo, s.value); hi = Math.max(hi, s.value); }
  if (hi <= 0 && lo >= 0) hi = 0.1;
  let step = 0, u = 1, dn = 0;
  for (const c of ladder((hi - lo) / 6, [1, 2, 2.5, 5])) {
    u = Math.ceil(hi / c - 1e-9);
    dn = lo < 0 ? Math.ceil(-lo / c - 1e-9) : 0;
    step = c;
    if (u + dn <= 5) break;
  }
  m.priceStep = step;
  m.up = Math.max(1, u);
  m.down = dn;
  let kw = 1;
  for (const s of m.forecast.concat(m.actual)) kw = Math.max(kw, s.value);
  if (Number.isFinite(m.liveKw)) kw = Math.max(kw, m.liveKw);
  let k = 0;
  for (const c of ladder(kw / m.up / 1.5, [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8])) {
    k = c;
    if (c * m.up >= kw - 1e-9) break;
  }
  m.kwStep = k;
  m.priceMin = -m.down * m.priceStep;
  m.priceMax = m.up * m.priceStep;

  // Where now is, and the extremes still ahead.
  let cur = -1, lowI = -1, highI = -1;
  m.buy.forEach((s, i) => {
    if (s.start <= now && now < s.end) cur = i;
    if (s.end <= now) return;
    if (lowI < 0 || s.value < m.buy[lowI].value) lowI = i;
    if (highI < 0 || s.value > m.buy[highI].value) highI = i;
  });
  m.current = cur;
  m.cheapest = lowI;
  m.dearest = highI >= 0 && lowI >= 0 && m.buy[highI].value - m.buy[lowI].value < 0.005 ? -1 : highI;
  return m;
}

const slotAt = (slots, t) => slots.find((s) => s.start <= t && t < s.end) || null;

function priceLabel(v, step) {
  if (Math.abs(v) < 1e-9) v = 0;
  return v.toFixed(step < 0.01 ? 3 : 2);
}

function kwLabel(v) {
  if (Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
  const s = v.toFixed(2);
  return s.endsWith("0") ? s.slice(0, -1) : s;
}

/* ---------- painter ---------- */

function paintChart(ctx, w, h, o, data, m, selectX, fmt) {
  ctx.clearRect(0, 0, w, h);
  if (w < 40 || h < 40) return;
  const font = (size, bold) => `${bold ? "600" : "400"} ${size}px ${o.font}`;
  const kwAxis = o.showForecast || o.showActual;
  ctx.font = font(11);
  let leftW = 0;
  for (let i = -m.down; i <= m.up; i++) leftW = Math.max(leftW, ctx.measureText(priceLabel(i * m.priceStep, m.priceStep)).width);
  let rightW = 0;
  if (kwAxis) for (let i = 0; i <= m.up; i++) rightW = Math.max(rightW, ctx.measureText(kwLabel(i * m.kwStep)).width);
  const left = leftW + 6, right = w - (kwAxis ? rightW + 6 : 4), top = 24, bottom = h - 18;
  const x = (t) => left + ((t - m.from) / (m.to - m.from)) * (right - left);
  const time = (px) => m.from + ((px - left) / (right - left)) * (m.to - m.from);
  const yPrice = (v) => bottom - ((v - m.priceMin) / (m.priceMax - m.priceMin)) * (bottom - top);
  const yKw = (v) => yPrice((v / m.kwStep) * m.priceStep);
  const line = (x0, y0, x1, y1) => { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };
  const roundRect = (l, t, r, b, rad) => {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(l, t, r - l, b - t, rad);
    else ctx.rect(l, t, r - l, b - t);
  };
  const stroke = (color, width, dash, cap = "round", join = "round") => {
    ctx.strokeStyle = C.css(color);
    ctx.lineWidth = width;
    ctx.setLineDash(dash || []);
    ctx.lineCap = cap;
    ctx.lineJoin = join;
  };
  const halo = (path, width, dash) => {
    stroke(C.withAlpha(o.card, 0.75), width + 3, dash);
    ctx.stroke(path);
  };

  // Grid and axes.
  ctx.font = font(11);
  ctx.textBaseline = "middle";
  for (let i = -m.down; i <= m.up; i++) {
    const y = yPrice(i * m.priceStep);
    if (i === 0) stroke(C.withAlpha(o.muted, 0.55), 1, null, "butt");
    else stroke(C.withAlpha(o.muted, 0.22), 1, [3, 3], "butt");
    line(left, y, right, y);
    ctx.fillStyle = C.css(o.muted);
    ctx.textAlign = "right";
    ctx.fillText(priceLabel(i * m.priceStep, m.priceStep), left - 5, y);
    if (kwAxis && i >= 0) {
      ctx.textAlign = "left";
      ctx.fillText(kwLabel(i * m.kwStep), right + 5, y);
    }
  }
  ctx.font = font(10);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillText("€/kWh", 0, top - 10);
  if (kwAxis) {
    ctx.textAlign = "right";
    ctx.fillText("kW", w, top - 10);
  }

  // A faint tint behind the predicted stretch.
  if (m.predictedFrom < m.to) {
    ctx.fillStyle = C.css(C.withAlpha(o.text, 0.035));
    const x0 = Math.max(left, x(m.predictedFrom));
    ctx.fillRect(x0, top, right - x0, bottom - top);
  }

  // Midnights.
  stroke(C.withAlpha(o.muted, 0.45), 1, [2, 3], "butt");
  for (const t of m.midnights) line(x(t), top - 4, x(t), bottom);

  // The bucket under the pointer.
  let selected = null;
  if (Number.isFinite(selectX)) {
    const px = Math.max(left, Math.min(right - 1, selectX));
    const t = time(px);
    const b = slotAt(m.buy, t);
    if (b) selected = [b.start, b.end, t];
    else {
      const len = o.hourly ? HOUR : 15 * MINUTE;
      const s = m.zone.floorTo(t, len);
      selected = [s, s + len, t];
    }
    ctx.fillStyle = C.css(C.withAlpha(o.text, 0.08));
    ctx.fillRect(x(selected[0]), top, x(selected[1]) - x(selected[0]), bottom - top);
  }

  // Buy price bars. A predicted price: a faint bar with hatching and a solid edge at its value.
  const zero = yPrice(0);
  m.buy.forEach((s, i) => {
    let x0 = x(s.start), x1 = x(s.end);
    const narrow = x1 - x0 < 4;
    if (narrow) {
      x0 = Math.floor(x0);
      x1 = Math.max(x0 + 1, Math.floor(x1));
    }
    const gap = narrow ? 0 : Math.min(0.14 * (x1 - x0), 3);
    const y = yPrice(s.value);
    const alpha = i === m.current ? 0.95 : s.end <= m.now ? (o.dimPast ? 0.25 : 0.5) : 0.5;
    const color = o.priceColor(s.value);
    const l = x0 + gap / 2, r = x1 - gap / 2;
    let t = Math.min(y, zero);
    const b = Math.max(y, zero);
    if (b - t < 1) t = b - 1;
    ctx.fillStyle = C.css(C.fade(color, s.predicted ? alpha * 0.45 : alpha));
    if (narrow) ctx.fillRect(l, t, r - l, b - t);
    else {
      roundRect(l, t, r, b, Math.min(2, (r - l) / 2));
      ctx.fill();
    }
    if (s.predicted) {
      // Diagonal stripes on one grid for the whole chart, so neighbouring bars line up into one pattern.
      const spacing = 6;
      stroke(C.fade(color, alpha * 0.6), 0.8, null, "butt");
      ctx.beginPath();
      for (let k = Math.ceil((l + t) / spacing) * spacing; k < r + b; k += spacing) {
        const xa = Math.max(l, k - b), xb = Math.min(r, k - t);
        if (xb - xa < 0.5) continue;
        ctx.moveTo(xa, k - xa);
        ctx.lineTo(xb, k - xb);
      }
      ctx.stroke();
      stroke(C.fade(color, Math.min(1, alpha * 1.6)), 1.5, null, "butt");
      const edge = s.value >= 0 ? t + 0.75 : b - 0.75;
      line(l, edge, r, edge);
    }
  });

  // Sell price.
  if (m.sell.length) {
    for (const s of m.sell) {
      if (s.value >= 0) continue;
      ctx.fillStyle = C.css(C.withAlpha(C.parse(NEGATIVE_EXPORT), s.predicted ? 0.12 : 0.22));
      ctx.fillRect(x(s.start), zero, x(s.end) - x(s.start), yPrice(s.value) - zero);
    }
    if (o.sellStyle === "marker") {
      const half = 1.25;
      for (const s of m.sell) {
        const x0 = x(s.start), x1 = x(s.end), inset = Math.min(0.14 * (x1 - x0), 3) / 2;
        const y = yPrice(s.value);
        ctx.fillStyle = C.css(C.withAlpha(o.card, 0.8));
        ctx.fillRect(x0 + inset - 1, y - half - 1, x1 - x0 - 2 * inset + 2, 2 * half + 2);
        const past = s.end <= m.now && o.dimPast;
        ctx.fillStyle = C.css(s.predicted ? C.fade(o.sellColor, 0.55) : past ? C.fade(o.sellColor, 0.55) : o.sellColor);
        ctx.fillRect(x0 + inset, y - half, x1 - x0 - 2 * inset, 2 * half);
      }
    } else {
      // Published prices as a solid step line, predicted ones dotted, joined where one turns into the other.
      for (const predicted of [false, true]) {
        const path = new Path2D();
        let any = false, prevEnd = null;
        for (const s of m.sell) {
          if (s.predicted !== predicted) continue;
          const y = yPrice(s.value);
          if (s.start !== prevEnd) {
            const before = predicted ? slotAt(m.sell, s.start - 1) : null;
            const join = before && !before.predicted;
            path.moveTo(x(s.start), join ? yPrice(before.value) : y);
            if (join) path.lineTo(x(s.start), y);
          } else {
            path.lineTo(x(s.start), y);
          }
          path.lineTo(x(s.end), y);
          prevEnd = s.end;
          any = true;
        }
        if (!any) continue;
        const dots = predicted ? [0.5, 4] : null;
        halo(path, 2, dots);
        if (predicted) stroke(o.sellColor, 2.2, dots, "round", "round");
        else stroke(o.sellColor, 2, null, "butt", "miter");
        ctx.stroke(path);
      }
    }
  }

  // Solar lines: contiguous stretches, smoothed without overshooting below zero.
  const runs = (slots) => {
    const out = [];
    let run = null, prevEnd = null;
    for (const s of slots) {
      if (!run || s.start !== prevEnd) { run = []; out.push(run); }
      run.push([x(s.x), yKw(Math.max(0, s.value))]);
      prevEnd = s.end;
    }
    return out;
  };
  const curve = (pts, area) => {
    const path = new Path2D();
    const n = pts.length;
    if (!n) return path;
    const z = yKw(0);
    if (n === 1) {
      const [px, py] = pts[0];
      path.moveTo(px - 2, py);
      path.lineTo(px + 2, py);
      if (area) { path.lineTo(px + 2, z); path.lineTo(px - 2, z); path.closePath(); }
      return path;
    }
    const d = [], t = new Array(n).fill(0);
    for (let k = 0; k < n - 1; k++) {
      const dx = pts[k + 1][0] - pts[k][0];
      d.push(dx === 0 ? 0 : (pts[k + 1][1] - pts[k][1]) / dx);
    }
    t[0] = d[0];
    t[n - 1] = d[n - 2];
    for (let k = 1; k < n - 1; k++) t[k] = d[k - 1] * d[k] <= 0 ? 0 : (d[k - 1] + d[k]) / 2;
    for (let k = 0; k < n - 1; k++) {
      if (d[k] === 0) { t[k] = 0; t[k + 1] = 0; continue; }
      const a = t[k] / d[k], b = t[k + 1] / d[k], s = a * a + b * b;
      if (s > 9) {
        const f = 3 / Math.sqrt(s);
        t[k] = f * a * d[k];
        t[k + 1] = f * b * d[k];
      }
    }
    path.moveTo(pts[0][0], pts[0][1]);
    for (let k = 0; k < n - 1; k++) {
      const p = pts[k], q = pts[k + 1], hx = (q[0] - p[0]) / 3;
      path.bezierCurveTo(p[0] + hx, p[1] + t[k] * hx, q[0] - hx, q[1] - t[k + 1] * hx, q[0], q[1]);
    }
    if (area) {
      path.lineTo(pts[n - 1][0], z);
      path.lineTo(pts[0][0], z);
      path.closePath();
    }
    return path;
  };
  if (o.showForecast) {
    for (const run of runs(m.forecast)) {
      ctx.fillStyle = C.css(C.withAlpha(o.text, 0.07));
      ctx.fill(curve(run, true));
      stroke(C.withAlpha(o.text, 0.75), 1.6, [5, 4]);
      ctx.stroke(curve(run, false));
    }
  }
  if (o.showActual) {
    for (const run of runs(m.actual)) {
      ctx.fillStyle = C.css(C.fade(o.solarColor, 0.14));
      ctx.fill(curve(run, true));
      const p = curve(run, false);
      halo(p, 2.6);
      stroke(o.solarColor, 2.6);
      ctx.stroke(p);
    }
    if (Number.isFinite(m.liveKw) && m.now >= m.from && m.now < m.to) {
      const cx = x(m.now), cy = yKw(m.liveKw);
      ctx.fillStyle = C.css(C.withAlpha(o.card, 0.9));
      ctx.beginPath(); ctx.arc(cx, cy, 5.5, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = C.css(o.solarColor);
      ctx.beginPath(); ctx.arc(cx, cy, 3.8, 0, 2 * Math.PI); ctx.fill();
    }
  }

  // The now line with its label on top.
  let pill = null;
  if (m.now >= m.from && m.now < m.to) {
    const px = x(m.now);
    stroke(o.primary, 1.5, null, "butt");
    line(px, top - 2, px, bottom);
    ctx.font = font(10, true);
    const tw = ctx.measureText("Now").width, pw = tw + 10, ph = 15;
    const l = Math.max(0, Math.min(right + 6 - pw, px - pw / 2));
    pill = { left: l, top: 1, right: l + pw, bottom: 1 + ph };
    ctx.fillStyle = C.css(o.primary);
    roundRect(pill.left, pill.top, pill.right, pill.bottom, ph / 2);
    ctx.fill();
    ctx.fillStyle = C.luminance(o.primary) > 0.6 ? "#111111" : "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("Now", l + pw / 2, 1 + ph / 2 + 0.5);
  }

  // "Predicted" over the predicted stretch, in the band above the chart, clear of the now label.
  if (m.predictedFrom < m.to) {
    ctx.font = font(10);
    const unitW = ctx.measureText("€/kWh").width;
    const kwW = ctx.measureText("kW").width;
    ctx.font = font(10, true);
    const tw = ctx.measureText("Predicted").width;
    let l = Math.max(x(m.predictedFrom) + 4, unitW + 10);
    if (pill && l < pill.right + 4 && l + tw > pill.left - 4) l = pill.right + 6;
    const limit = kwAxis ? right - kwW - 6 : right;
    if (l + tw <= limit) {
      ctx.fillStyle = C.css(o.muted);
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText("Predicted", l, top - 10);
    }
  }

  // Value labels above the cheapest and dearest bars ahead, kept clear of the now label.
  const extreme = (index) => {
    if (index < 0) return;
    const s = m.buy[index];
    const color = o.priceColor(s.value);
    ctx.font = font(10, true);
    const label = (s.predicted ? "≈" : "") + s.value.toFixed(2);
    const tw = ctx.measureText(label).width, cw = tw + 8, ch = 15;
    const cx = (x(s.start) + x(s.end)) / 2;
    let l = Math.max(left - 4, Math.min(right + 4 - cw, cx - cw / 2));
    const t = Math.max(1, yPrice(Math.max(0, s.value)) - 4 - ch);
    if (pill && l < pill.right + 2 && l + cw > pill.left - 2 && t < pill.bottom + 2) {
      l = pill.right + 3 + cw <= right + 4 ? pill.right + 3 : pill.left - 3 - cw;
    }
    ctx.fillStyle = C.css(C.withAlpha(o.card, 0.85));
    roundRect(l - 1, t - 1, l + cw + 1, t + ch + 1, 5);
    ctx.fill();
    if (s.predicted) {
      // Outlined rather than filled, like the bar under it.
      ctx.fillStyle = C.css(C.withAlpha(color, 0.18));
      roundRect(l, t, l + cw, t + ch, 4);
      ctx.fill();
      stroke(color, 1.2);
      roundRect(l, t, l + cw, t + ch, 4);
      ctx.stroke();
      ctx.fillStyle = C.css(o.text);
    } else {
      ctx.fillStyle = C.css(C.withAlpha(color, 1));
      roundRect(l, t, l + cw, t + ch, 4);
      ctx.fill();
      ctx.fillStyle = C.luminance(color) > 0.55 ? "#151515" : "#ffffff";
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, l + cw / 2, t + ch / 2 + 0.5);
  };
  if (o.showExtremes) {
    extreme(m.dearest);
    extreme(m.cheapest);
  }

  // Hour and day labels.
  ctx.font = font(11);
  const perHour = (right - left) / ((m.to - m.from) / HOUR);
  const need = ctx.measureText("00:00").width + 10;
  let every = 24;
  for (const s of [1, 2, 3, 4, 6, 8, 12, 24]) if (perHour * s >= need) { every = s; break; }
  let lastRight = -1e9;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  for (let t = m.zone.floorTo(m.from, HOUR); t <= m.to; t += HOUR) {
    if (t < m.from) continue;
    const hourOfDay = m.zone.hourOfDay(t);
    if (hourOfDay % every !== 0) continue;
    const midnight = hourOfDay === 0;
    const label = midnight ? fmt.day(t) : fmt.hour(t);
    ctx.font = font(11, midnight);
    ctx.fillStyle = C.css(midnight ? o.text : o.muted);
    const tw = ctx.measureText(label).width;
    const cx = Math.max(left + tw / 2 - 4, Math.min(right - tw / 2 + 4, x(t)));
    if (cx - tw / 2 < lastRight + 4) continue;
    ctx.fillText(label, cx, bottom + 5);
    lastRight = cx + tw / 2;
  }

  const ellipsize = (s, max) => {
    if (ctx.measureText(s).width <= max) return s;
    let e = s;
    while (e.length > 1 && ctx.measureText(e + "…").width > max) e = e.slice(0, -1);
    return e + "…";
  };
  if (!m.hasData) {
    ctx.font = font(13);
    ctx.fillStyle = C.css(o.muted);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const msg = !data || !data.loaded ? "Loading prices…" : data.problem || "No prices for this period";
    ctx.fillText(ellipsize(msg, right - left - 16), (left + right) / 2, (top + bottom) / 2);
  } else if (data && data.problem) {
    ctx.font = font(11);
    const msg = ellipsize(data.problem, right - left - 16);
    const tw = ctx.measureText(msg).width;
    ctx.fillStyle = C.css(C.withAlpha(o.card, 0.85));
    roundRect(left + 2, bottom - 22, left + tw + 14, bottom - 4, 5);
    ctx.fill();
    ctx.fillStyle = C.css(o.text);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(msg, left + 8, bottom - 13);
  }

  // The values of the hour under the pointer.
  if (selected) {
    const t = selected[2];
    const rows = [];
    const b = slotAt(m.buy, t), s = slotAt(m.sell, t), f = slotAt(m.forecast, t), a = slotAt(m.actual, t);
    if (b) rows.push(["Buy", `${b.value.toFixed(3)} €/kWh`, o.priceColor(b.value)]);
    if (s) rows.push(["Sell", `${s.value.toFixed(3)} €/kWh`, s.value < 0 ? C.parse(NEGATIVE_EXPORT) : o.sellColor]);
    if (f) rows.push(["Forecast", `${f.value.toFixed(2)} kW`, C.withAlpha(o.text, 0.75)]);
    if (a) rows.push(["Solar", `${a.value.toFixed(2)} kW`, o.solarColor]);
    let title = `${fmt.dayHour(selected[0])}–${fmt.hour(selected[1])}`;
    if ((b && b.predicted) || (s && s.predicted)) title += " · predicted";
    if (!rows.length) rows.push(["No data", "", null]);
    const pad = 8, rowH = 17, sw = 8;
    ctx.font = font(12, true);
    let width = ctx.measureText(title).width;
    ctx.font = font(12);
    let labelW = 0, valueW = 0;
    for (const r of rows) { labelW = Math.max(labelW, ctx.measureText(r[0]).width); valueW = Math.max(valueW, ctx.measureText(r[1]).width); }
    width = Math.max(width, sw + 6 + labelW + 12 + valueW) + 2 * pad;
    const height = pad * 2 + rowH * (rows.length + 1) - 2;
    const bl = x(selected[0]), br = x(selected[1]);
    let l = br + 8;
    if (l + width > right) l = bl - 8 - width;
    if (l < 0) l = Math.max(0, Math.min(right - width, (bl + br) / 2 - width / 2));
    const tp = top + 2;
    const bg = C.mix(o.dark ? C.parse("#202124") : C.parse("#ffffff"), C.withAlpha(o.card, 1), o.card.a);
    ctx.fillStyle = C.css(C.withAlpha(bg, 0.96));
    roundRect(l, tp, l + width, tp + height, 8);
    ctx.fill();
    stroke(C.withAlpha(o.muted, 0.35), 1);
    roundRect(l, tp, l + width, tp + height, 8);
    ctx.stroke();
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = font(12, true);
    ctx.fillStyle = C.css(o.text);
    let y = tp + pad + rowH / 2 - 1;
    ctx.fillText(title, l + pad, y);
    ctx.font = font(12);
    for (const r of rows) {
      y += rowH;
      if (r[2]) {
        ctx.fillStyle = C.css(r[2]);
        roundRect(l + pad, y - sw / 2, l + pad + sw, y + sw / 2, 2);
        ctx.fill();
      }
      ctx.textAlign = "left";
      ctx.fillStyle = C.css(o.muted);
      ctx.fillText(r[0], l + pad + sw + 6, y);
      ctx.textAlign = "right";
      ctx.fillStyle = C.css(o.text);
      ctx.fillText(r[1], l + width - pad, y);
    }
  }
}

/* ---------- the card ---------- */

class SolarPaybackPriceChart extends HTMLElement {
  static getStubConfig(hass) {
    return { ...SolarPaybackPriceChart.discover(hass) };
  }

  static getConfigElement() {
    return document.createElement("solar-payback-price-chart-editor");
  }

  /** Entity IDs this installation most likely uses: the integration's own forecasts, Solcast and a PV sensor. */
  static discover(hass) {
    const out = {};
    if (!hass) return out;
    for (const [id, e] of Object.entries(hass.entities || {})) {
      if (e.platform !== CHART_PLATFORM) continue;
      if (e.translation_key === "import_price_forecast") out.entity = id;
      if (e.translation_key === "export_price_forecast") out.sell_entity = id;
    }
    // Solcast's Forecast Today and Tomorrow, by their keys: "Peak Forecast Today" (…_peak_forecast_today) has the
    // same ending but no forecast list.
    for (const [id, e] of Object.entries(hass.entities || {})) {
      if (e.platform !== "solcast_solar") continue;
      if (e.translation_key === "total_kwh_forecast_today") out.forecast_today = id;
      if (e.translation_key === "total_kwh_forecast_tomorrow") out.forecast_tomorrow = id;
    }
    const ids = Object.keys(hass.states).filter((id) => id.startsWith("sensor."));
    const hasList = (id) => {
      const a = hass.states[id].attributes;
      return Array.isArray(a.detailedForecast) || Array.isArray(a[HOURLY_FALLBACK]);
    };
    const solcast = (suffix) =>
      ids.find((id) => id.includes("solcast") && id.endsWith(suffix) && !id.includes("peak") && hasList(id));
    if (!out.forecast_today) out.forecast_today = solcast("forecast_today");
    if (!out.forecast_tomorrow) out.forecast_tomorrow = solcast("forecast_tomorrow");
    if (!out.forecast_today) delete out.forecast_today;
    if (!out.forecast_tomorrow) delete out.forecast_tomorrow;
    const pv = ids.filter((id) => /pv_power$/.test(id) && hass.states[id].attributes.device_class === "power");
    if (pv.length) out.pv_power = pv.find((id) => id.includes("total")) || pv[0];
    return out;
  }

  setConfig(config) {
    this._config = { ...(config || {}) };
    this._lastIds = null;
    this._schedule();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    const ids = this._ids();
    // Only redraw when one of our entities changed (the hass object changes on every state change anywhere).
    const states = [ids.entity, ids.sell_entity, ids.forecast_today, ids.forecast_tomorrow, ids.pv_power].map((id) => id && hass.states[id]);
    const changed = first || !this._lastStates || states.some((st, i) => st !== this._lastStates[i]) || this._lastIds !== JSON.stringify(ids);
    if (!changed) return;
    const pvChanged = !this._lastIds || JSON.parse(this._lastIds).pv_power !== ids.pv_power;
    this._lastStates = states;
    this._lastIds = JSON.stringify(ids);
    this._data = null;
    if (pvChanged) this._fetchProduction(true);
    this._schedule();
  }

  getCardSize() {
    return 7;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 6, min_rows: 4 };
  }

  connectedCallback() {
    this._build();
    this._minuteTick();
    if (!this._resize) {
      this._resize = new ResizeObserver(() => this._schedule());
    }
    this._resize.observe(this._chartBox);
    this._prodTimer = setInterval(() => this._fetchProduction(false), PRODUCTION_REFRESH_MS);
    if (this._hass) this._fetchProduction(false);
    this._schedule();
  }

  disconnectedCallback() {
    clearTimeout(this._minuteTimer);
    clearInterval(this._prodTimer);
    clearTimeout(this._hideTimer);
    if (this._resize) this._resize.disconnect();
  }

  _minuteTick() {
    clearTimeout(this._minuteTimer);
    const now = Date.now();
    this._minuteTimer = setTimeout(() => {
      this._schedule();
      this._minuteTick();
    }, 60000 - (now % 60000) + 50);
  }

  /** The configured entities, with the discovered ones where the config leaves them out. */
  _ids() {
    // Discovery walks every entity: redo it only when the entity registry changes.
    if (this._discoveredFrom !== this._hass.entities || !this._discovered) {
      this._discovered = SolarPaybackPriceChart.discover(this._hass);
      this._discoveredFrom = this._hass.entities;
    }
    const found = this._discovered;
    const c = this._config || {};
    const pick = (k) => (c[k] === undefined ? found[k] : c[k]) || null;
    // A solar forecast sensor without a forecast list (such as Solcast's Peak Forecast Today, which cards set up
    // with version 1.8.0 could pick) gives way to the detected Forecast Today/Tomorrow sensor.
    const forecast = (k) => {
      const id = pick(k);
      const st = id && this._hass.states[id];
      const hasList = st && (Array.isArray(st.attributes.detailedForecast) || Array.isArray(st.attributes[HOURLY_FALLBACK])
        || LIST_KEYS.some((key) => Array.isArray(st.attributes[key])));
      return st && !hasList && found[k] && found[k] !== id ? found[k] : id;
    };
    return {
      entity: pick("entity"),
      sell_entity: pick("sell_entity"),
      forecast_today: forecast("forecast_today"),
      forecast_tomorrow: forecast("forecast_tomorrow"),
      pv_power: pick("pv_power"),
    };
  }

  /* ---------- data ---------- */

  async _fetchProduction(force) {
    const hass = this._hass;
    if (!hass || !this.isConnected) return;
    const ids = this._ids();
    const c = this._config || {};
    if (c.show_actual === false || !ids.pv_power || !hass.states[ids.pv_power]) {
      this._actual = [];
      return;
    }
    const now = Date.now();
    if (!force && this._actualAt && now - this._actualAt < PRODUCTION_REFRESH_MS - 5000) return;
    this._actualAt = now;
    const pv = ids.pv_power;
    const from = this._zone().startOfDay(now) - (c.span === "rolling" ? 3 * HOUR : 0);
    const iso = (t) => new Date(t).toISOString();
    try {
      const stats = await hass.callWS({
        type: "recorder/statistics_during_period",
        start_time: iso(from), end_time: iso(now), statistic_ids: [pv], period: "5minute",
        types: ["mean"], units: { power: "kW" },
      });
      const list = (stats && stats[pv]) || [];
      const rows = [];
      for (const r of list) {
        const s = toMs(r.start), e = toMs(r.end), v = Number(r.mean);
        if (Number.isFinite(s) && Number.isFinite(v)) rows.push([s, Number.isFinite(e) ? e : 0, v, false]);
      }
      if (rows.length) {
        this._actual = seriesFromRows(rows, 5 * MINUTE);
        this._actualProblem = null;
      } else {
        // No long-term statistics: raw states, averaged into five minutes here.
        const hist = await hass.callWS({
          type: "history/history_during_period",
          start_time: iso(from), end_time: iso(now), entity_ids: [pv],
          minimal_response: true, no_attributes: true, significant_changes_only: false,
        });
        const points = [];
        for (const r of (hist && hist[pv]) || []) {
          const t = toMs(r.lu ?? r.lc ?? r.last_updated);
          const v = Number(r.s ?? r.state);
          if (Number.isFinite(t)) points.push([t, v]);
        }
        const st = hass.states[pv];
        const factor = kwFactor(st.attributes.unit_of_measurement, Number(st.state));
        this._actual = holdAverage(points, from, now, 5 * MINUTE, factor);
        this._actualProblem = points.length ? null : `No production history for ${pv}`;
      }
    } catch (err) {
      this._actualProblem = `Production: ${err && err.message ? err.message : err}`;
    }
    this._data = null;
    this._schedule();
  }

  _readData() {
    const hass = this._hass;
    const ids = this._ids();
    if (!hass) return null;
    const buy = readSeries(hass, [ids.entity], HOUR);
    const sell = readSeries(hass, [ids.sell_entity], HOUR);
    const forecast = readSeries(hass, [ids.forecast_today, ids.forecast_tomorrow], 30 * MINUTE);
    const pvState = ids.pv_power && hass.states[ids.pv_power];
    let liveKw = NaN;
    if (pvState && pvState.state !== "unavailable" && pvState.state !== "unknown") {
      const raw = Number(pvState.state);
      if (Number.isFinite(raw)) liveKw = raw * kwFactor(pvState.attributes.unit_of_measurement, raw);
    }
    let problem = null;
    if (!ids.entity) problem = "Pick a buy price forecast sensor in the card settings";
    else if (!hass.states[ids.entity]) problem = `${ids.entity} not found`;
    else if (!buy.length && !sell.length) problem = `No price slots in ${ids.entity}`;
    else if (this._config.show_forecast !== false) {
      // A solar forecast sensor without a forecast list, such as Solcast's Peak Forecast Today.
      for (const id of [ids.forecast_today, ids.forecast_tomorrow]) {
        if (!id) continue;
        if (!hass.states[id]) { problem = `${id} not found`; break; }
        if (!readSeries(hass, [id], 30 * MINUTE).length) {
          problem = `No solar forecast in ${id}: pick Solcast's Forecast Today/Tomorrow sensor`;
          break;
        }
      }
    }
    return {
      buy, sell, forecast, actual: this._actual || [], liveKw, liveAt: Date.now(),
      problem: problem || this._actualProblem || null, loaded: true,
    };
  }

  /* ---------- theme ---------- */

  _zone() {
    const hass = this._hass;
    const tz = hass && hass.locale && hass.locale.time_zone === "server" ? hass.config.time_zone : undefined;
    if (!this._zoneObj || this._zoneObj.timeZone !== tz) this._zoneObj = makeZone(tz);
    return this._zoneObj;
  }

  _theme() {
    const probe = this._probe;
    // background-color is not inherited, so a theme variable that is unset falls back instead of taking the text color.
    const read = (value, fallback) => {
      probe.style.backgroundColor = "";
      probe.style.backgroundColor = value;
      const c = C.parse(getComputedStyle(probe).backgroundColor, null);
      return c && c.a > 0 ? c : C.parse(fallback);
    };
    const dark = !!(this._hass && this._hass.themes && this._hass.themes.darkMode);
    const cardFallback = dark ? "#1c1c1c" : "#ffffff";
    return {
      text: read("var(--primary-text-color)", dark ? "#e1e1e1" : "#212121"),
      muted: read("var(--secondary-text-color)", dark ? "#9b9b9b" : "#727272"),
      primary: read("var(--primary-color)", "#03a9f4"),
      card: read(`var(--ha-card-background, var(--card-background-color, ${cardFallback}))`, cardFallback),
      dark,
      font: getComputedStyle(this).fontFamily || "Roboto, sans-serif",
    };
  }

  /* ---------- rendering ---------- */

  _build() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `${CHART_STYLE}
      <ha-card>
        <div class="head">
          <span class="title"></span>
          <div class="stats"></div>
        </div>
        <div class="chart"><canvas></canvas></div>
        <div class="legend"></div>
        <span class="probe"></span>
      </ha-card>`;
    this._title = root.querySelector(".title");
    this._stats = root.querySelector(".stats");
    this._legend = root.querySelector(".legend");
    this._chartBox = root.querySelector(".chart");
    this._canvas = root.querySelector("canvas");
    this._probe = root.querySelector(".probe");
    root.addEventListener("click", (ev) => {
      const target = ev.target.closest("[data-entity]");
      if (!target) return;
      const event = new Event("hass-more-info", { bubbles: true, composed: true });
      event.detail = { entityId: target.dataset.entity };
      this.dispatchEvent(event);
    });
    const c = this._canvas;
    const select = (ev) => {
      const r = c.getBoundingClientRect();
      this._selectX = ev.clientX - r.left;
      clearTimeout(this._hideTimer);
      this._schedule();
    };
    c.addEventListener("pointerdown", (ev) => {
      this._pressed = true;
      select(ev);
    });
    c.addEventListener("pointermove", (ev) => {
      if (this._pressed || ev.pointerType === "mouse") select(ev);
    });
    const release = (ev) => {
      this._pressed = false;
      clearTimeout(this._hideTimer);
      if (ev.pointerType === "mouse" && ev.type !== "pointerleave") return;
      // Touch: the box goes away 4 seconds after you let go. Mouse: when the pointer leaves.
      this._hideTimer = setTimeout(() => {
        this._selectX = NaN;
        this._schedule();
      }, ev.pointerType === "mouse" ? 0 : TOOLTIP_MS);
    };
    c.addEventListener("pointerup", release);
    c.addEventListener("pointercancel", release);
    c.addEventListener("pointerleave", release);
    this._selectX = NaN;
  }

  _schedule() {
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = null;
      this._render();
    });
  }

  _render() {
    if (!this._hass || !this._config || !this.shadowRoot) return;
    const c = this._config;
    const ids = this._ids();
    if (!this._data) this._data = this._readData();
    const data = this._data;
    const theme = this._theme();
    const o = chartOptions(c, theme);
    const zone = this._zone();
    const now = Date.now();
    const m = chartModel(data, o, now, zone);

    const span = c.span || "auto";
    const oneDay = m.to - m.from < 30 * HOUR;
    const heading = c.title || (span === "rolling" ? "Next 24 hours" : oneDay ? "Today" : "Today & tomorrow");
    this._title.textContent = heading;

    // Header: Buy now, Sell now and Solar now, each tappable.
    const hass = this._hass;
    const num = (id) => {
      const st = id && hass.states[id];
      const v = st ? Number(st.state) : NaN;
      return st && st.state !== "" && Number.isFinite(v) ? v : null;
    };
    const buy = num(ids.entity), sell = num(ids.sell_entity);
    const pv = Number.isFinite(data.liveKw) ? data.liveKw : null;
    const stat = (id, caption, dot, value, unit, color) => `
      <div class="stat" data-entity="${chartEsc(id)}">
        <span class="cap"><i style="background:${C.css(dot)}"></i>${caption}</span>
        <span class="val"${color ? ` style="color:${C.css(color)}"` : ""}>${value}<small>${unit}</small></span>
      </div>`;
    let stats = "";
    if (c.show_header !== false) {
      if (buy !== null) stats += stat(ids.entity, "Buy now", o.priceColor(buy), `€${buy.toFixed(2)}`, "/kWh");
      if (sell !== null && o.sellStyle !== "off") {
        const neg = sell < 0;
        stats += stat(ids.sell_entity, "Sell now", neg ? C.parse(NEGATIVE_EXPORT) : o.sellColor,
          `${neg ? "−€" : "€"}${Math.abs(sell).toFixed(2)}`, "/kWh", neg ? C.parse(NEGATIVE_EXPORT) : null);
      }
      if (pv !== null && o.showActual) stats += stat(ids.pv_power, "Solar now", o.solarColor, pv.toFixed(1), "kW");
    }
    if (stats !== this._statsHtml) {
      this._stats.innerHTML = stats;
      this._statsHtml = stats;
    }

    // Legend.
    let legend = "";
    if (c.show_legend !== false) {
      const tc = o.thresholds.map((t) => C.css(t[1]));
      const midColor = tc[Math.floor(tc.length / 2)];
      const item = (svg, label) => `<span class="item">${svg}${label}</span>`;
      legend += item(`<svg viewBox="0 0 14 12" width="14" height="12"><rect x="0" y="7" width="3.5" height="5" rx="1" fill="${tc[tc.length > 2 ? 1 : 0]}"/><rect x="5" y="4" width="3.5" height="8" rx="1" fill="${midColor}"/><rect x="10" y="0" width="3.5" height="12" rx="1" fill="${tc[tc.length - 1]}"/></svg>`, "Buy price");
      if (o.sellStyle === "step") {
        legend += item(`<svg viewBox="0 0 16 12" width="16" height="12"><polyline points="0,9 8,9 8,3 16,3" fill="none" stroke="${C.css(o.sellColor)}" stroke-width="2"/></svg>`, "Sell price");
      } else if (o.sellStyle === "marker") {
        legend += item(`<svg viewBox="0 0 16 12" width="16" height="12"><rect x="2" y="0" width="12" height="12" rx="1.5" fill="${midColor}" fill-opacity="0.5"/><rect x="2" y="4.8" width="12" height="2.4" fill="${C.css(o.sellColor)}"/></svg>`, "Sell price");
      }
      const fc = C.css(C.withAlpha(theme.text, 0.75));
      if (o.showForecast && data.forecast.length) legend += item(`<svg viewBox="0 0 16 12" width="16" height="12"><line x1="0" y1="6" x2="5" y2="6" stroke="${fc}" stroke-width="1.6"/><line x1="8" y1="6" x2="13" y2="6" stroke="${fc}" stroke-width="1.6"/></svg>`, "Forecast");
      if (o.showActual) legend += item(`<svg viewBox="0 0 16 12" width="16" height="12"><line x1="1.3" y1="6" x2="14.7" y2="6" stroke="${C.css(o.solarColor)}" stroke-width="2.6" stroke-linecap="round"/></svg>`, "Solar");
      if (m.predictedFrom < m.to) {
        const lines = [[0, 4, 4, 0], [0, 8, 8, 0], [0, 12, 12, 0], [4, 12, 12, 4], [8, 12, 12, 8]]
          .map(([x1, y1, x2, y2]) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${midColor}" stroke-opacity="0.45" stroke-width="0.8"/>`).join("");
        legend += item(`<svg viewBox="0 0 12 12" width="12" height="12"><rect x="0" y="0" width="12" height="12" rx="1.5" fill="${midColor}" fill-opacity="0.25"/>${lines}<line x1="0" y1="0.75" x2="12" y2="0.75" stroke="${midColor}" stroke-width="1.5"/></svg>`, "Predicted");
      }
    }
    if (legend !== this._legendHtml) {
      this._legend.innerHTML = legend;
      this._legend.style.display = legend ? "" : "none";
      this._legendHtml = legend;
    }

    // Chart.
    const rect = this._chartBox.getBoundingClientRect();
    const w = Math.max(0, Math.floor(rect.width)), h = Math.max(0, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    const canvas = this._canvas;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const lang = (hass.locale && hass.locale.language) || hass.language || navigator.language;
    const tzOpt = zone.timeZone ? { timeZone: zone.timeZone } : {};
    const fmtKey = `${lang}|${zone.timeZone}`;
    if (this._fmtKey !== fmtKey) {
      const make = (opts) => {
        try { return new Intl.DateTimeFormat(lang, { ...tzOpt, ...opts }); } catch (e) { return new Intl.DateTimeFormat("en-GB", { ...tzOpt, ...opts }); }
      };
      const hourF = make({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      const dayF = make({ weekday: "short" });
      this._fmt = {
        hour: (t) => hourF.format(new Date(t)),
        day: (t) => dayF.format(new Date(t)),
        dayHour: (t) => `${dayF.format(new Date(t))} ${hourF.format(new Date(t))}`,
      };
      this._fmtKey = fmtKey;
    }
    paintChart(ctx, w, h, o, data, m, this._selectX, this._fmt);
  }
}

const CHART_STYLE = `<style>
  :host { display: block; height: 100%; }
  ha-card { height: 100%; box-sizing: border-box; padding: 14px 16px 12px; display: flex; flex-direction: column; gap: 8px; overflow: hidden; }
  .head { display: flex; align-items: flex-start; gap: 18px; }
  .title { flex: 1; font-size: 16px; font-weight: 500; color: var(--primary-text-color); line-height: 1.3; padding-top: 2px; }
  .stats { display: flex; gap: 18px; }
  .stat { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; cursor: pointer; }
  .cap { font-size: 12px; color: var(--secondary-text-color); display: flex; align-items: center; gap: 5px; white-space: nowrap; }
  .cap i { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
  .val { font-size: 18px; font-weight: 600; color: var(--primary-text-color); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .val small { font-size: 12px; font-weight: 400; color: var(--secondary-text-color); margin-left: 3px; }
  .chart { flex: 1; position: relative; min-height: 220px; touch-action: pan-y; }
  canvas { position: absolute; inset: 0; display: block; touch-action: pan-y; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--secondary-text-color); }
  .item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .probe { display: none; }
  @media (max-width: 500px) { .stats { gap: 12px; } .val { font-size: 16px; } }
</style>`;

/* ---------- visual editor ---------- */

const CHART_LABELS = {
  title: "Title",
  entity: "Buy price forecast",
  sell_entity: "Sell price forecast",
  forecast_today: "Solar forecast today",
  forecast_tomorrow: "Solar forecast tomorrow",
  pv_power: "Solar power",
  span: "Time span",
  resolution: "Price bars",
  sell_style: "Sell price",
  sell_color: "Sell price color (hex)",
  solar_color: "Solar color (hex)",
  show_forecast: "Show solar forecast",
  show_actual: "Show solar production",
  show_extremes: "Label cheapest and dearest hour",
  dim_past: "Dim past hours",
  show_predicted: "Show predicted prices",
  show_header: "Show current values",
  show_legend: "Show legend",
  price_top: "Price axis at least (cents)",
  blend: "Blend colors between thresholds",
};

const CHART_DEFAULTS = {
  span: "auto", resolution: "hour", sell_style: "step", sell_color: "#b388ff", solar_color: "#ffd400",
  show_forecast: true, show_actual: true, show_extremes: true,
  dim_past: true, show_predicted: true, show_header: true, show_legend: true, price_top: 40, blend: true,
};

class SolarPaybackPriceChartEditor extends HTMLElement {
  setConfig(config) {
    this._config = config;
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  _render() {
    if (!this._hass || !this._config) return;
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (s) => CHART_LABELS[s.name] || s.name;
      this._form.computeHelper = (s) =>
        ({
          entity: "A sensor with a raw_today price list, such as Solar & Battery Payback's import price forecast",
          span: "Predicted prices count as known",
          thresholds: "",
        })[s.name];
      this._form.addEventListener("value-changed", (ev) => {
        const event = new Event("config-changed", { bubbles: true, composed: true });
        event.detail = { config: { ...this._config, ...ev.detail.value } };
        this.dispatchEvent(event);
      });
      this.appendChild(this._form);
    }
    const sensor = { entity: { domain: "sensor" } };
    const select = (options) => ({ select: { mode: "dropdown", options } });
    this._form.hass = this._hass;
    this._form.schema = [
      { name: "title", selector: { text: {} } },
      { name: "entity", selector: sensor },
      { name: "sell_entity", selector: sensor },
      { name: "forecast_today", selector: sensor },
      { name: "forecast_tomorrow", selector: sensor },
      { name: "pv_power", selector: sensor },
      {
        name: "span",
        selector: select([
          { value: "auto", label: "Today, and tomorrow once known" },
          { value: "today_tomorrow", label: "Today and tomorrow" },
          { value: "today", label: "Today" },
          { value: "rolling", label: "Next 24 hours" },
        ]),
      },
      { name: "resolution", selector: select([{ value: "hour", label: "Hourly average" }, { value: "native", label: "Each published slot" }]) },
      {
        name: "sell_style",
        selector: select([{ value: "step", label: "Step line" }, { value: "marker", label: "Marker in each bar" }, { value: "off", label: "Hidden" }]),
      },
      {
        type: "grid",
        name: "",
        schema: [
          { name: "sell_color", selector: { text: {} } },
          { name: "solar_color", selector: { text: {} } },
        ],
      },
      {
        type: "grid",
        name: "",
        schema: [
          { name: "show_forecast", selector: { boolean: {} } },
          { name: "show_actual", selector: { boolean: {} } },
          { name: "show_extremes", selector: { boolean: {} } },
          { name: "dim_past", selector: { boolean: {} } },
          { name: "show_predicted", selector: { boolean: {} } },
          { name: "show_header", selector: { boolean: {} } },
          { name: "show_legend", selector: { boolean: {} } },
          { name: "blend", selector: { boolean: {} } },
        ],
      },
      { name: "price_top", selector: { number: { min: 0, max: 200, step: 5, mode: "box", unit_of_measurement: "ct" } } },
    ];
    this._form.data = { ...CHART_DEFAULTS, ...SolarPaybackPriceChart.discover(this._hass), ...this._config };
  }
}

if (!customElements.get("solar-payback-price-chart")) {
  customElements.define("solar-payback-price-chart", SolarPaybackPriceChart);
  customElements.define("solar-payback-price-chart-editor", SolarPaybackPriceChartEditor);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "solar-payback-price-chart",
    name: "Solar & Battery price chart",
    description: "Buy and sell price per hour with solar forecast and production, today and tomorrow. Predicted prices are marked.",
    preview: true,
    documentationURL: "https://github.com/AivarasAukselis/ha-solar-payback#price-chart-card",
  });
  // For tests and the browser console.
  SolarPaybackPriceChart._internals = { seriesFromRows, readSeries, chartModel, chartOptions, makeZone, holdAverage, C };
  console.info(`%c SOLAR-PAYBACK-PRICE-CHART %c ${CHART_VERSION} `, "background:#ff7400;color:#fff;border-radius:3px 0 0 3px", "background:#555;color:#fff;border-radius:0 3px 3px 0");
}
