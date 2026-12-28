import { dispatchAlerts, renderBrief } from "./brief.js";
import { buildHistory, buildTafTimeline, drawHistoryCharts, drawTafCharts, FUEL_LABELS, historySummary, visibilityBlocks } from "./charts.js";
import { departureAdvice, departureOutlook, flightCheck } from "./check.js";
import { initPractice } from "./scenarios.js";
import { initE6B } from "./e6b.js";
import {
  bothDayTimes, bothRange, bothTimes, durationText, el, fact, feet, indiaTime, leaveText, number, pauseButton, periodText, rvrText, skyText, visibilityText, windText,
} from "./format.js";
import { initGlossary, keepTermFocus, term } from "./glossary.js";
import { runwayArea } from "./map.js";
import { flightLink, readFlightLink } from "./share.js";
import { degrees, shape, WindRose } from "./windrose.js";

// NASA's mosaic has even colour across the country; Sentinel-2 is sharp enough to show runways.
// Only the 2016 Sentinel-2 mosaic is CC BY 4.0. Later years are for non-commercial use.
const SATELLITE = [
  {
    url: "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg",
    maxZoom: 7, attribution: '<a href="https://earthdata.nasa.gov/gibs">NASA GIBS</a>',
  },
  {
    url: "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg",
    minZoom: 8, maxZoom: 14,
    attribution: '<a href="https://cloudless.eox.at">EOxCloudless</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2016 &amp; 2017)',
  },
];

const REFRESH_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const CATEGORY_TONE = { VFR: "good", MVFR: "info", IFR: "bad", LIFR: "severe" };
const CATEGORY_MEANING = {
  VFR: " means clear enough to fly by sight.",
  MVFR: " means marginal: flying by sight is possible, with care.",
  IFR: " means low visibility or cloud, so pilots fly on instruments.",
  LIFR: " means very low visibility or cloud. Landing may not be possible.",
};
const VERDICTS = {
  go: ["Go", "good", "Nothing in the weather or limits stands in the way."],
  caution: ["Go with caution", "warn", "The flight is possible, but look at the amber points first."],
  stop: ["No-go", "bad", "At least one limit is broken. See the red points."],
  unknown: ["Can’t tell", "unknown", "A report or forecast needed for this decision is missing."],
};
const ALTERNATE_BASIS = {
  requested: "", weather: ", best mix of distance and weather on arrival",
  nearest: ", nearest with a suitable runway; none close by is confirmed to have good enough weather",
};
const CHECK_ICONS = { go: "M4 10.5l4 4L16 6", caution: "M10 4v8M10 15.5v.5", stop: "M5 5l10 10M15 5 5 15", unknown: "M4 10h12" };
const ILS_TONE = { "CAT I": "good", "LVP Alert": "warn", "CAT II": "bad", "CAT III": "severe" };
const FILL = { good: "#57b881", info: "#6ba4ee", bad: "#e67061", severe: "#cf85d8" };
const RISK_TONE = { LOW: "good", MODERATE: "warn", HIGH: "bad", SEVERE: "severe", ACTIVE: "severe", UNKNOWN: "unknown" };

const PLANE = "M50 3c3.2 0 5 6 5 14v20l39 25v7L55 58l-1.5 21L67 88v5l-17-4-17 4v-5l13.5-9L45 58 6 69v-7l39-25V17c0-8 1.8-14 5-14z";
const FUEL_TONE = { trip: "good", contingency: "unknown", alternate: "info", final_reserve: "warn", taxi: "plain" };

const $ = (id) => document.getElementById(id);
const state = {
  airports: [], aircraft: [], briefing: null, runway: null, plan: null, timeline: null, history: null, stations: {}, request: null, alternatesRequest: 0, checkRequest: 0, historyRequest: 0, planRequest: 0,
};
const rose = new WindRose($("windrose"));
let network = null;

function setValue(id, text, tone) {
  $(id).textContent = text;
  if (tone) $(id).dataset.tone = tone;
  else delete $(id).dataset.tone;
}

/** Warnings above the page. They are read aloud, so an unchanged list is left alone. */
function showNotices(messages) {
  const list = $("notices");
  if (JSON.stringify(messages) !== JSON.stringify([...list.children].map((item) => item.textContent))) {
    list.replaceChildren(...messages.map((text) => el("li", { text })));
  }
  list.hidden = !messages.length;
}

async function api(path, { signal, ...options } = {}) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(path, { ...options, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new Error(error.name === "TimeoutError" ? "The server took too long to respond" : "The server could not be reached");
  }
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  const detail = body?.detail;
  throw new Error(
    typeof detail === "string" ? detail
      : Array.isArray(detail) ? detail.map((d) => `${d.loc.at(-1)}: ${d.msg}`).join(". ")
        : `The server returned an error (${response.status})`,
  );
}

function headline(metar, analysis) {
  if (!metar) return "No current METAR. Use the forecast below, and treat conditions as unknown.";
  const weather = metar.weather.map((w) => w.description).join(", ");
  const sight = metar.visibility ? `${visibilityText(metar.visibility)} visibility` : "";
  const first = [weather, sight].filter(Boolean).join(", ");
  const best = analysis.runways.find((runway) => runway.best);
  if (!best) return first && `${first}.`;
  const reason = best.headwind_kt > 0 ? `with ${best.headwind_kt} kt of headwind`
    : `in ${metar.wind.calm ? "calm" : "variable"} wind`;
  return `${first ? `${first}. ` : ""}Runway ${best.runway} is the best choice ${reason}.`;
}

function renderSummary({ airport, metar, source, delayed_since: delayed, notices, runway_analysis: analysis }) {
  $("airport-name").replaceChildren(airport.city, " ", el("span", { text: airport.icao }));
  $("headline").textContent = headline(metar, analysis);
  const category = metar?.flight_category;
  $("category-meaning").replaceChildren(...(category ? [term(category.toLowerCase(), category), CATEGORY_MEANING[category]] : []));
  for (const node of document.querySelectorAll("[data-airport]")) node.textContent = airport.city;
  const variation = airport.magnetic_variation;
  $("airport-meta").textContent = [
    airport.name, `elevation ${feet(airport.elevation_ft)}`,
    `variation ${Math.abs(variation)}°${variation < 0 ? "W" : "E"}`,
  ].join(", ");
  setValue("flight-category", metar?.flight_category ?? "–", CATEGORY_TONE[metar?.flight_category]);
  setValue("ils-status", metar?.ils_status ?? "–", ILS_TONE[metar?.ils_status]);
  setValue("best-runway", analysis.best_runway ?? "–");
  const sourceText = source !== "live" ? "Sample weather" : delayed ? "Last real report" : "Live weather";
  setValue("source", sourceText, source === "live" && !delayed ? "good" : "warn");
  const messages = [...notices];
  if (source === "live" && metar?.observed_at) {
    const age = Math.round((Date.now() - new Date(metar.observed_at)) / 60000);
    if (age > 90 || delayed) messages.push(`This METAR is ${age < 60 ? `${age} min` : durationText(age)} old.`);
  }
  const best = analysis.runways.find((runway) => runway.best);
  if (best?.below_ils_capability && metar.ils_status !== "CAT I") {
    messages.push(`Conditions call for ${metar.ils_status}, beyond runway ${best.runway}'s listed ILS capability (${best.ils ?? "none"}).`);
  }
  showNotices(messages);
}

