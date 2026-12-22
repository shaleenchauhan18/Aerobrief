import assert from "node:assert/strict";
import test from "node:test";

import { buildTafTimeline } from "../frontend/charts.js";
import { topOfDescent, trueAirspeed, windCorrection } from "../frontend/e6b.js";

const at = (hour) => new Date(Date.UTC(2026, 11, 22, hour)).toISOString();
const ms = (hour) => Date.parse(at(hour));
const near = (actual, expected, tolerance) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);
const group = (change, from, to, values = {}) => ({
  change, valid_from: at(from), valid_to: at(to), wind: null, visibility: null, clouds: [],
  sky_clear: false, ceiling_ft_agl: null, ...values,
});
const visibility = (meters) => ({ visibility: { meters } });
const wind = (speed_kt, gust_kt = null) => ({ wind: { speed_kt, gust_kt } });
const taf = (periods, from = 6, to = 36) => ({ valid_from: at(from), valid_to: at(to), periods });
const stateAt = (timeline, hour) => timeline.points.find((point) => point.time === ms(hour));

test("covers 24 hours from the current hour", () => {
  const timeline = buildTafTimeline(taf([group("BASE", 6, 36, visibility(6000))]), ms(8) + 1.5e6);
  assert.deepEqual([timeline.start, timeline.end], [ms(8), ms(32)]);
  assert.deepEqual(timeline.periods, []);
});

test("stops where the forecast ends and handles expired forecasts", () => {
  const short = taf([group("BASE", 6, 15, visibility(6000))], 6, 15);
  assert.equal(buildTafTimeline(short, ms(8)).end, ms(15));
  assert.equal(buildTafTimeline(short, ms(500)).start, ms(6));
  assert.equal(buildTafTimeline(null), null);
  assert.equal(buildTafTimeline({ valid_from: null, valid_to: null, periods: [] }), null);
});

test("BECMG uses the worse value during the change and inherits missing groups", () => {
  const timeline = buildTafTimeline(taf([
    group("BASE", 6, 36, { ...visibility(3000), ...wind(12, 22) }),
    group("BECMG", 10, 12, visibility(800)),
    group("BECMG", 16, 18, { ...visibility(6000), ...wind(5) }),
  ]), ms(6));
  assert.deepEqual([9, 10, 12, 16, 18].map((h) => stateAt(timeline, h).prevailing.visibility), [3000, 800, 800, 800, 6000]);
  assert.deepEqual([12, 16, 18].map((h) => stateAt(timeline, h).prevailing.speed), [12, 12, 5]);
  assert.deepEqual([16, 18].map((h) => stateAt(timeline, h).prevailing.gust), [22, null]);
});

test("TEMPO overlays without changing prevailing conditions", () => {
  const timeline = buildTafTimeline(taf([
    group("BASE", 6, 36, visibility(6000)),
    group("TEMPO", 10, 12, visibility(400)),
    group("PROB TEMPO", 11, 13, visibility(200)),
  ]), ms(6));
  assert.equal(stateAt(timeline, 10).temporary.visibility, 400);
  assert.equal(stateAt(timeline, 11).temporary.visibility, 200);
  assert.equal(stateAt(timeline, 11).prevailing.visibility, 6000);
  assert.equal(stateAt(timeline, 13).temporary, null);
  assert.deepEqual(timeline.periods, [{ level: "cat1", from: ms(10), to: ms(13) }]);
});

test("FM replaces conditions at once, and thresholds are exclusive", () => {
  const timeline = buildTafTimeline(taf([
    group("BASE", 6, 36, visibility(4800)),
    group("FM", 10, 36, visibility(4700)),
    group("FM", 12, 36, visibility(800)),
    group("FM", 14, 36, visibility(799)),
    group("FM", 16, 36, { ...visibility(9999), clouds: [{}], ceiling_ft_agl: 900 }),
    group("FM", 18, 36, { ...visibility(9999), sky_clear: true }),
  ]), ms(6));
  assert.deepEqual(timeline.periods, [
    { level: "ifr", from: ms(10), to: ms(14) },
    { level: "cat1", from: ms(14), to: ms(16) },
    { level: "ifr", from: ms(16), to: ms(18) },
  ]);
});

test("top of descent", () => {
  const result = topOfDescent({ cruise: 35000, target: 3000, groundSpeed: 450, angle: 3 });
  near(result.distance, 100.5, 0.1);
  near(result.rate, 2388, 3);
  near(result.minutes, 13.4, 0.05);
  assert.throws(() => topOfDescent({ cruise: 3000, target: 3000, groundSpeed: 100, angle: 3 }));
});

test("true airspeed", () => {
  near(trueAirspeed({ ias: 120, altitude: 0 }).tas, 120, 0.1);
  near(trueAirspeed({ ias: 100, altitude: 10000 }).tas, 116.2, 0.5);
  const jet = trueAirspeed({ ias: 280, altitude: 35000 });
  near(jet.mach, 0.8214, 0.0005);
  near(jet.tas, 473.4, 0.5);
  assert.ok(trueAirspeed({ ias: 280, altitude: 35000, oat: -40 }).tas > jet.tas);
  assert.throws(() => trueAirspeed({ ias: 450, altitude: 45000 }));
});

test("wind correction angle", () => {
  const right = windCorrection({ course: 0, tas: 100, windDirection: 90, windSpeed: 20 });
  near(right.correction, 11.54, 0.01);
  near(right.groundSpeed, 97.98, 0.01);
  const left = windCorrection({ course: 0, tas: 100, windDirection: 270, windSpeed: 20 });
  near(left.heading, 348.46, 0.01);
  near(windCorrection({ course: 90, tas: 100, windDirection: 90, windSpeed: 20 }).groundSpeed, 80, 1e-9);
  assert.throws(() => windCorrection({ course: 0, tas: 50, windDirection: 90, windSpeed: 60 }));
  assert.throws(() => windCorrection({ course: 0, tas: 50, windDirection: 0, windSpeed: 60 }));
});
