# Solar & Battery Payback (Home Assistant custom integration)

Tracks, on one **Solar & Battery** device:

- **Savings** today / this month / this year / total: what you would pay without
  solar + battery minus what you actually pay, using live dynamic prices.
- **Payback**: progress %, amount still to earn back, rough estimated payback date.
- **Battery VAT private use** (Dutch *privégebruik thuisbatterij*): share of battery
  output used by the house vs. sent to the grid, and the VAT to report
  (battery cost excl. VAT / 5 x private % x VAT), only within the 5-year
  adjustment period. Last year's figures are kept as attributes after New Year.
- **Price chart card**: buy and sell price per hour with the solar forecast and
  production for today and tomorrow, predicted prices marked (see below).
- **Dated rate schedule**: energy tax, supplier purchase fee, feed-in fee, VAT
  and net metering (saldering) per period. Add announced changes in advance;
  they apply automatically on their date. Net metering is on until
  31 Dec 2026 and off from 1 Jan 2027 by default.

**How energy is measured**

- Power sensors are integrated on **every state change** (previous reading held
  until the next one, like Home Assistant's own integration helper), plus a
  10 s heartbeat while readings stay constant. No reading is skipped.
- Optional **P1 kWh counters** for grid import/export: the smart meter counts
  continuously (1 Wh resolution) and nets the three phases exactly like your
  supplier bills. When set, grid import/export and the money use these.
  If the P1 meter drops out, it falls back to the power sensors and
  re-baselines when it returns (no double counting). Attribute
  `grid_energy_source` on *Pricing mode* shows what is used.
- The battery split always uses power, because it needs battery output and
  export at the same moment. Use the Solis grid export power for this (same
  Modbus poll as the battery power, so the readings line up).

Counters are stored on disk (survive restarts); entities update once a minute.

## Install

1. Copy `custom_components/solar_payback` to `/config/custom_components/solar_payback`.
2. Restart Home Assistant.
3. Settings > Devices & services > Add integration > **Solar & Battery Payback**.

## Setup values for a Solis S6-EH3P (Solis Modbus) + EnergyZero

| Field | Entity |
|---|---|
| Battery discharge power | `sensor.general_house_solis_s6_eh3p_battery_discharge_power` |
| Grid import power | `sensor.general_house_solis_s6_eh3p_grid_import_power` |
| Grid export power | `sensor.general_house_solis_s6_eh3p_grid_export_power` |
| House consumption power | `sensor.general_house_solis_s6_eh3p_household_load_power` |
| Grid import kWh counters | `sensor.slimmelezer_energy_consumed_tariff_1`, `sensor.slimmelezer_energy_consumed_tariff_2` |
| Grid export kWh counters | `sensor.slimmelezer_energy_produced_tariff_1`, `sensor.slimmelezer_energy_produced_tariff_2` |
| Spot price sensor | `sensor.energyzero_today_energy_current_hour_price` (includes VAT: ON) |
| I keep the VAT on feed-in income | OFF if VAT-registered for the battery |
| Year the battery was put into use | e.g. 2026 |

Check the spot price: the integration's **Import price (all-in)** should match
your supplier's all-in price for the current hour.

Then fill in the two numbers on the device page:
**Investment (after VAT refund)** and **Battery cost excl. VAT**.

## Rate schedule

Edit later via the integration's **Configure** button. Each period only needs
the fields that change; everything else carries over from the period before.
Amounts are EUR/kWh **excluding VAT** (supplier prices quoted incl. VAT:
divide by 1.21).

| Field | Meaning |
|---|---|
| `energy_tax` | Energiebelasting |
| `purchase_fee` | Supplier markup per kWh bought (inkoopvergoeding) |
| `feed_in_fee` | Cost per kWh fed in (terugleverkosten, verkoopvergoeding) |
| `feed_in_credit` | Fixed amount the supplier adds per kWh fed in |
| `vat` | VAT as a fraction, e.g. `0.21` |
| `net_metering` | `true` while saldering applies (until 31 Dec 2026) |
| `net_metering_includes_purchase_fee` | Supplier also nets the purchase fee on netted kWh |
| `feed_in_bonus` | List of bonus rules (below); `[]` removes inherited bonuses |
| `price_interval` | How the supplier bills: `hour` (average of the four quarter-hour prices) or `quarter_hour`. Leave out to use prices as the source publishes them |

`price_interval` makes a supplier switch automatic: e.g. `hour` in the ANWB
period and `quarter_hour` in a Zonneplan period starting 2027-01-01. With
quarter-hour prices from Nord Pool, the forecast sensors then show hourly
slots up to 31 December and quarter-hour slots from 1 January.

### Feed-in bonus rules

| Field | Meaning | Default |
|---|---|---|
| `percent` | Bonus percentage, e.g. `10` | `0` (needs `percent` and/or `fixed`) |
| `of` | `market` (spot price) or `market_plus_credit` (spot + `feed_in_credit`) | `market` |
| `fixed` | Fixed EUR/kWh (excl. VAT) paid only while the rule applies; the percentage is also taken over it | `0` |
| `from` / `until` | Daily window: `'HH:MM'`, `sunrise` or `sunset` (may wrap midnight) | all day |
| `max_kwh_per_year` | Cap per calendar year | none |
| `only_positive` | Only when the basis is above zero | `true` |
| `name` | Label shown on the card; also keeps the cap counter stable | |

Quote times (`'06:00'`). Sunrise/sunset come from your Home Assistant location.
The bonus earned shows in **Feed-in bonus this year**; the current bonus is an
attribute of **Feed-in value** and is shown on the card.

### Examples per supplier (dynamic contracts, from 2027)

Check the supplier's current terms; these are the published terms as of
November 2026.

```yaml
# ANWB Energie: bare market price, no feed-in costs
- from: '2027-01-01'
  energy_tax: 0.08802
  purchase_fee: 0.014876        # 0.018 incl. VAT
  net_metering: false

# Zonneplan: from 2027 the 0.02 credit is part of the Zonnebonus:
# (market + 0.0165) x 1.10 between sunrise and sunset, max 7,500 kWh,
# only when market + 0.0165 > 0; outside that, the bare market price.
- from: '2027-01-01'
  energy_tax: 0.08802
  purchase_fee: 0.016529        # 0.02 incl. VAT
  feed_in_credit: 0.0
  net_metering: false
  feed_in_bonus:
    - name: zonnebonus
      percent: 10
      fixed: 0.016529           # the 0.02 incl. VAT credit
      from: sunrise
      until: sunset
      max_kwh_per_year: 7500
# (If Zonneplan pays the credit on every kWh instead, use
#  feed_in_credit: 0.016529 and a bonus with of: market_plus_credit, no fixed.)

# NextEnergy: + 50% of market price 06:00-22:00, max 6,000 kWh
- from: '2027-01-01'
  energy_tax: 0.08802
  purchase_fee: 0.018099        # 0.0219 incl. VAT
  net_metering: false
  feed_in_bonus:
    - name: zonnebonus
      percent: 50
      from: '06:00'
      until: '22:00'
      max_kwh_per_year: 6000

# Frank Energie: + 0.0182 per kWh fed in; + 15% daytime with Slim Terugleveren
- from: '2027-01-01'
  energy_tax: 0.08802
  purchase_fee: 0.015041        # 0.0182 incl. VAT
  feed_in_credit: 0.015041
  net_metering: false
  feed_in_bonus:
    - name: terugleverbonus
      percent: 15
      from: sunrise
      until: sunset

# Tibber: sale fee per kWh fed in
- from: '2027-01-01'
  energy_tax: 0.08802
  purchase_fee: 0.020496        # 0.0248 incl. VAT
  feed_in_fee: 0.014876         # 0.018 incl. VAT
  net_metering: false
```

## Price model

- Import: (spot + purchase fee + energy tax) x (1 + VAT)
- Supplier income per kWh fed in: spot + feed-in credit + bonuses
  (incl. VAT only if "I keep the VAT on feed-in income" is on)
- Feed-in value: supplier income - feed-in fee x (1 + VAT)
  + while net metering applies to this kWh: (energy tax [+ purchase fee]) x (1 + VAT)
- Net metering applies while this year's export is below this year's import.

Battery split: solar feeds the house first; export while the battery
discharges counts as battery-to-grid, up to the discharge power.

## Price forecasts for Predbat

The integration fetches today's and tomorrow's spot prices and applies your
rate schedule to every slot, so Predbat plans with exactly the prices this
integration uses for the payback figures:

| Sensor | Value per slot |
|---|---|
| `sensor.solar_battery_import_price_forecast` | All-in buy price: (spot + purchase fee + energy tax) incl. VAT |
| `sensor.solar_battery_export_price_forecast` | Feed-in value: spot + credit + bonuses in their time window - feed-in fee, plus tax (and fee) back while net metering applies |

- State: the price of the current slot. Attribute `raw_today`: every known slot
  (today, and tomorrow once published around 14:00) as `start`/`end`/`value`
  in EUR/kWh, the same format as a typical EnergyZero template for Predbat.
- Net metering is assumed to continue for the rest of the year as it is now
  (export below import); slots from 1 January 2027 automatically use the new
  rates, so on 31 December Predbat already sees the next day's real prices.
- Bonuses with a yearly cap drop out of the forecast once the cap is used.
- The lists are not stored in the recorder database.

**Price source,** refreshed every quarter hour, first match wins:

1. A **Price list sensor** chosen under Configure: any sensor with
   `raw_today`/`raw_tomorrow`, `prices` or `forecast` attributes
   (start + value/price per slot); "includes VAT" then applies to it.
2. The **Nord Pool** integration (built into Home Assistant, area NL, EUR):
   quarter-hour day-ahead prices. Recommended for suppliers that bill per
   quarter hour (e.g. Zonneplan).
3. The **EnergyZero** integration (also what Home Assistant uses for ANWB
   Energie): hourly prices.

Use `price_interval` in the rate schedule to match how your supplier bills.

The same list also gives the integration its own current price, so prices
switch exactly at the start of each slot instead of when a sensor polls.

**In Predbat's `apps.yaml`,** replace your own price template sensors with the
two forecast sensors (keep the same setting names you use now), e.g.
`sensor.predbat_import_price_nl` -> `sensor.solar_battery_import_price_forecast`
and `sensor.predbat_export_price_nl` -> `sensor.solar_battery_export_price_forecast`.
The old EnergyZero template can then be removed.

### Predicted prices (plan for tomorrow before 13:00)

Without tomorrow's prices, Predbat copies today's prices into tomorrow. On a
cheap day it then sees no reason to fill the battery for an expensive
tomorrow, and by the time the real prices come out the cheap hours are gone.

Pick a **Price prediction sensor** under Configure to fill the forecast
sensors beyond the published prices:

1. Install the [EPEX Predictor](https://github.com/b3nn0/EpexPredictor)
   integration (public server or its local App), region **NL**,
   **surcharge 0** and **tax 0**: this integration adds your own fees, tax
   and VAT.
2. Choose its **Price prediction** sensor as the Price prediction sensor.
   Any sensor with a price list in the formats above works too, as bare spot
   prices excluding VAT.

- Predicted slots follow the last published slot (normally from midnight
  until the prediction ends, several days ahead), get your rate schedule
  like real prices and carry `predicted: true`. Attributes `predicted_from`
  and `predicted_slots` show where they start and how many there are.
- Published prices always replace predicted ones as soon as they appear.
- Predictions are only used for the forecast sensors, never for the savings.
- **Prediction damping** (0-100 %) pulls predicted prices towards their
  daily average, so Predbat cycles the battery less eagerly for a predicted
  peak or dip that may not happen. Start at 0 % and raise it if Predbat
  charges for peaks that don't come.

## Service `solar_payback.set_counter`

Set any counter, e.g. add savings or grid import/export from earlier in the
year (the net metering cap uses this year's import/export):

```yaml
action: solar_payback.set_counter
data:
  counter: grid_import_year
  value: 2350
```

## Dashboard card

The integration ships its own card and loads it automatically: no separate
install or resource to add. Edit a dashboard > **Add card** > search for
**Solar & Battery Payback**. It finds its entities by itself.

It shows total savings since the start (with this year, today and this month), payback
progress with the estimated date, the battery house/grid split with the VAT
to report, and the current buy and feed-in prices. Tap any value for its
history.

```yaml
type: custom:solar-payback-card
title: Solar & Battery   # optional
show_vat: true           # battery use + VAT section
show_prices: true        # current prices + next rate change
```

After an update, reload the browser page once if the card looks unchanged.

An entities-card alternative is in `dashboard_card.yaml`.

## Price chart card

The integration also ships a price chart, loaded the same way: **Add card** >
search for **Solar & Battery price chart**. It is the Home Assistant version
of the [Energy Price Chart](https://github.com/AivarasAukselis/ks-energy-chart)
card for Kiosk Satellite.

![Price chart, tomorrow predicted](docs/price-chart.png)

| What | How it shows |
|---|---|
| Buy price | Bars per hour, colored by price. Past hours are dimmed, the current hour is solid |
| Sell price | Step line (or a marker in each bar). Red shading below zero marks hours where feeding in costs money |
| Predicted prices | Hatched bars with a solid edge at their value and a dotted sell line, on a tinted stretch labelled **Predicted** (see [Predicted prices](#predicted-prices-plan-for-tomorrow-before-1300)) |
| Cheapest and dearest hour ahead | Value labels above those bars; outlined with ≈ when predicted |
| Solar forecast | Dashed line on the kW axis (right), from Solcast |
| Solar production | Solid line with a dot for the live value, from the PV power sensor's 5-minute statistics |
| Any hour | Hover, or tap and drag, to see buy, sell, forecast and production for that hour |

It finds its entities by itself: this integration's two price forecast
sensors, the Solcast `forecast_today`/`forecast_tomorrow` sensors and a
`…pv_power` power sensor. Check them once in the card editor.

```yaml
type: custom:solar-payback-price-chart
title: Energy prices                 # optional; default follows the time span
entity: sensor.solar_battery_import_price_forecast
sell_entity: sensor.solar_battery_export_price_forecast
forecast_today: sensor.solcast_pv_forecast_forecast_today
forecast_tomorrow: sensor.solcast_pv_forecast_forecast_tomorrow
pv_power: sensor.inverter_total_pv_power   # W or kW
span: auto            # auto (today, and tomorrow once known) | today_tomorrow | today | rolling (next 24 h)
resolution: hour      # hour (hourly average) | native (each published slot)
sell_style: step      # step | marker | off
sell_color: "#b388ff"
solar_color: "#ffd400"
show_forecast: true
show_actual: true
show_extremes: true
dim_past: true
show_predicted: true  # off: published prices only
show_header: true     # Buy now / Sell now / Solar now
show_legend: true
price_top: 40         # the price axis reaches at least this many cents
blend: true           # fade bar colors between thresholds
thresholds:           # optional, lowest first, EUR/kWh
  - { value: -999, color: "#1b9fd5" }
  - { value: 0, color: "#1aa000" }
  - { value: 0.15, color: "#8ada61" }
  - { value: 0.2, color: "#f5ff57" }
  - { value: 0.4, color: "#ff7400" }
  - { value: 0.6, color: "#f24949" }
```

With **span: auto**, predicted prices count as known, so tomorrow shows in the
morning. In a sections dashboard the card takes the full width and 6 rows.

## Releases

Bump `version` in `custom_components/solar_payback/manifest.json` and push to
`main`. The GitHub Action runs the tests and, if they pass and the version is
new, creates tag `vX.Y.Z` and a release. The Marketplace then offers the update.

## Tests

```bash
pip install -r requirements_test.txt
pytest
```

The price chart card's data and model code is tested on Node.js
(`tests/price_chart.test.js`, run by pytest; skipped without Node).

Not tax advice: the private-use method follows the Belastingdienst example
but is not an officially approved calculation.
