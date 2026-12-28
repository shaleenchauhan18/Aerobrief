import { bothRange, bothTimes, leaveText, pauseButton } from "../frontend/format.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { dispatchAlerts } from "../frontend/brief.js";
import { departureAdvice, departureOutlook, flightCheck } from "../frontend/check.js";
import { buildHistory, buildTafTimeline, historySummary, hourlyWind, visibilityBlocks } from "../frontend/charts.js";
import { notePlace, TERMS } from "../frontend/glossary.js";
import { runwayArea } from "../frontend/map.js";
import { flightLink, readFlightLink } from "../frontend/share.js";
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

test("hourly wind keeps the prevailing speed apart from gust and temporary peaks", () => {
  const hours = hourlyWind(buildTafTimeline(taf([
    group("BASE", 6, 36, wind(8, 18)),
    group("FM", 9, 36, wind(5)),
    group("TEMPO", 10, 11, wind(15, 25)),
  ]), ms(6)));
  assert.equal(hours.length, 24);
  assert.deepEqual([6, 9, 10, 11].map((h) => hours[h - 6].speed), [8, 5, 5, 5]);
  assert.deepEqual([6, 9, 10, 11].map((h) => hours[h - 6].peak), [18, 5, 25, 5]);
  const silent = hourlyWind(buildTafTimeline(taf([group("BASE", 6, 36, visibility(6000))]), ms(6)));
  assert.deepEqual([silent[0].speed, silent[0].peak], [null, null]);
});

test("visibility blocks take the worst value and cover short forecasts", () => {
  const long = visibilityBlocks(buildTafTimeline(taf([
    group("BASE", 6, 36, visibility(6000)), group("TEMPO", 10, 11, visibility(400)),
  ]), ms(6)));
  assert.deepEqual(long.map((block) => block.meters), [6000, 400, 6000, 6000, 6000, 6000, 6000, 6000]);
  assert.equal(long[1].from, ms(9));
  const short = buildTafTimeline(taf([group("BASE", 6, 11, wind(5))], 6, 11), ms(6));
  assert.deepEqual(visibilityBlocks(short).map((block) => block.meters), [null, null, null, null, null]);
});

const past = (hour, meters, speed_kt = null, gust_kt = null) => ({
  observed_at: at(hour), visibility: meters == null ? null : { meters }, wind: speed_kt == null ? null : { speed_kt, gust_kt },
});
const pastDay = (...observations) => ({ from: at(0), to: at(12), observations });

test("past reports keep their gaps: the line breaks and hours without a report have no bar", () => {
  const { start, end, visibility: line, hours, gaps } = buildHistory(pastDay(
    past(0, 800, 5), past(1, 12000, 8, 20), past(4, null, 6), past(5, 3000),
  ));
  assert.deepEqual([start, end, hours.length, gaps], [ms(0), ms(13), 13, true]);
  assert.deepEqual(line.map(({ y }) => y), [800, 10000, null, null, 3000]);
  assert.deepEqual([0, 1, 2, 4, 5].map((hour) => [hours[hour].speed, hours[hour].peak]), [[5, 5], [8, 20], [null, null], [6, 6], [null, null]]);
  const full = pastDay(...Array.from({ length: 13 }, (_, hour) => past(hour, 5000, 4)));
  assert.equal(buildHistory(full).gaps, false);
  assert.equal(buildHistory(pastDay()).gaps, true);
  const late = { ...past(1, 4000), observed_at: new Date(ms(1) + 1.8e6).toISOString() };
  const missed = buildHistory({ ...pastDay(past(0, 5000), late), to: at(2) });
  assert.deepEqual([missed.gaps, missed.visibility.map(({ y }) => y)], [true, [5000, null, 4000]]);
});