function renderConditions({ metar, raw }) {
  $("raw-metar").textContent = raw.metar ?? "No current METAR";
  if (!metar) {
    $("conditions").replaceChildren(el("p", { className: "muted", text: "No decoded conditions available." }));
    return;
  }
  const { wind, visibility } = metar;
  const temperature = (value) => (value == null ? "–" : `${value}°C`);
  $("conditions").replaceChildren(
    fact("Observed", metar.observed_at ? bothDayTimes(metar.observed_at) : "–"),
    fact(term("truewind", "Wind (true)"), windText(wind), wind?.sector_from_deg != null
      ? `Varying ${degrees(wind.sector_from_deg)} to ${degrees(wind.sector_to_deg)}` : ""),
    fact("Visibility", visibilityText(visibility), visibility
      ? `${visibility.statute_miles} statute miles${visibility.minimum_meters ? `; ${visibility.minimum_meters} m to the ${visibility.minimum_direction}` : ""}` : ""),
    fact("Weather", metar.weather.map((w) => w.description).join(", ") || "None reported"),
    fact(term("ceiling", "Cloud"), skyText(metar), `Ceiling: ${metar.ceiling_ft_agl == null ? "none reported" : feet(metar.ceiling_ft_agl)}`),
    fact(term("dewpoint", "Temperature / dew point"), `${temperature(metar.temperature_c)} / ${temperature(metar.dewpoint_c)}`),
    fact(term("qnh", "QNH"), metar.qnh_hpa == null ? "–" : `${metar.qnh_hpa} hPa`, metar.qnh_inhg == null ? "" : `${metar.qnh_inhg.toFixed(2)} inHg`),
    fact(term("rvr", "RVR"), metar.rvr.map(rvrText).join("; ") || "Not reported"),
  );
  if (metar.trend) $("conditions").append(fact("Trend", metar.trend === "NOSIG" ? "No significant change" : metar.trend));
}

function renderForecast({ taf, raw }) {
  $("raw-taf").textContent = raw.taf ? raw.taf.replace(/ (?=(BECMG|FM\d{6}|PROB\d\d|(?<!PROB\d\d )TEMPO)\b)/g, "\n  ") : "No current TAF";
  const rows = (taf?.periods ?? []).map((period) => {
    const { name, weather } = periodText(period);
    const times = period.valid_from ? bothRange(period.valid_from, period.valid_to) : "–";
    return el("tr", {},
      el("td", {}, el("strong", { text: name }), el("br"), times),
      el("td", { text: windText(period.wind) }),
      el("td", { text: visibilityText(period.visibility) }),
      el("td", { text: weather }));
  });
  if (!rows.length) rows.push(el("tr", {}, el("td", { colSpan: 4, text: "No forecast periods available." })));
  $("taf-table").tBodies[0].replaceChildren(...rows);
  renderTrend(taf);
}

function renderTrend(taf) {
  state.timeline = buildTafTimeline(taf);
  $("taf-trend").hidden = !state.timeline;
  drawTafCharts(state.timeline);
  renderOutlook(state.timeline);
  if (!state.timeline) return;
  const names = { ifr: ["ifr", "IFR conditions"], cat1: ["minima", "Below CAT I minima"] };
  const items = state.timeline.periods.map(({ level, from, to }) => {
    const swatch = el("i");
    swatch.dataset.level = level;
    return el("li", {}, swatch, el("span", {}, term(...names[level]), `: ${bothRange(from, to)}`));
  });
  if (!items.length) items.push(el("li", { text: "No period below IFR or CAT I minima." }));
  if (state.timeline.end - state.timeline.start < 24 * 3600 * 1000) {
    items.push(el("li", { text: `This forecast ends at ${bothDayTimes(state.timeline.end)}.` }));
  }
  $("taf-minima").replaceChildren(...items);
}

/** Real reports only. Without them the panel says why, and never shows sample or another airport's data. */
async function loadHistory({ airport, source }) {
  const request = ++state.historyRequest;
  if (source !== "live") {
    showHistory(null, "Past reports are only shown with live weather. Sample weather has none.");
    return;
  }
  if (state.history?.icao !== airport.icao) showHistory(null, "Loading past reports.");
  try {
    const history = await api(`/api/weather/${airport.icao}/history`);
    if (request !== state.historyRequest) return;
    if (!history.available) showHistory(null, "The past reports could not be loaded. The weather service is not responding.");
    else showHistory(history, `${historySummary(history)}${history.delayed_since ? ` The weather service is not responding, so these are the reports received up to ${bothTimes(history.delayed_since)}.` : ""}`);
  } catch (error) {
    if (request === state.historyRequest) showHistory(null, `The past reports could not be loaded: ${error.message}.`);
  }
}

function showHistory(history, text) {
  state.history = history;
  $("history-summary").textContent = text;
  const reports = history?.observations ?? [];
  $("history-reports").hidden = !reports.length;
  $("history-table").tBodies[0].replaceChildren(...reports.toReversed().map(({ observed_at, wind, visibility }) => el("tr", {},
    el("td", { text: bothDayTimes(observed_at) }), el("td", { text: windText(wind) }), el("td", { text: visibilityText(visibility) }))));
  drawHistory();
}

function drawHistory() {
  const history = state.history?.observations.length ? buildHistory(state.history) : null;
  $("history-gaps").hidden = !history?.gaps;
  drawHistoryCharts(history);
}

function currentAircraft() {
  return state.aircraft.find((aircraft) => aircraft.id === $("aircraft-select").value);
}

function renderRunways() {
  const { runway_analysis: analysis, metar, airport } = state.briefing;
  const aircraft = currentAircraft();
  const selected = analysis.runways.find((r) => r.runway === state.runway) ?? analysis.runways[0];
  rose.update({ runway: selected, wind: metar?.wind, variation: airport.magnetic_variation, aircraft });
  $("runway-basis").textContent = `${analysis.basis}.`;
  const peak = selected.max_crosswind_kt;
  const load = peak == null ? null : peak / aircraft.crosswind_limit_kt;
  const [fill, label] = $("crosswind-load").children;
  fill.style.width = `${Math.min(100, (load ?? 0) * 100)}%`;
  label.textContent = load == null ? "Not known" : `${Math.round(load * 100)}% of ${aircraft.crosswind_limit_kt} kt`;
  $("crosswind-load").dataset.tone = load > 1 ? "bad" : load > 0.75 ? "warn" : "good";
  const rows = $("runway-table").tBodies[0];
  const focused = rows.contains(document.activeElement) ? document.activeElement.textContent : null;
  rows.replaceChildren(...analysis.runways.map((runway) => {
    const button = el("button", { type: "button", className: "runway-button", text: runway.runway });
    button.setAttribute("aria-label", `Show runway ${runway.runway}`);
    button.setAttribute("aria-pressed", String(runway === selected));
    button.addEventListener("click", () => {
      state.runway = runway.runway;
      renderRunways();
    });
    const first = el("td", {}, button);
    if (runway.best) {
      const tag = el("span", { className: "pill", text: "Best" });
      tag.dataset.tone = "good";
      first.append(tag);
    }
    const head = runway.headwind_kt;
    const over = runway.max_crosswind_kt > aircraft.crosswind_limit_kt;
    const cross = el("td", {}, el("span", {
      text: runway.crosswind_kt == null ? "–"
        : `${runway.crosswind_kt} kt${runway.crosswind_from ? ` ${runway.crosswind_from}` : ""}${over ? " (over limit)" : ""}`,
    }));
    if (runway.max_crosswind_kt != null) {
      cross.append(meter(runway.max_crosswind_kt / aircraft.crosswind_limit_kt, `wind${over ? " over" : ""}`));
    }
    if (over) cross.dataset.tone = "bad";
    return el("tr", {}, first,
      el("td", { text: head == null ? "–" : `${Math.abs(head)} kt ${head < 0 ? "tail" : "head"}` }),
      cross,
      el("td", { text: feet(runway.length_ft) }),
      el("td", { text: runway.ils ? `${runway.ils}${runway.ils_verified ? "" : "*"}` : "None listed" }));
  }));
  if (focused) [...rows.querySelectorAll(".runway-button")].find((button) => button.textContent === focused)?.focus({ preventScroll: true });
}

function meter(share, kind = "") {
  const fill = el("i");
  fill.style.width = `${Math.min(100, share * 100)}%`;
  const bar = el("span", { className: `bar ${kind}` }, fill);
  bar.setAttribute("aria-hidden", "true");
  return bar;
}

function renderAtmosphere({ atmosphere }) {
  if (!atmosphere) {
    $("atmosphere").replaceChildren(el("p", { className: "muted", text: "Needs a current METAR." }));
    $("risks").replaceChildren();
    return;
  }
  const isa = atmosphere.isa_deviation_c;
  $("atmosphere").replaceChildren(
    fact(term("pressurealt", "Pressure altitude"), feet(atmosphere.pressure_altitude_ft)),
    fact(term("densityalt", "Density altitude"), feet(atmosphere.density_altitude_ft), isa == null ? "" : `ISA ${isa >= 0 ? "+" : "−"}${Math.abs(isa)}°C`),
    fact("Estimated cloud base", atmosphere.estimated_cloud_base_ft_agl == null ? "–" : `${feet(atmosphere.estimated_cloud_base_ft_agl)} AGL`, "From temperature spread"),
    fact("Freezing level", atmosphere.icing.freezing_level_ft_agl == null ? "–" : `${feet(atmosphere.icing.freezing_level_ft_agl)} AGL`, "Standard lapse rate"),
  );
  const { fog, icing, carburettor_icing: carb } = atmosphere;
  const risks = [["Radiation fog", fog.level, fog.detail], ["Airframe icing", icing.level, icing.detail]];
  if (carb && currentAircraft().piston) {
    risks.push(["Induction icing", carb.level, `Relative humidity ${carb.relative_humidity_pct}%. Carburettor guide; the 172S is fuel-injected`]);
  }
  $("risks").replaceChildren(...risks.map(([name, level, detail]) => {
    const label = el("strong", { className: "pill", text: level[0] + level.slice(1).toLowerCase() });
    label.dataset.tone = RISK_TONE[level];
    return el("li", {}, el("span", { text: name }), label, el("span", { text: detail }));
  }));
}

function renderBriefing() {
  keepTermFocus(() => {
    renderSummary(state.briefing);
    renderConditions(state.briefing);
    renderForecast(state.briefing);
    renderRunways();
    renderAtmosphere(state.briefing);
  });
}

async function loadBriefing() {
  const icao = $("airport-select").value;
  const sample = $("sample-toggle").checked;
  state.request?.abort();
  const request = new AbortController();
  state.request = request;
  $("main").setAttribute("aria-busy", "true");
  const resume = pauseButton($("refresh"));
  try {
    const briefing = await api(`/api/weather/${icao}${sample ? "?sample=true" : ""}`, { signal: request.signal });
    const sameAirport = state.briefing?.airport.icao === briefing.airport.icao;
    const best = briefing.runway_analysis.best_runway;
    const followedBest = state.runway === state.briefing?.runway_analysis.best_runway;
    if (!sameAirport || followedBest) state.runway = best;
    state.briefing = briefing;
    renderBriefing();
    updateMarkers();
    renderFlight();
    loadHistory(briefing);
  } catch (error) {
    if (error.name === "AbortError") return;
    const shown = state.briefing ? ` Still showing ${state.briefing.airport.icao} from the last update.` : "";
    showNotices([`Could not load ${icao}: ${error.message}.${shown}`]);
    if (!state.briefing) $("airport-name").textContent = "Weather unavailable";
  } finally {
    if (state.request === request) {
      $("main").setAttribute("aria-busy", "false");
      resume();
    }
  }
}

async function loadOverview() {
  try {
    const sample = $("sample-toggle").checked;
    state.stations = (await api(`/api/overview${sample ? "?sample=true" : ""}`)).stations;
    updateMarkers();
    keepTermFocus(renderNetwork);
    renderFlight();
  } catch (error) {
    console.warn("Overview unavailable:", error.message);
  }
}

/** Airports by flight category: the share in good weather, a segmented bar and the counts. */
function renderNetwork() {
  const total = state.airports.length;
  const groups = Object.keys(CATEGORY_TONE).map((category) => ({
    category, airports: state.airports.filter(({ icao }) => state.stations[icao]?.flight_category === category),
  }));
  const known = groups.reduce((sum, { airports }) => sum + airports.length, 0);
  const good = groups[0].airports.length + groups[1].airports.length;
  $("network-share").textContent = known ? `${Math.round((good / total) * 100)}%` : "–";
  const parts = groups.map(({ category, airports }) => [CATEGORY_TONE[category], airports.length]);
  if (known) segments($("network-bar"), [...parts, ["unknown", total - known]], total);
  $("network-counts").replaceChildren(...groups.map(({ category, airports }) => {
    const badge = el("i", { ariaHidden: "true" });
    badge.dataset.tone = CATEGORY_TONE[category];
    const item = el("li", {}, badge, el("strong", { text: airports.length }), el("span", {}, term(category.toLowerCase(), category)));
    item.title = airports.map((airport) => airport.city).join(", ") || "None";
    return item;
  }));
}

function segments(list, parts, total) {
  list.replaceChildren(...parts.filter(([, value]) => value).map(([tone, value]) => {
    const item = el("li", {}, el("i"), el("span", { text: `${Math.round((value / total) * 100)}%` }));
    item.dataset.tone = tone;
    item.style.flexGrow = value;
    return item;
  }));
}

function planeIcon() {
  const svg = shape("svg", { viewBox: "0 0 100 100", "aria-hidden": "true" });
  svg.append(shape("path", { d: PLANE }));
  return svg;
}