test("the past is summed up in plain words, without inventing missing values", () => {
  const says = (...reports) => historySummary(pastDay(...reports));
  assert.equal(says(past(0, 800, 5), past(1, 600, 8, 20), past(2, 2800, 6)),
    `Visibility rose from 800 m to 2,800 m. The lowest was 600 m at ${bothTimes(at(1))}. The strongest wind, including gusts, was 20 kt.`);
  assert.match(says(past(0, 5000), past(1, 900)), /^Visibility fell from 5,000 m to 900 m\. The lowest was 900 m/);
  assert.equal(says(past(0, 5000), past(1, 5000)), "Visibility stayed at 5,000 m.");
  assert.match(says(past(0, 5000), past(1, 900), past(2, 5000)), /is back at 5,000 m\. The lowest was 900 m/);
  assert.match(says(past(3, 700)), /^Visibility was 700 m in the only report/);
  assert.equal(says(past(3, null)), "No visibility was reported.");
  assert.match(says(), /^No report was received/);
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

const station = (icao, { metar = {}, runway = {}, ...changes } = {}) => ({
  airport: { icao, elevation_ft: 100 }, source: "live",
  metar: metar && {
    observed_at: at(6), flight_category: "VFR", ils_status: "CAT I", visibility: { meters: 10000 },
    ceiling_ft_agl: null, weather: [], clouds: [], ...metar,
  },
  taf: taf([group("BASE", 6, 36, visibility(9999))]),
  atmosphere: {
    density_altitude_ft: 500, carburettor_icing: { level: "LOW" },
    fog: { level: "LOW", detail: "" }, icing: { level: "LOW", detail: "" },
  },
  runway_analysis: { runways: [{ runway: "27", best: true, max_crosswind_kt: 5, below_ils_capability: false, ils: "CAT I", ...runway }] },
  ...changes,
});
const alertsFor = (destination, plan = { problems: [] }) => dispatchAlerts({
  plan, aircraft: { crosswind_limit_kt: 20, piston: false }, now: new Date(ms(7)),
  stations: { departure: station("VIDP"), destination, alternate: station("VAPO") },
});

const calm = { metar: { wind: { speed_kt: 5 } } };
const check = ({ departure = {}, destination = {}, alternate = {}, plan = {}, aircraft = {}, finder = null, delay = 0 } = {}) => {
  const build = (icao, { metar = {}, ...changes }) =>
    station(icao, { ...changes, metar: metar && { ...calm.metar, ...metar } });
  const result = flightCheck({
    plan: { problems: [], ete_minutes: 120, ...plan }, now: new Date(ms(7)), alternate: finder, delay,
    aircraft: { crosswind_limit_kt: 20, piston: false, ...aircraft },
    stations: { departure: build("VIDP", departure), destination: build("VABB", destination), alternate: build("VAPO", alternate) },
  });
  return { ...result, levels: result.checks.map(({ level }) => level).join(" ") };
};

test("a clear flight is a go, and routine IFR does not stop an airliner", () => {
  assert.equal(check().levels, "go go go go");
  assert.equal(check({ destination: { metar: { flight_category: "IFR" } } }).level, "go");
  assert.equal(check({ destination: { metar: { flight_category: "IFR" } }, aircraft: { piston: true } }).level, "caution");
  assert.equal(check({ destination: { metar: { flight_category: "IFR" }, runway: { ils: null } } }).level, "caution");
});

test("broken limits are a no-go", () => {
  assert.equal(check({ plan: { problems: ["Too heavy"] } }).levels, "stop go go go");
  assert.equal(check({ departure: { runway: { max_crosswind_kt: 21 } } }).levels, "go stop go go");
  const storm = check({ destination: { metar: { weather: [{ descriptor: "TS", recent: false, description: "Thunderstorm" }] } } });
  assert.equal(storm.levels, "go go stop go");
  assert.match(storm.checks[2].reasons[0], /Thunderstorm/);
});

test("low visibility depends on the runway and the aircraft", () => {
  const fog = { metar: { ils_status: "CAT III", flight_category: "LIFR" } };
  assert.equal(check({ destination: { ...fog, runway: { ils: "CAT III" } } }).level, "caution");
  assert.equal(check({ destination: { ...fog, runway: { ils: "CAT III" } }, aircraft: { piston: true } }).level, "stop");
  assert.equal(check({ destination: { ...fog, runway: { below_ils_capability: true } } }).level, "stop");
});

test("only forecasts for the hours in use count", () => {
  const fogAt = (from, to) => ({ taf: taf([group("BASE", 6, 36, visibility(9999)), group("TEMPO", from, to, visibility(300))]) });
  assert.equal(check({ destination: fogAt(9, 10) }).levels, "go go stop go");
  assert.equal(check({ destination: fogAt(14, 18) }).level, "go");
  assert.equal(check({ departure: fogAt(9, 10) }).level, "go");
  assert.equal(check({ destination: { taf: null } }).level, "caution");
  assert.match(check({ destination: { taf: taf([group("BASE", 6, 8, visibility(9999))], 6, 8) } }).checks[2].reasons[0], /ends before arrival/);
});

test("missing weather is never a go, and a poor alternate only asks for another", () => {
  const missing = { metar: null, atmosphere: null };
  assert.equal(check({ destination: missing }).level, "unknown");
  assert.equal(check({ departure: { metar: { wind: null } } }).level, "unknown");
  assert.equal(check({ departure: { runway: { max_crosswind_kt: 30 } }, destination: missing }).level, "stop");
  const alternate = check({ alternate: missing });
  assert.equal(alternate.levels, "go go go caution");
  assert.ok(alternate.checks[3].reasons.includes("Choose another alternate."));
  assert.equal(check({ alternate: { source: "sample" } }).sample, true);
});

test("the alternate finder's result is used when there is one", () => {
  const finder = { source: "live", status: "suitable", reasons: [], cautions: [], conditions: { visibility: { meters: 5000 } }, basis: "forecast", runway: "28" };
  const missing = { metar: null, atmosphere: null };
  assert.equal(check({ alternate: missing, finder }).level, "go");
  assert.equal(check({ finder }).sample, false);
  assert.equal(check({ finder: { ...finder, source: "sample" } }).sample, true);
  const poor = check({ finder: { ...finder, status: "unsuitable", reasons: ["Visibility 400 m is below 1,500 m"] } });
  assert.equal(poor.levels, "go go go caution");
  assert.deepEqual(poor.checks[3].reasons, ["Visibility 400 m is below 1,500 m.", "Choose another alternate."]);
});

test("an old report is a caution, then unknown", () => {
  const observed = (hours) => ({ metar: { observed_at: new Date(ms(7) - hours * 3600000).toISOString() } });
  assert.equal(check({ departure: observed(1) }).level, "go");
  assert.equal(check({ departure: observed(2) }).level, "caution");
  assert.equal(check({ departure: observed(4) }).level, "unknown");
  assert.equal(check({ departure: { delayed_since: new Date(ms(7)).toISOString() } }).delayed, true);
  assert.equal(check().delayed, false);
});

const HOUR_MS = 3600000;
const forecastState = (changes = {}) => ({
  wind: { speed_kt: 5 }, visibility: { meters: 6000 }, weather: [], clouds: [], ceiling_ft_agl: null,
  flight_category: "VFR", ils_status: "CAT I", ...changes,
  runway: { runway: "28", best: true, ils: "CAT I", max_crosswind_kt: 5, below_ils_capability: false, ...changes.runway },
});
const FOG = { visibility: { meters: 200 }, flight_category: "LIFR", ils_status: "CAT III", runway: { below_ils_capability: true } };
const forecast = (...parts) => ({
  forecast: parts.map(([from, to, ...states]) => ({ from: new Date(ms(from)).toISOString(), to: new Date(ms(to)).toISOString(), states: states.map(forecastState) })),
});

test("a later flight is judged on the forecast around that time", () => {
  const clear = forecast([6, 30, {}]);
  const clearing = forecast([6, 12, FOG], [12, 30, {}]);
  const later = (hours, stations) => check({ finder: null, alternate: clear, departure: clear, destination: clear, ...stations, delay: hours * HOUR_MS });
  assert.equal(later(3).levels, "go go go go");
  assert.equal(later(3, { departure: clearing }).levels, "go stop go go");
  assert.equal(later(5, { departure: clearing }).levels, "go go go go");
  assert.equal(later(2, { destination: clearing }).levels, "go go stop go");
  assert.equal(later(4, { destination: clearing }).levels, "go go go go");
  assert.equal(later(4).eta, ms(13));
  const windy = forecast([6, 30, {}, { runway: { max_crosswind_kt: 25 } }]);
  assert.match(later(3, { departure: windy }).checks[1].reasons[0], /Crosswind of 25 kt/);
});

test("a later flight needs a forecast, but not a current report", () => {
  const clear = forecast([6, 18, {}]);
  const at = (hours, departure) => check({ departure, destination: clear, alternate: clear, delay: hours * HOUR_MS });
  assert.equal(at(3, { ...clear, metar: null }).levels, "go go go go");
  assert.equal(at(3, {}).checks[1].level, "unknown");
  assert.equal(at(12, clear).checks[1].level, "unknown");
  const storm = { metar: { weather: [{ descriptor: "TS", recent: false, description: "Thunderstorm" }] } };
  assert.match(at(1, { ...clear, ...storm }).checks[1].reasons[0], /forecast to improve/);
  assert.equal(at(3, { ...clear, ...storm }).checks[1].level, "go");
});

test("the outlook lists a result per hour and says when to leave", () => {
  const clearing = station("VIDP", { ...forecast([6, 12, FOG], [12, 20, {}]), metar: { wind: { speed_kt: 5 } } });
  const levels = departureOutlook({
    plan: { problems: [], ete_minutes: 60 }, aircraft: { crosswind_limit_kt: 20 }, now: new Date(ms(7)),
    stations: { departure: clearing, destination: station("VABB", { ...forecast([6, 20, {}]), metar: { wind: { speed_kt: 5 } } }) },
    delays: [0, 2, 5, 15].map((hours) => hours * HOUR_MS),
  });
  assert.deepEqual(levels.map(({ level }) => level), ["go", "stop", "go", "unknown"]);
  const say = (...items) => departureAdvice(items.map((level, index) => ({ level, label: `${index}:00` })));
  assert.equal(say("go", "go", "stop"), "Best time to leave: now until 2:00.");
  assert.equal(say("stop", "caution", "go", "go"), "Best time to leave: from 2:00.");
  assert.equal(say("stop", "caution", "stop"), "No hour is fully clear. Possible with caution: from 1:00 until 2:00.");
  assert.equal(say("go", "go", "unknown"), "Best time to leave: now until the forecast ends at 2:00.");
  assert.equal(say("caution", "caution"), "No hour is fully clear. Possible with caution: any hour shown.");
  assert.match(say("stop", "unknown"), /No good time/);
  assert.match(say("unknown"), /do not cover/);
});

test("hours from an earlier, longer forecast are marked", () => {
  const parts = forecast([6, 12, {}], [12, 30, {}]).forecast;
  Object.assign(parts[1], { longer: true, issued_at: "2026-12-22T05:00:00Z" });
  const at = (hours) => check({ departure: { forecast: parts }, destination: { forecast: parts }, alternate: { forecast: parts }, delay: hours * HOUR_MS });
  assert.deepEqual(at(2).checks.map(({ longer }) => Boolean(longer)), [false, false, false, false]);
  assert.deepEqual(at(4).checks.map(({ longer }) => Boolean(longer)), [false, false, true, true]);
  assert.equal(at(8).checks[1].longer, "2026-12-22T05:00:00Z");
  assert.equal(at(8).level, "go");
});

test("times show both zones and the Indian day", () => {
  assert.equal(bothTimes("2026-12-22T21:28:00Z"), "02:58 IST (21:28 UTC)");
  assert.equal(bothRange("2026-12-23T00:00:00Z", "2026-12-23T06:00:00Z"), "23 Dec 05:30 to 11:30 IST (00:00 to 06:00 UTC)");
  assert.equal(bothRange("2026-12-22T15:00:00Z", "2026-12-23T00:00:00Z"), "22 Dec 20:30 to 23 Dec 05:30 IST (15:00 to 00:00 UTC)");
  assert.match(bothRange("2026-12-22T15:00:00Z", null), /^22 Dec 20:30 IST/);
});

test("departure times show the Indian day", () => {
  assert.equal(leaveText(Date.parse("2026-12-22T19:00:00Z"), Date.parse("2026-12-22T15:00:00Z")), "Tomorrow 00:30 IST (19:00 UTC)");
  assert.equal(leaveText(Date.parse("2026-12-22T16:00:00Z"), Date.parse("2026-12-22T15:00:00Z")), "Today 21:30 IST (16:00 UTC)");
});

test("a sample flight leaves when its reports were made", () => {
  const sample = { source: "sample" };
  const result = check({ departure: sample, destination: sample, alternate: sample });
  assert.equal(result.eta, ms(8));
});

test("a clear briefing has no alerts", () => assert.deepEqual(alertsFor(station("VABB")), []));

test("alerts name the station and put warnings first", () => {
  const alerts = alertsFor(station("VABB", {
    metar: { flight_category: "LIFR", ils_status: "CAT III", weather: [{ descriptor: "TS", recent: false, description: "Thunderstorm with rain" }] },
    runway: { max_crosswind_kt: 16, below_ils_capability: true },
    taf: taf([group("BASE", 6, 36, visibility(400))]),
  }), { problems: ["Payload exceeds the maximum"] });
  assert.deepEqual(alerts.map((a) => [a.level, a.scope]), [
    ["warning", "Flight"], ["warning", "VABB"], ["warning", "VABB"], ["warning", "VABB"], ["caution", "VABB"],
  ]);
  assert.match(alerts[1].text, /CAT III, beyond runway 27/);
  assert.match(alerts[3].text, /Forecast below CAT I minima/);
  assert.match(alerts[4].text, /close to the 20 kt limit/);
});

test("crosswind limit, missing weather and sample data raise warnings", () => {
  assert.match(alertsFor(station("VABB", { runway: { max_crosswind_kt: 21 } }))[0].text, /exceeds the 20 kt limit/);
  assert.deepEqual(alertsFor(station("VABB", { runway: { max_crosswind_kt: 15 } })), []);
  const missing = alertsFor(station("VABB", { metar: null, atmosphere: null, taf: null }));
  assert.deepEqual(missing.map((a) => a.level), ["warning", "caution"]);
  assert.match(alertsFor(station("VABB", { source: "sample" }))[0].text, /sample weather/);
  assert.match(alertsFor(station("VABB", { metar: { observed_at: at(5) } }))[0].text, /120 minutes old/);
});

test("every word marked for explanation has a meaning, and every meaning is used", () => {
  const read = (name) => readFileSync(new URL(`../frontend/${name}`, import.meta.url), "utf8");
  const app = read("app.js");
  const used = new Set([
    ...[...read("index.html").matchAll(/data-term="([^"]+)"/g)].map((match) => match[1]),
    ...[...(app + read("scenarios.js")).matchAll(/\bterm\("([^"]+)"/g)].map((match) => match[1]),
    // Named through a lookup in app.js: flight categories, forecast limits and fuel.
    "vfr", "mvfr", "ifr", "lifr", "minima", "contingency", "reserve",
  ]);
  assert.deepEqual([...used].sort(), Object.keys(TERMS).sort());
  for (const [title, text] of Object.values(TERMS)) assert.ok(title && text.endsWith("."), title);
});

test("a meaning opens under its word, above it near the bottom, and never off the side", () => {
  const view = { width: 375, height: 800 };
  const note = { width: 340, height: 150 };
  assert.deepEqual(notePlace({ left: 20, top: 100, bottom: 120 }, note, view), { left: 20, top: 128 });
  assert.deepEqual(notePlace({ left: 300, top: 700, bottom: 720 }, note, view), { left: 23, top: 542 });
  assert.deepEqual(notePlace({ left: 0, top: 60, bottom: 80 }, note, { width: 375, height: 200 }), { left: 12, top: 88 });
});

const { airports } = JSON.parse(readFileSync(new URL("../backend/data/airports.json", import.meta.url)));
const presets = [
  { id: "A320", default_altitude_ft: 35000, default_payload_kg: 16000 },
  { id: "C172", default_altitude_ft: 6500, default_payload_kg: 170 },
];
const readLink = (query) => readFlightLink(query, airports, presets);
const sharedPlan = {
  departure: "VIDP", destination: "VOGO", aircraft: "A320", alternate: "VOBL", alternate_auto_selected: true, cruise_altitude_ft: 35000,
};

test("a shared link opens the same flight and leaves out what the other person gets anyway", () => {
  const usual = new URL(flightLink(sharedPlan, 16000, presets[0], "https://example.test/?old=1#route"));
  assert.equal(usual.href, "https://example.test/?from=VIDP&to=VOGO&aircraft=A320");
  assert.deepEqual(readLink(usual.search), {
    departure: "VIDP", destination: "VOGO", aircraft: "A320", alternate: null, altitude_ft: null, payload_kg: null,
  });
  const changed = flightLink(
    { ...sharedPlan, alternate_auto_selected: false, cruise_altitude_ft: 31000 }, 12000.54, presets[0], "https://example.test/",
  );
  assert.deepEqual(readLink(new URL(changed).search), {
    departure: "VIDP", destination: "VOGO", aircraft: "A320", alternate: "VOBL", altitude_ft: 31000, payload_kg: 12000.5,
  });
});

test("a shared link accepts small letters and the old Goa code, and ignores unrelated parameters", () => {
  const flight = readLink("?from=vidp&to=vago&aircraft=C172&utm_source=chat");
  assert.deepEqual([flight.departure, flight.destination, flight.aircraft], ["VIDP", "VOGO", "C172"]);
  assert.equal(readLink(""), null);
  assert.equal(readLink("?utm_source=chat"), null);
});

test("a shared link with any missing or wrong part is refused whole", () => {
  const good = "from=VIDP&to=VABB&aircraft=A320";
  assert.equal(readLink(good).error, undefined);
  for (const query of [
    "from=VIDP", "from=VIDP&to=VABB", "from=VIDP&to=VIDP&aircraft=A320", "from=VIDP&to=EGLL&aircraft=A320",
    "from=VIDP&to=VABB&aircraft=A380", "from=VIDP&to=%3Cimg%20src%3Dx%3E&aircraft=A320", `${good}&to=VOBL`,
    `${good}&alternate=VABB`, `${good}&alternate=`, `${good}&altitude=999`, `${good}&altitude=45001`,
    `${good}&altitude=3e4`, `${good}&altitude=FL350`, `${good}&payload=-1`, `${good}&payload=100001`, `${good}&payload=`,
  ]) assert.deepEqual(readLink(query), { error: true }, query);
});

test("the airport close-up is square, centred and holds the longest runway at every airport", () => {
  const { airports } = JSON.parse(readFileSync(new URL("../backend/data/airports.json", import.meta.url), "utf8"));
  assert.equal(airports.length, 16);
  for (const airport of airports) {
    const [[south, west], [north, east]] = runwayArea(airport);
    const longest = Math.max(...airport.runways.map(({ length_ft }) => length_ft)) * 0.3048;
    const height = (north - south) * 111320;
    const width = (east - west) * 111320 * Math.cos((airport.latitude * Math.PI) / 180);
    near(height, width, 1);
    near((south + north) / 2, airport.latitude, 1e-9);
    near((west + east) / 2, airport.longitude, 1e-9);
    assert.ok(height > longest && height < 2 * longest, airport.icao);
  }
});

test("a button that was disabled while working gets the keyboard focus back, unless it has moved on", () => {
  const page = { body: {}, activeElement: null };
  globalThis.document = page;
  try {
    const button = { disabled: false, focus() { page.activeElement = this; } };
    const press = (before, meanwhile) => {
      page.activeElement = before;
      const resume = pauseButton(button);
      assert.equal(button.disabled, true);
      page.activeElement = meanwhile;
      resume();
      assert.equal(button.disabled, false);
      return page.activeElement;
    };
    const field = {};
    assert.equal(press(button, page.body), button);
    assert.equal(press(button, field), field);
    assert.equal(press(field, field), field);
    assert.equal(press(page.body, page.body), page.body);
  } finally {
    delete globalThis.document;
  }
});