/** Departure, destination and alternate with their current weather. Selecting one opens its briefing. */
function renderFlight() {
  const fields = $("planner").elements;
  const stops = [
    ["Departure", findAirport(fields.departure.value)],
    ["Destination", findAirport(fields.destination.value)],
    ["Alternate", findAirport(state.plan?.alternate ?? fields.alternate.value)],
  ];
  const end = (airport) => el("div", { className: "journey-end" },
    el("strong", { text: airport?.city ?? "Not set" }), el("span", { text: airport?.icao ?? "" }));
  $("journey").replaceChildren(end(stops[0][1]),
    el("div", { className: "leg" }, planeIcon(), el("p", {
      text: state.plan ? `${number(state.plan.distance_nm)} NM, ${durationText(state.plan.ete_minutes)}` : "No plan yet",
    })), end(stops[1][1]));
  const focused = [...$("flight-cards").children].indexOf(document.activeElement);
  $("flight-cards").replaceChildren(...stops.map(([role, airport]) => {
    if (!airport) return el("div", { className: "stop" }, el("span", { className: "role", text: role }), el("strong", { text: "Not set" }));
    const station = state.stations[airport.icao];
    const category = el("span", { className: "tag", text: station?.flight_category ?? (station ? "No category" : "No report") });
    category.dataset.tone = CATEGORY_TONE[station?.flight_category] ?? "unknown";
    const vane = shape("svg", { viewBox: "0 0 40 40", class: "vane", "aria-hidden": "true" });
    vane.append(shape("circle", { cx: 20, cy: 20, r: 19 }));
    const wind = station?.wind;
    vane.append(wind?.direction_deg == null || wind.calm ? shape("circle", { cx: 20, cy: 20, r: 3, class: "vane-calm" })
      : shape("path", { d: "M20 31 13.5 11 20 15l6.5-4z", transform: `rotate(${wind.direction_deg} 20 20)` }));
    const card = el("button", { type: "button", className: "stop" },
      el("span", { className: "role", text: role }),
      el("strong", { text: airport.city }, el("small", { text: airport.icao })),
      category,
      el("span", { className: "stop-wind" }, vane,
        el("span", { text: station ? windText(wind) : "No current METAR" }, el("small", { text: station ? `Visibility ${visibilityText(station.visibility)}` : "Conditions unknown" }))));
    card.setAttribute("aria-pressed", airport.icao === $("airport-select").value);
    card.addEventListener("click", () => selectAirport(airport.icao));
    return card;
  }));
  $("flight-cards").children[focused]?.focus({ preventScroll: true });
}

/** One capsule per block of hours for the worst visibility in it. A square-root scale keeps fog values apart. */
function renderOutlook(timeline) {
  const blocks = timeline ? visibilityBlocks(timeline) : [];
  const low = blocks.reduce((worst, block) => (block.meters != null && (!worst || block.meters < worst.meters) ? block : worst), null);
  const metres = (value) => (value >= 10000 ? "10 km" : `${number(value)} m`);
  $("outlook-low").textContent = low ? metres(low.meters) : "–";
  const hours = timeline && Math.round((timeline.end - timeline.start) / 3600000);
  $("outlook-note").textContent = low ? `lowest in the next ${hours} hours` : "No visibility in the current forecast";
  $("outlook-span").textContent = timeline ? `To ${bothTimes(timeline.end)}` : "No TAF";
  $("outlook-bars").replaceChildren(...blocks.map((block) => {
    const text = block.meters == null ? "No data" : block.meters >= 1000 ? `${Math.round(block.meters / 100) / 10} km` : `${block.meters} m`;
    const bar = el("i");
    bar.style.height = `${block.meters == null ? 0 : Math.sqrt(block.meters / 10000) * 100}%`;
    const item = el("li", { className: block === low ? "low" : "" }, el("div", {}, el("b", { text }), bar), el("span", { text: indiaTime(block.from) }));
    item.setAttribute("aria-label", `From ${bothTimes(block.from)}: ${text}`);
    return item;
  }));
}

/** Satellite imagery over a locally drawn coastline, which shows through wherever a tile is missing. */
async function drawBaseMap(map) {
  map.attributionControl.addAttribution("Coastline: Natural Earth");
  map.createPane("base").style.zIndex = 150;
  for (const { url, ...options } of SATELLITE) {
    L.tileLayer(url, { ...options, bounds: map.options.maxBounds, className: "map-satellite" }).addTo(map);
  }
  const style = { pane: "base", interactive: false };
  for (let lat = 0; lat <= 40; lat += 5) L.polyline([[lat, 48], [lat, 112]], { ...style, className: "map-grid" }).addTo(map);
  for (let lon = 50; lon <= 110; lon += 5) L.polyline([[-6, lon], [44, lon]], { ...style, className: "map-grid" }).addTo(map);
  try {
    L.geoJSON(await api("land.json"), { ...style, style: { className: "map-land" } }).addTo(map).bringToBack();
  } catch (error) {
    console.warn("Coastline unavailable:", error.message);
  }
}

function buildMap() {
  if (!window.L) {
    $("map").classList.add("offline");
    $("map").textContent = "The map could not be loaded.";
    return;
  }
  const map = L.map("map", {
    scrollWheelZoom: false, minZoom: 4, maxZoom: 14, zoomSnap: 0.25,
    maxBounds: [[-5, 49], [43, 111]], maxBoundsViscosity: 1,
  });
  map.setView([21, 79], 5);
  drawBaseMap(map);
  for (const airport of state.airports) {
    const left = airport.icao === "VABB" || airport.icao === "VOCI";
    L.marker([airport.latitude, airport.longitude], {
      interactive: false, keyboard: false,
      icon: L.divIcon({ className: "map-code", html: airport.icao, iconSize: [36, 12], iconAnchor: left ? [48, 6] : [-12, 6] }),
    }).addTo(map);
  }
  const markers = Object.fromEntries(state.airports.map((airport) => {
    const marker = L.circleMarker([airport.latitude, airport.longitude], { weight: 2, fillOpacity: 1 })
      .addTo(map).bindTooltip("").on("click", () => selectAirport(airport.icao));
    return [airport.icao, marker];
  }));
  network = { map, markers, route: null, closeUp: false };
  $("map-zoom").hidden = false;
  showAllAirports();
}

const selectedAirport = () => state.airports.find(({ icao }) => icao === $("airport-select").value);

function zoomToAirport() {
  network.closeUp = true;
  network.map.fitBounds(runwayArea(selectedAirport()), { animate: false });
}

function showAllAirports() {
  if (network) network.closeUp = false;
  if ($("map").offsetWidth) network?.map.fitBounds(state.airports.map((a) => [a.latitude, a.longitude]), { padding: [16, 16], animate: false });
}

function hoverCard(airport, station) {
  const card = el("div", { className: "hover-card" }, el("strong", { text: `${airport.icao} ${airport.city}` }));
  if (!station) {
    card.append(el("span", { text: "No current METAR" }));
    return card;
  }
  const category = el("strong", { className: "pill", text: station.flight_category ?? "Category unknown" });
  category.dataset.tone = CATEGORY_TONE[station.flight_category] ?? "unknown";
  card.append(
    category,
    el("span", { text: `Wind: ${windText(station.wind)}` }),
    el("span", { text: `Visibility: ${visibilityText(station.visibility)}` }),
    el("span", { text: `QNH: ${station.qnh_hpa == null ? "–" : `${station.qnh_hpa} hPa`}` }),
  );
  if (station.observed_at) {
    card.append(el("span", { className: "muted", text: `${$("sample-toggle").checked ? "Sample" : "Observed"} ${bothDayTimes(station.observed_at)}` }));
  }
  return card;
}

function updateMarkers() {
  if (!network) return;
  $("map-zoom").textContent = `Zoom to ${selectedAirport().city}`;
  const style = getComputedStyle($("map"));
  const color = (name) => style.getPropertyValue(`--${name}`).trim();
  for (const airport of state.airports) {
    const station = state.stations[airport.icao];
    const selected = airport.icao === $("airport-select").value;
    const marker = network.markers[airport.icao];
    marker.setStyle({ radius: selected ? 9 : 6, color: selected ? "#ffffff" : "#1b1c1f", fillColor: FILL[CATEGORY_TONE[station?.flight_category]] ?? color("grey") });
    marker.setRadius(selected ? 9 : 6);
    marker.setTooltipContent(hoverCard(airport, station));
  }
}

function findAirport(code) {
  const icao = code.trim().toUpperCase();
  return state.airports.find((airport) => airport.icao === icao || airport.aliases.includes(icao));
}

/** Points along the shortest path between two airports, by spherical interpolation. */
function greatCircle(from, to, steps = 64) {
  const vector = ({ latitude, longitude }) => {
    const [lat, lon] = [latitude, longitude].map((value) => (value * Math.PI) / 180);
    return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  };
  const [a, b] = [vector(from), vector(to)];
  const angle = Math.acos(Math.min(1, a.reduce((sum, value, i) => sum + value * b[i], 0)));
  return Array.from({ length: steps + 1 }, (_, step) => {
    const t = step / steps;
    const [x, y, z] = a.map((value, i) =>
      (Math.sin((1 - t) * angle) * value + Math.sin(t * angle) * b[i]) / Math.sin(angle));
    return [Math.atan2(z, Math.hypot(x, y)), Math.atan2(y, x)].map((value) => (value * 180) / Math.PI);
  });
}

function drawRoute({ fit = false } = {}) {
  const fields = $("planner").elements;
  const departure = findAirport(fields.departure.value);
  const destination = findAirport(fields.destination.value);
  const alternate = findAirport(state.plan?.alternate ?? fields.alternate.value);
  const valid = departure && destination && departure !== destination;
  renderFlight();
  $("route-summary").textContent = !valid ? "Enter departure and destination to draw a route."
    : `${departure.icao} to ${destination.icao}${alternate && alternate !== destination ? `, alternate ${alternate.icao} (dashed)` : ""}`;
  if (!network) return;
  network.route?.remove();
  network.route = null;
  if (!valid) return;
  const color = getComputedStyle($("map")).getPropertyValue("--route").trim();
  const path = greatCircle(departure, destination);
  const layers = [L.polyline(path, { color, weight: 3, interactive: false })];
  if (alternate && alternate !== destination) {
    layers.push(L.polyline(greatCircle(destination, alternate), { color, weight: 2, dashArray: "6 6", interactive: false }));
  }
  const middle = path[path.length >> 1];
  const [before, after] = [path[(path.length >> 1) - 1], path[(path.length >> 1) + 1]].map((at) => network.map.project(at, 6));
  const plane = planeIcon();
  plane.style.transform = `rotate(${(Math.atan2(after.x - before.x, before.y - after.y) * 180) / Math.PI}deg)`;
  layers.push(L.marker(middle, { interactive: false, keyboard: false, icon: L.divIcon({ className: "map-plane", html: plane, iconSize: [30, 30] }) }));
  network.route = L.featureGroup(layers).addTo(network.map);
  for (const marker of Object.values(network.markers)) marker.bringToFront();
  if (fit && $("map").offsetWidth) network.map.fitBounds(network.route.getBounds(), { padding: [40, 40], animate: false });
}

function selectAirport(icao) {
  $("airport-select").value = icao;
  renderFlight();
  updateMarkers();
  loadBriefing();
}

function parseAltitude(text) {
  const match = /^(FL)?\s*(\d+)\s*(?:ft)?$/i.exec(text.replaceAll(",", "").trim());
  if (!match) throw new Error("Enter cruise altitude as a flight level (FL350) or feet (35000)");
  const value = Number(match[2]);
  return match[1] || value < 1000 ? value * 100 : value;
}

function renderPlan(plan, fit) {
  const { block, ...fuel } = plan.fuel_kg;
  $("plan-verdict").textContent = plan.feasible ? "Within the aircraft's planning limits" : plan.problems.join(". ");
  $("plan-verdict").dataset.tone = plan.feasible ? "good" : "bad";
  $("plan-facts").replaceChildren(
    fact("Route", `${plan.departure} to ${plan.destination}`, `Initial track ${degrees(plan.initial_track_true)} true`),
    fact(term("nm", "Distance"), `${number(plan.distance_nm)} NM`, "Great circle"),
    fact("Time enroute", durationText(plan.ete_minutes)),
    fact(term("alternate", "Alternate"), plan.alternate, `${number(plan.alternate_distance_nm)} NM${ALTERNATE_BASIS[plan.alternate_basis]}${plan.alternate_weather_source === "sample" ? " (sample weather)" : ""}`),
    fact("Take-off weight", `${number(plan.weights_kg.takeoff)} kg`, `Maximum ${number(plan.weights_kg.max_takeoff)} kg`),
    fact("Landing weight", `${number(plan.weights_kg.landing)} kg`, `Maximum ${number(plan.weights_kg.max_landing)} kg`),
  );
  const details = { contingency: " (5%)", final_reserve: ` (${plan.reserve_minutes} min)` };
  const terms = { contingency: "contingency", final_reserve: "reserve" };
  const keys = Object.keys(FUEL_LABELS);
  segments($("fuel-bar"), keys.map((key) => [FUEL_TONE[key], fuel[key]]), block);
  $("fuel").replaceChildren(...keys.map((key) => {
    const label = FUEL_LABELS[key] + (details[key] ?? "");
    const item = fact(terms[key] ? term(terms[key], label) : label, `${number(fuel[key])} kg`);
    item.dataset.tone = FUEL_TONE[key];
    return item;
  }));
  $("fuel-total").textContent = `${number(block)} kg`;
  $("fuel-litres").textContent = `${number(plan.block_fuel_litres)} litres`;
  $("plan-notes").replaceChildren(...plan.notes.map((text) => el("li", { text: `${text}.` })));
  $("plan-result").hidden = false;
  renderDepartureTimes();
  checkFlight();
  drawRoute({ fit });
}

async function submitPlan(event) {
  event.preventDefault();
  await calculatePlan();
}

function findAlternates() {
  $("alternates-form").requestSubmit();
}

/** With `background`, a failure keeps the current plan and the map does not move. A close-up chosen meanwhile is kept. */
async function calculatePlan({ background = false } = {}) {
  const form = $("planner");
  const request = ++state.planRequest;
  const payload = Number(form.elements.payload.value);
  if (!background) $("planner-error").hidden = true;
  if (!background && network) network.closeUp = false;
  const resume = pauseButton(form.querySelector("button[type=submit]"));
  try {
    const values = Object.fromEntries(new FormData(form));
    if (!values.departure.trim() || !values.destination.trim()) throw new Error("Enter departure and destination ICAO codes");
    const codes = [values.departure, values.destination, values.alternate].map((code) => code.trim());
    if (codes.some((code) => code && !/^[a-z]{4}$/i.test(code))) throw new Error("ICAO codes must be four letters, such as VIDP");
    if (values.payload === "") throw new Error("Enter a payload in kilograms");
    const plan = await api("/api/flight-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        aircraft: $("aircraft-select").value,
        departure: values.departure,
        destination: values.destination,
        alternate: values.alternate.trim() || null,
        altitude_ft: parseAltitude(values.altitude),
        payload_kg: payload,
        sample: $("sample-toggle").checked,
        departure_at: chosenDeparture(),
      }),
    });
    if (request !== state.planRequest) return;
    const moved = plan.alternate !== state.plan?.alternate;
    Object.assign(state, { plan, payload });
    keepTermFocus(() => renderPlan(plan, (!background || moved) && !network?.closeUp));
  } catch (error) {
    if (request !== state.planRequest) return;
    if (background) {
      checkFlight();
      return;
    }
    clearPlan();
    $("planner-error").textContent = error.message;
    $("planner-error").hidden = false;
  } finally {
    resume();
  }
}

/** The alternate finder's verdict on the planned alternate, or null if it is too far away to be listed. */
async function loadAlternate(plan, aircraft) {
  try {
    const { alternates, source, delayed_since } = await fetchAlternates({
      destination: plan.destination, departure: plan.departure, aircraft: aircraft.id,
      crosswind_limit_kt: aircraft.crosswind_limit_kt, altitude_ft: Math.round(plan.planned_altitude_ft), departure_at: plan.departure_at,
    });
    const found = alternates.find(({ icao }) => icao === plan.alternate);
    return found ? { ...found, source, delayed_since } : null;
  } catch (error) {
    console.warn("Alternate check unavailable:", error.message);
    return null;
  }
}

/** The plan with full weather for its three airports, as both the brief and the go/no-go check need it. */
async function loadFlight(plan) {
  const query = $("sample-toggle").checked ? "?sample=true" : "";
  const [departure, destination, alternate] = await Promise.all(
    [plan.departure, plan.destination, plan.alternate].map((icao) => api(`/api/weather/${icao}${query}`)),
  );
  const aircraft = state.aircraft.find((item) => item.id === plan.aircraft);
  return { plan, aircraft, stations: { departure, destination, alternate }, now: new Date() };
}

function showVerdict(tone, label, text, checks = []) {
  $("verdict").dataset.tone = tone;
  $("verdict-label").textContent = label;
  $("verdict-text").textContent = text;
  $("verdict-checks").replaceChildren(...checks);
}

const HOUR = 3600 * 1000;

/** Sample reports have fixed times, so with them "now" is when they were made. */
const weatherNow = () => ($("sample-toggle").checked && state.plan ? Date.parse(state.plan.weather_time) : Date.now());

/** The chosen departure as an ISO time, or null for now. */
const chosenDeparture = () => {
  const { value } = $("departure-time");
  return value ? new Date(Number(value)).toISOString() : null;
};

/** Offer now and the next 23 full hours. Returns true if the chosen time has passed and was reset to now. */
function renderDepartureTimes() {
  const select = $("departure-time");
  const chosen = select.value;
  const now = weatherNow();
  const first = (Math.floor(now / HOUR) + 1) * HOUR;
  const times = Array.from({ length: 23 }, (_, index) => first + index * HOUR);
  select.replaceChildren(el("option", { value: "", text: "Now" }),
    ...times.map((time) => el("option", { value: String(time), text: leaveText(time, now) })));
  const kept = times.some((time) => String(time) === chosen);
  select.value = kept ? chosen : "";
  return Boolean(chosen) && !kept;
}

function setDeparture(value) {
  $("departure-time").value = value;
  calculatePlan();
  findAlternates();
}

function checkIcon(level) {
  const icon = shape("svg", { viewBox: "0 0 20 20", class: "icon", "aria-hidden": "true" });
  icon.append(shape("path", { d: CHECK_ICONS[level] }));
  return icon;
}

function renderDepartures(context, result) {
  const now = weatherNow();
  const options = [...$("departure-time").options];
  const outlook = departureOutlook({ ...context, delays: options.map(({ value }) => (value ? Number(value) - now : 0)) });
  const hours = options.map(({ value, text }, index) => ({
    value, text, ...outlook[index], label: value ? `${indiaTime(Number(value))} IST` : "now",
  }));
  $("leave-advice").textContent = departureAdvice(hours);
  const strip = $("leave-hours");
  const hadFocus = strip.contains(document.activeElement);
  // Hours after the last forecast only matter if one of them is chosen.
  const chosen = hours.findIndex(({ value }) => value === $("departure-time").value);
  const shownHours = hours.slice(0, Math.max(chosen, hours.findLastIndex(({ level }) => level !== "unknown"), 0) + 1);
  $("leave-end").hidden = shownHours.length === hours.length;
  $("leave-longer").hidden = !shownHours.some(({ longer }) => longer);
  strip.replaceChildren(...shownHours.map(({ value, text, level, longer }) => {
    const selected = value === $("departure-time").value;
    // The chosen hour shows the full result, which also counts the alternate.
    const shown = selected ? result.level : level;
    const button = el("button", { type: "button", title: `${text}: ${VERDICTS[shown][0]}` },
      checkIcon(shown), el("span", { text: value ? `${indiaTime(Number(value))}${longer ? "*" : ""}` : "Now" }));
    button.dataset.tone = VERDICTS[shown][1];
    button.setAttribute("aria-pressed", String(selected));
    button.setAttribute("aria-label", `Leave ${text}: ${VERDICTS[shown][0]}${longer ? ", from an earlier forecast" : ""}`);
    button.addEventListener("click", () => setDeparture(value));
    return button;
  }));
  if (hadFocus) strip.querySelector("[aria-pressed=true]")?.focus();
  $("departures").hidden = false;
}

async function checkFlight() {
  const request = ++state.checkRequest;
  const { plan } = state;
  $("flight-now").hidden = !plan?.departure_at;
  if (!plan) {
    $("departures").hidden = true;
    showVerdict("unknown", "No flight yet", "Enter a valid flight to see whether it can go.");
    return;
  }
  if (!$("verdict-checks").children.length) showVerdict("unknown", "Checking", "Looking at the weather and limits.");
  try {
    const preset = state.aircraft.find((item) => item.id === plan.aircraft);
    const [context, alternate] = await Promise.all([loadFlight(plan), loadAlternate(plan, preset)]);
    if (request !== state.checkRequest) return;
    const now = weatherNow();
    const delay = plan.departure_at ? Math.max(0, Date.parse(plan.departure_at) - now) : 0;
    const result = flightCheck({ ...context, alternate, delay });
    renderDepartures(context, result);
    const { stations, aircraft } = context;
    const names = {
      aircraft: aircraft.name, departure: `Leaving ${stations.departure.airport.city}`,
      destination: `Arriving ${stations.destination.airport.city}, about ${bothTimes(result.eta)}`,
      alternate: `Alternate ${stations.alternate.airport.city}${plan.alternate_auto_selected ? ", chosen for you" : ""}`,
    };
    const [label, tone, text] = VERDICTS[result.level];
    const basis = `${result.sample ? "Uses sample weather, not current conditions. " : ""}${result.delayed ? "The weather service is not responding, so this uses the last real reports. " : ""}Training only. ${delay ? `Leaving ${leaveText(Date.parse(plan.departure_at), now).replace(/^To/, "to")}` : "Assumes leaving now"}.`;
    showVerdict(tone, label, `${text} ${basis}`, result.checks.map((check) => {
      const badge = el("i", {}, checkIcon(check.level));
      badge.dataset.tone = VERDICTS[check.level][1];
      return el("li", {}, badge, el("div", {},
        el("strong", { text: names[check.role] }), el("span", { className: "visually-hidden", text: ` (${VERDICTS[check.level][0]}): ` }),
        el("p", { text: `${check.reasons.join(" ")}${check.longer ? ` From the longer forecast issued ${bothDayTimes(check.longer)}.` : ""}` })));
    }));
  } catch (error) {
    if (request !== state.checkRequest) return;
    $("departures").hidden = true;
    showVerdict("unknown", "Can’t tell", `The weather could not be loaded: ${error.message}.`);
  }
}

/** Copy a link to this flight, or show it if the browser does not allow copying. */
async function shareFlight() {
  if (!state.plan) await calculatePlan();
  const { plan, payload } = state;
  if (!plan) {
    openView("route");
    $("planner-error").scrollIntoView({ block: "center" });
    return;
  }
  const link = flightLink(plan, payload, state.aircraft.find(({ id }) => id === plan.aircraft), location.href);
  try {
    await navigator.clipboard.writeText(link);
    showShareNote("Link copied. It opens this route and aircraft, leaving now, with the weather at that time.");
  } catch {
    showShareNote("Copy this link to share the flight: ", el("a", { href: link, text: link }));
  }
}

function showShareNote(...content) {
  $("share-note").replaceChildren(...content);
}

/** Fill the planner from a shared link. A link with any mistake is left out completely. */
function openSharedFlight() {
  const flight = readFlightLink(location.search, state.airports, state.aircraft);
  if (!flight) return;
  if (flight.error) {
    forgetSharedFlight();
    showShareNote("The shared link is incomplete or has a mistake in it, so this is the usual example flight.");
    return;
  }
  const fields = $("planner").elements;
  $("aircraft-select").value = flight.aircraft;
  applyAircraftDefaults();
  fields.departure.value = flight.departure;
  fields.destination.value = flight.destination;
  fields.alternate.value = flight.alternate ?? "";
  if (flight.altitude_ft != null) fields.altitude.value = `${flight.altitude_ft} ft`;
  if (flight.payload_kg != null) fields.payload.value = flight.payload_kg;
  $("alternates-form").elements.destination.value = flight.destination;
  $("airport-select").value = flight.departure;
  clearPlan();
  showShareNote("This flight was opened from a shared link. For training only.");
}

/** Once the flight changes, the address must not bring back the old one on a reload. */
function forgetSharedFlight() {
  showShareNote();
  if (location.search) history.replaceState(null, "", `${location.pathname}${location.hash}`);
}

async function exportBrief() {
  const button = $("export-brief");
  const resume = pauseButton(button);
  button.textContent = "Preparing brief";
  try {
    if (!state.plan) await calculatePlan();
    const plan = state.plan;
    if (!plan) {
      openView("route");
      $("planner-error").scrollIntoView({ block: "center" });
      return;
    }
    $("planner-error").hidden = true;
    const context = await loadFlight(plan);
    if (state.plan !== plan) throw new Error("The plan changed while the brief was being prepared. Export it again");
    renderBrief($("brief"), { ...context, alerts: dispatchAlerts(context) });
    printBrief(plan, context.now);
  } catch (error) {
    openView("route");
    $("planner-error").textContent = `Could not prepare the brief: ${error.message}.`;
    $("planner-error").hidden = false;
    $("planner-error").scrollIntoView({ block: "center" });
  } finally {
    resume();
    button.textContent = "Export Dispatch Brief";
  }
}

/** Browsers use the page title as the suggested PDF file name. */
function printBrief(plan, now) {
  const title = document.title;
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  document.title = `AeroBrief ${plan.departure}-${plan.destination} ${stamp}Z`;
  document.body.classList.add("printing-brief");
  addEventListener("afterprint", () => {
    document.title = title;
    document.body.classList.remove("printing-brief");
  }, { once: true });
  window.print();
}

function clearPlan() {
  state.planRequest += 1;
  state.plan = null;
  $("plan-result").hidden = true;
  drawRoute();
  $("verdict-checks").replaceChildren();
  checkFlight();
}

function clearAlternates() {
  state.alternatesRequest += 1;
  $("alternates-result").hidden = true;
  $("alternates-error").hidden = true;
}

function alternateRow(item) {
  const { conditions } = item;
  const label = { suitable: "Suitable", unsuitable: "Not suitable", unknown: "Unknown" }[item.status];
  const verdict = el("strong", { className: "pill", text: item.status === "suitable" ? `${label}, ${item.score}/100` : label });
  verdict.dataset.tone = { suitable: "good", unsuitable: "bad", unknown: "unknown" }[item.status];
  const result = el("td", {}, verdict);
  if (item.status === "suitable") result.append(el("small", { text: `Weather margin ${item.weather_margin_pct}%` }));
  for (const text of [...item.reasons, ...item.cautions]) result.append(el("small", { text }));
  if (item.status === "suitable") {
    const use = el("button", { type: "button", className: "button small", text: "Use" });
    use.setAttribute("aria-label", `Use ${item.icao} as the alternate`);
    use.addEventListener("click", () => {
      const fields = $("planner").elements;
      fields.destination.value = $("alternates-form").elements.destination.value.trim().toUpperCase();
      fields.alternate.value = item.icao;
      forgetSharedFlight();
      openView("route");
      $("planner").requestSubmit();
    });
    result.append(use);
  }
  const weather = el("td", {});
  if (conditions) {
    const category = el("strong", { className: "pill", text: item.flight_category ?? "–" });
    category.dataset.tone = CATEGORY_TONE[item.flight_category] ?? "unknown";
    weather.append(category,
      el("small", { text: visibilityText(conditions.visibility) }),
      el("small", { text: conditions.ceiling_ft_agl == null ? "No ceiling" : `Ceiling ${feet(conditions.ceiling_ft_agl)}` }));
  } else weather.textContent = "–";
  const arrival = el("td", { text: item.arrival_at ? bothTimes(item.arrival_at) : "–" });
  if (item.basis) arrival.append(el("small", { text: item.longer_forecast_at ? `Longer forecast, issued ${bothDayTimes(item.longer_forecast_at)}` : item.basis === "forecast" ? "Forecast" : "Current report" }));
  const runway = el("td", { text: item.runway ?? "–" });
  if (item.runway) {
    runway.append(el("small", { text: `Crosswind ${item.crosswind_kt} kt` }),
      el("small", { text: item.ils ? `${item.ils}${item.ils_verified ? "" : "*"}` : "No ILS listed" }));
  }
  return el("tr", {}, el("td", {}, el("strong", { text: item.icao }), el("small", { text: item.city })),
    el("td", { text: `${item.distance_nm} NM` }), arrival, weather, runway, result);
}

const fetchAlternates = (request) => api("/api/route/alternates", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ ...request, sample: $("sample-toggle").checked }),
});

async function submitAlternates(event) {
  event.preventDefault();
  const form = $("alternates-form");
  clearAlternates();
  const request = state.alternatesRequest;
  const resume = pauseButton(form.querySelector("button"));
  try {
    const { destination, limit } = Object.fromEntries(new FormData(form));
    if (!/^[a-z]{4}$/i.test(destination.trim())) throw new Error("Enter a four-letter destination ICAO code, such as VIDP");
    if (!(Number(limit) > 0 && Number(limit) <= 60)) throw new Error("Enter a crosswind limit between 1 and 60 kt");
    const departure = findAirport($("planner").elements.departure.value);
    let altitude = null;
    try { altitude = parseAltitude($("planner").elements.altitude.value); } catch { /* use the aircraft's usual altitude */ }
    const body = await fetchAlternates({
      destination, crosswind_limit_kt: Number(limit), aircraft: $("aircraft-select").value,
      departure: departure?.icao ?? null, altitude_ft: altitude >= 1000 && altitude <= 45000 ? altitude : null,
      departure_at: chosenDeparture(),
    });
    if (request !== state.alternatesRequest) return;
    const count = body.alternates.filter((item) => item.status === "suitable").length;
    $("alternates-summary").textContent = body.alternates.length
      ? `${count} of ${body.alternates.length} airports within ${body.max_distance_nm} NM of ${body.destination} are suitable for an arrival at ${body.destination} about ${bothTimes(body.destination_arrival_at)}, using ${body.source !== "live" ? "sample" : body.delayed_since ? "the last real" : "live"} weather${departure && departure.icao !== body.destination ? ` and leaving out departure ${departure.icao}` : ""}.`
      : `No airport in the dataset is within ${body.max_distance_nm} NM of ${body.destination}.`;
    $("alternates-table").tBodies[0].replaceChildren(...body.alternates.map(alternateRow));
    $("alternates-table").hidden = !body.alternates.length;
    const { with_ils: ils, without_ils: other } = body.minima;
    $("alternates-note").textContent = `Planning minima: ${number(ils.visibility_m)} m and ${ils.ceiling_ft} ft with ILS, ${number(other.visibility_m)} m and ${number(other.ceiling_ft)} ft without. Score is half distance, half weather margin. Each airport is judged on the worst weather forecast within an hour of reaching it, leaving ${chosenDeparture() ? "at the time chosen in the flight plan" : "now"}. * ILS unconfirmed.`;
    $("alternates-result").hidden = false;
  } catch (error) {
    if (request !== state.alternatesRequest) return;
    $("alternates-error").textContent = error.message;
    $("alternates-error").hidden = false;
  } finally {
    resume();
  }
}

function applyAircraftDefaults() {
  const aircraft = currentAircraft();
  const { altitude, payload } = $("planner").elements;
  altitude.value = aircraft.piston ? `${aircraft.default_altitude_ft} ft` : `FL${aircraft.default_altitude_ft / 100}`;
  payload.value = aircraft.default_payload_kg;
  $("alternates-form").elements.limit.value = aircraft.crosswind_limit_kt;
  clearAlternates();
  clearPlan();
}

function showTheme() {
  const dark = document.documentElement.dataset.theme === "dark";
  const label = `Switch to ${dark ? "light" : "dark"} theme`;
  $("theme-toggle").setAttribute("aria-label", label);
  $("theme-toggle").title = label;
}

function toggleTheme() {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("aerobrief-theme", theme); } catch { /* storage may be blocked */ }
  showTheme();
  updateMarkers();
  if (state.briefing) drawTafCharts(state.timeline);
  drawHistory();
  drawRoute();
}

function showClock() {
  $("clock").textContent = bothTimes(Date.now());
}

/** Each section is a page of its own, chosen by the address hash so that links and the back button work. */
function showView(name) {
  const views = [...document.querySelectorAll(".view")];
  const current = views.find((view) => view.id === name) ?? views[0];
  for (const view of views) view.hidden = view !== current;
  const nav = document.querySelector(".topbar nav");
  for (const link of nav.querySelectorAll("a")) {
    if (link.hash !== `#${current.id}`) {
      link.removeAttribute("aria-current");
      continue;
    }
    link.setAttribute("aria-current", "page");
    document.title = `${link.textContent} | AeroBrief`;
    nav.scrollLeft = link.offsetLeft - 60;
  }
  // Neither the map nor the charts can measure themselves while hidden.
  if (current.id === "route" && network) {
    network.closeUp = false;
    network.map.invalidateSize({ animate: false });
    if (network.route) drawRoute({ fit: true });
    else showAllAirports();
  }
  if (current.id === "forecast") {
    drawTafCharts(state.timeline);
    drawHistory();
  }
}

function openView(name) {
  if (location.hash !== `#${name}`) history.pushState(null, "", `#${name}`);
  showView(name);
  scrollTo({ top: 0, behavior: "instant" });
  $("main").focus({ preventScroll: true });
}

function initViews() {
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href^='#']");
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || !document.querySelector(`.view${link.hash}`)) return;
    event.preventDefault();
    openView(link.hash.slice(1));
  });
  addEventListener("popstate", () => { if (location.hash !== "#main") showView(location.hash.slice(1)); });
  showView(location.hash.slice(1));
}

function refresh({ recalculate = false } = {}) {
  const expired = renderDepartureTimes();
  if (expired) findAlternates();
  loadBriefing();
  loadOverview();
  // New weather can change which alternate is best.
  if (state.plan && (recalculate || expired || state.plan.alternate_auto_selected)) calculatePlan({ background: true });
  else if (state.plan) checkFlight();
}

async function start() {
  showTheme();
  showClock();
  setInterval(showClock, 5000);
  initViews();
  initGlossary();
  $("theme-toggle").addEventListener("click", toggleTheme);
  try {
    const [dataset, aircraft] = await Promise.all([api("/api/airports"), api("/api/aircraft")]);
    Object.assign(state, { airports: dataset.airports, aircraft });
  } catch (error) {
    $("airport-name").textContent = "AeroBrief could not start";
    showNotices([`${error.message}. Check that the server is running, then reload.`]);
    return;
  }
  $("airport-select").replaceChildren(...state.airports.map((a) => el("option", { value: a.icao, text: `${a.icao} ${a.city}` })));
  $("icao-list").replaceChildren(...state.airports.map((a) => el("option", { value: a.icao, text: a.city })));
  $("aircraft-select").replaceChildren(...state.aircraft.map((a) => el("option", { value: a.id, text: a.name })));
  $("aircraft-select").value = "A320";
  $("planner").elements.departure.value = "VIDP";
  $("planner").elements.destination.value = "VABB";
  $("alternates-form").elements.destination.value = "VABB";
  renderNetwork();
  buildMap();
  applyAircraftDefaults();
  openSharedFlight();
  initE6B($("e6b"));
  api("/api/scenarios").then((scenarios) => initPractice($("practice-body"), scenarios, state.aircraft)).catch((error) => {
    $("practice-body").replaceChildren(el("p", { className: "panel error", text: `The scenarios could not be loaded: ${error.message}. Reload the page to try again.` }));
  });

  $("airport-select").addEventListener("change", (event) => selectAirport(event.target.value));
  $("sample-toggle").addEventListener("change", () => {
    $("departure-time").value = "";
    refresh({ recalculate: true });
    findAlternates();
  });
  $("map-zoom").addEventListener("click", zoomToAirport);
  $("map-reset").addEventListener("click", showAllAirports);
  $("alternates-form").addEventListener("submit", submitAlternates);
  $("alternates-form").addEventListener("input", clearAlternates);
  $("planner").addEventListener("input", (event) => {
    if (event.target.id === "departure-time") {
      setDeparture(event.target.value);
      return;
    }
    forgetSharedFlight();
    if (event.target.name === "destination") $("alternates-form").elements.destination.value = event.target.value;
    if (["departure", "destination"].includes(event.target.name)) clearAlternates();
    clearPlan();
  });
  $("refresh").addEventListener("click", () => refresh());
  $("planner").addEventListener("submit", submitPlan);
  $("export-brief").addEventListener("click", exportBrief);
  $("export-brief").disabled = false;
  $("share-flight").addEventListener("click", shareFlight);
  $("share-flight").disabled = false;
  $("aircraft-select").addEventListener("change", () => {
    applyAircraftDefaults();
    calculatePlan();
    findAlternates();
    if (!state.briefing) return;
    renderRunways();
    renderAtmosphere(state.briefing);
  });
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  refresh();
  calculatePlan();
  findAlternates();
}

start();
