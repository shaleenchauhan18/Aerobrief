import { dispatchAlerts, renderBrief } from "./brief.js";
import { buildTafTimeline, drawTafCharts, FUEL_LABELS } from "./charts.js";
import { initE6B } from "./e6b.js";
import {
  dayTime, durationText, el, fact, feet, number, periodText, rvrText, skyText, visibilityText, windText,
} from "./format.js";
import { arcPath, degrees, shape, WindRose } from "./windrose.js";

const REFRESH_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const CATEGORY_TONE = { VFR: "good", MVFR: "info", IFR: "bad", LIFR: "severe" };
const ILS_TONE = { "CAT I": "good", "LVP Alert": "warn", "CAT II": "bad", "CAT III": "severe" };
const RISK_TONE = { LOW: "good", MODERATE: "warn", HIGH: "bad", SEVERE: "severe", ACTIVE: "severe", UNKNOWN: "unknown" };

const $ = (id) => document.getElementById(id);
const state = {
  airports: [], aircraft: [], briefing: null, runway: null, plan: null, timeline: null, stations: {}, request: null, alternatesRequest: 0,
};
const rose = new WindRose($("windrose"));
let network = null;

function setValue(id, text, tone) {
  $(id).textContent = text;
  if (tone) $(id).dataset.tone = tone;
  else delete $(id).dataset.tone;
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

function renderSummary({ airport, metar, source, notices, runway_analysis: analysis }) {
  $("airport-name").replaceChildren(airport.city, " ", el("span", { text: airport.icao }));
  $("headline").textContent = headline(metar, analysis);
  const variation = airport.magnetic_variation;
  $("airport-meta").textContent = [
    airport.name, `elevation ${feet(airport.elevation_ft)}`,
    `variation ${Math.abs(variation)}°${variation < 0 ? "W" : "E"}`,
  ].join(", ");
  setValue("flight-category", metar?.flight_category ?? "–", CATEGORY_TONE[metar?.flight_category]);
  setValue("ils-status", metar?.ils_status ?? "–", ILS_TONE[metar?.ils_status]);
  setValue("best-runway", analysis.best_runway ?? "–");
  setValue("source", source === "live" ? "Live weather" : "Sample weather", source === "live" ? "good" : "warn");
  renderTileNotes(metar, analysis);
  const messages = [...notices];
  if (source === "live" && metar?.observed_at) {
    const age = Math.round((Date.now() - new Date(metar.observed_at)) / 60000);
    if (age > 90) messages.push(`This METAR is ${age} minutes old.`);
  }
  const best = analysis.runways.find((runway) => runway.best);
  if (best?.below_ils_capability && metar.ils_status !== "CAT I") {
    messages.push(`Conditions call for ${metar.ils_status}, beyond runway ${best.runway}'s listed ILS capability (${best.ils ?? "none"}).`);
  }
  $("notices").replaceChildren(...messages.map((text) => el("li", { text })));
  $("notices").hidden = !messages.length;
}

function renderTileNotes(metar, analysis) {
  const visibility = metar?.visibility;
  setValue("visibility", visibilityText(visibility));
  $("visibility-note").textContent = visibility
    ? `${visibility.statute_miles} statute miles${visibility.minimum_meters ? `; ${visibility.minimum_meters} m to the ${visibility.minimum_direction}` : ""}` : "Not reported";
  setValue("qnh", metar?.qnh_hpa == null ? "–" : `${metar.qnh_hpa} hPa`);
  $("qnh-note").textContent = metar?.qnh_inhg == null ? "Not reported" : `${metar.qnh_inhg.toFixed(2)} inHg`;
  $("category-note").textContent = !metar ? "No current METAR"
    : metar.ceiling_ft_agl == null ? "No ceiling reported" : `Ceiling ${feet(metar.ceiling_ft_agl)}`;
  const best = analysis.runways.find((runway) => runway.best);
  $("ils-note").textContent = !best ? "" : best.ils ? `Runway ${best.runway} has ${best.ils}${best.ils_verified ? "" : "*"}` : `No ILS listed on ${best.runway}`;
  $("runway-note").textContent = !best ? "No wind to compare"
    : best.headwind_kt == null ? "No steady wind direction" : `${Math.abs(best.headwind_kt)} kt ${best.headwind_kt < 0 ? "tailwind" : "headwind"}`;
}

function renderConditions({ metar, raw }) {
  $("raw-metar").textContent = raw.metar ?? "No current METAR";
  if (!metar) {
    $("conditions").replaceChildren(el("p", { className: "muted", text: "No decoded conditions available." }));
    return;
  }
  const { wind } = metar;
  const temperature = (value) => (value == null ? "–" : `${value}°C`);
  $("conditions").replaceChildren(
    fact("Observed", metar.observed_at ? `${dayTime(metar.observed_at)} UTC` : "–"),
    fact("Wind (true)", windText(wind), wind?.sector_from_deg != null
      ? `Varying ${degrees(wind.sector_from_deg)} to ${degrees(wind.sector_to_deg)}` : ""),
    fact("Weather", metar.weather.map((w) => w.description).join(", ") || "None reported"),
    fact("Cloud", skyText(metar)),
    fact("Temperature / dew point", `${temperature(metar.temperature_c)} / ${temperature(metar.dewpoint_c)}`),
    fact("RVR", metar.rvr.map(rvrText).join("; ") || "Not reported"),
  );
  if (metar.trend) $("conditions").append(fact("Trend", metar.trend === "NOSIG" ? "No significant change" : metar.trend));
}

function renderForecast({ taf, raw }) {
  $("raw-taf").textContent = raw.taf ? raw.taf.replace(/ (?=(BECMG|FM\d{6}|PROB\d\d|(?<!PROB\d\d )TEMPO)\b)/g, "\n  ") : "No current TAF";
  const rows = (taf?.periods ?? []).map((period) => {
    const { name, times, weather } = periodText(period);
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
  if (!state.timeline) return;
  const names = { ifr: "IFR conditions", cat1: "Below CAT I minima" };
  const items = state.timeline.periods.map(({ level, from, to }) => {
    const swatch = el("i");
    swatch.dataset.level = level;
    return el("li", {}, swatch, `${names[level]}: ${dayTime(from)} to ${dayTime(to)} UTC`);
  });
  if (!items.length) items.push(el("li", { text: "No period below IFR or CAT I minima." }));
  if (state.timeline.end - state.timeline.start < 24 * 3600 * 1000) {
    items.push(el("li", { text: `This forecast ends at ${dayTime(state.timeline.end)} UTC.` }));
  }
  $("taf-minima").replaceChildren(...items);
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
  $("runway-table").tBodies[0].replaceChildren(...analysis.runways.map((runway) => {
    const button = el("button", { type: "button", className: "runway-button", text: runway.runway });
    button.setAttribute("aria-label", `Show runway ${runway.runway}`);
    button.addEventListener("click", () => {
      state.runway = runway.runway;
      renderRunways();
      [...document.querySelectorAll(".runway-button")].find((b) => b.textContent === runway.runway)?.focus();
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
    const row = el("tr", {}, first,
      el("td", { text: head == null ? "–" : `${Math.abs(head)} kt ${head < 0 ? "tail" : "head"}` }),
      cross,
      el("td", { text: feet(runway.length_ft) }),
      el("td", { text: runway.ils ? `${runway.ils}${runway.ils_verified ? "" : "*"}` : "None listed" }));
    row.setAttribute("aria-selected", runway === selected);
    return row;
  }));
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
    fact("Pressure altitude", feet(atmosphere.pressure_altitude_ft)),
    fact("Density altitude", feet(atmosphere.density_altitude_ft), isa == null ? "" : `ISA ${isa >= 0 ? "+" : "−"}${Math.abs(isa)}°C`),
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
  renderSummary(state.briefing);
  renderConditions(state.briefing);
  renderForecast(state.briefing);
  renderRunways();
  renderAtmosphere(state.briefing);
}

async function loadBriefing() {
  const icao = $("airport-select").value;
  const sample = $("sample-toggle").checked;
  state.request?.abort();
  const request = new AbortController();
  state.request = request;
  $("main").setAttribute("aria-busy", "true");
  $("refresh").disabled = true;
  try {
    const briefing = await api(`/api/weather/${icao}${sample ? "?sample=true" : ""}`, { signal: request.signal });
    const sameAirport = state.briefing?.airport.icao === briefing.airport.icao;
    const best = briefing.runway_analysis.best_runway;
    const followedBest = state.runway === state.briefing?.runway_analysis.best_runway;
    if (!sameAirport || followedBest) state.runway = best;
    state.briefing = briefing;
    renderBriefing();
    updateMarkers();
  } catch (error) {
    if (error.name === "AbortError") return;
    const shown = state.briefing ? ` Still showing ${state.briefing.airport.icao} from the last update.` : "";
    $("notices").replaceChildren(el("li", { text: `Could not load ${icao}: ${error.message}.${shown}` }));
    $("notices").hidden = false;
    if (!state.briefing) $("airport-name").textContent = "Weather unavailable";
  } finally {
    if (state.request === request) {
      $("main").setAttribute("aria-busy", "false");
      $("refresh").disabled = false;
    }
  }
}

async function loadOverview() {
  try {
    const sample = $("sample-toggle").checked;
    state.stations = (await api(`/api/overview${sample ? "?sample=true" : ""}`)).stations;
    updateMarkers();
    renderNetwork();
  } catch (error) {
    console.warn("Overview unavailable:", error.message);
  }
}

/** Half-ring of airports by flight category, with the counts listed underneath. */
function renderNetwork() {
  const total = state.airports.length;
  const groups = [...Object.keys(CATEGORY_TONE), null].map((category) => ({
    category,
    airports: state.airports.filter(({ icao }) => (state.stations[icao]?.flight_category ?? null) === category),
  }));
  const svg = shape("svg", { viewBox: "0 0 200 112", role: "img" });
  svg.setAttribute("aria-label", groups.map(({ category, airports }) => `${category ?? "No category"}: ${airports.length}`).join(", "));
  let from = -90;
  for (const { category, airports } of groups) {
    if (!airports.length) continue;
    const to = from + (airports.length / total) * 180;
    const arc = shape("path", { d: arcPath(100, 100, 80, from + 1.2, to - 1.2), class: "gauge-arc" });
    arc.dataset.tone = CATEGORY_TONE[category] ?? "unknown";
    svg.append(arc);
    from = to;
  }
  svg.append(
    shape("text", { x: 100, y: 84, class: "gauge-value" }, `${total - groups.at(-1).airports.length} of ${total}`),
    shape("text", { x: 100, y: 102, class: "gauge-label" }, "airports with a category"),
  );
  $("network-gauge").replaceChildren(svg);
  $("network-list").replaceChildren(...groups.filter(({ category, airports }) => category || airports.length).map(({ category, airports }) => {
    const swatch = el("i");
    swatch.dataset.category = category ?? "";
    return el("li", {}, swatch,
      el("span", { text: category ?? "No category" }, el("small", { text: airports.map((a) => a.icao).join(" ") || "None" })),
      el("strong", { text: airports.length }));
  }));
}

/** Coastline and a 5 degree grid, drawn locally so the map needs no tile service. */
async function drawBaseMap(map) {
  map.attributionControl.addAttribution("Coastline: Natural Earth");
  map.createPane("base").style.zIndex = 200;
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
    scrollWheelZoom: false, minZoom: 4, maxZoom: 8, zoomSnap: 0.25,
    maxBounds: [[-5, 49], [43, 111]], maxBoundsViscosity: 1,
  });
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
  network = { map, markers, route: null };
  showAllAirports();
}

function showAllAirports() {
  network?.map.fitBounds(state.airports.map((a) => [a.latitude, a.longitude]), { padding: [16, 16] });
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
    card.append(el("span", { className: "muted", text: `${$("sample-toggle").checked ? "Sample" : "Observed"} ${dayTime(station.observed_at)} UTC` }));
  }
  return card;
}

function updateMarkers() {
  if (!network) return;
  const style = getComputedStyle($("map"));
  const color = (name) => style.getPropertyValue(`--${name}`).trim();
  for (const airport of state.airports) {
    const station = state.stations[airport.icao];
    const selected = airport.icao === $("airport-select").value;
    const marker = network.markers[airport.icao];
    marker.setStyle({ radius: selected ? 9 : 6, color: selected ? color("ink") : color("map-sea"), fillColor: color(CATEGORY_TONE[station?.flight_category] ?? "unknown") });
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
  network.route = L.featureGroup(layers).addTo(network.map);
  for (const marker of Object.values(network.markers)) marker.bringToFront();
  if (fit) network.map.fitBounds(network.route.getBounds(), { padding: [40, 40] });
}

function selectAirport(icao) {
  $("airport-select").value = icao;
  loadBriefing();
}

function parseAltitude(text) {
  const match = /^(FL)?\s*(\d+)\s*(?:ft)?$/i.exec(text.replaceAll(",", "").trim());
  if (!match) throw new Error("Enter cruise altitude as a flight level (FL350) or feet (35000)");
  const value = Number(match[2]);
  return match[1] || value < 1000 ? value * 100 : value;
}

function renderPlan(plan) {
  const { block, ...fuel } = plan.fuel_kg;
  $("plan-verdict").textContent = plan.feasible ? "Within the aircraft's planning limits" : plan.problems.join(". ");
  $("plan-verdict").dataset.tone = plan.feasible ? "good" : "bad";
  $("plan-facts").replaceChildren(
    fact("Route", `${plan.departure} to ${plan.destination}`, `Initial track ${degrees(plan.initial_track_true)} true`),
    fact("Distance", `${number(plan.distance_nm)} NM`, "Great circle"),
    fact("Time enroute", durationText(plan.ete_minutes)),
    fact("Alternate", plan.alternate, `${number(plan.alternate_distance_nm)} NM${plan.alternate_auto_selected ? ", nearest with a suitable runway; weather not checked" : ""}`),
    fact("Take-off weight", `${number(plan.weights_kg.takeoff)} kg`, `Maximum ${number(plan.weights_kg.max_takeoff)} kg`),
    fact("Landing weight", `${number(plan.weights_kg.landing)} kg`, `Maximum ${number(plan.weights_kg.max_landing)} kg`),
  );
  const details = { contingency: " (5%)", final_reserve: ` (${plan.reserve_minutes} min)` };
  const largest = Math.max(...Object.keys(FUEL_LABELS).map((key) => fuel[key]));
  $("fuel").replaceChildren(...Object.keys(FUEL_LABELS).map((key) => {
    const share = fuel[key] / block;
    const step = el("i");
    step.style.height = `${(fuel[key] / largest) * 100}%`;
    return el("div", {}, el("dt", { text: FUEL_LABELS[key] + (details[key] ?? "") }),
      el("dd", { text: `${number(fuel[key])} kg` }, el("small", { text: `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}% of block` })),
      el("dd", { className: "fuel-step", ariaHidden: "true" }, step));
  }));
  $("fuel-total").replaceChildren(el("strong", { text: `${number(block)} kg` }), ` ${number(plan.block_fuel_litres)} litres`);
  $("plan-notes").replaceChildren(...plan.notes.map((text) => el("li", { text: `${text}.` })));
  $("plan-result").hidden = false;
  drawRoute({ fit: true });
}

async function submitPlan(event) {
  event.preventDefault();
  await calculatePlan();
}

function findAlternates() {
  $("alternates-form").requestSubmit();
}

async function calculatePlan() {
  const form = $("planner");
  const button = form.querySelector("button[type=submit]");
  $("planner-error").hidden = true;
  button.disabled = true;
  try {
    const values = Object.fromEntries(new FormData(form));
    if (!values.departure.trim() || !values.destination.trim()) throw new Error("Enter departure and destination ICAO codes");
    const codes = [values.departure, values.destination, values.alternate].map((code) => code.trim());
    if (codes.some((code) => code && !/^[a-z]{4}$/i.test(code))) throw new Error("ICAO codes must be four letters, such as VIDP");
    if (values.payload === "") throw new Error("Enter a payload in kilograms");
    state.plan = await api("/api/flight-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        aircraft: $("aircraft-select").value,
        departure: values.departure,
        destination: values.destination,
        alternate: values.alternate.trim() || null,
        altitude_ft: parseAltitude(values.altitude),
        payload_kg: Number(values.payload),
      }),
    });
    renderPlan(state.plan);
  } catch (error) {
    clearPlan();
    $("planner-error").textContent = error.message;
    $("planner-error").hidden = false;
  } finally {
    button.disabled = false;
  }
}

async function exportBrief() {
  const button = $("export-brief");
  button.disabled = true;
  button.textContent = "Preparing brief";
  try {
    if (!state.plan) await calculatePlan();
    const plan = state.plan;
    if (!plan) {
      $("planner-error").scrollIntoView({ block: "center" });
      return;
    }
    $("planner-error").hidden = true;
    const query = $("sample-toggle").checked ? "?sample=true" : "";
    const [departure, destination, alternate] = await Promise.all(
      [plan.departure, plan.destination, plan.alternate].map((icao) => api(`/api/weather/${icao}${query}`)),
    );
    if (state.plan !== plan) throw new Error("The plan changed while the brief was being prepared. Export it again");
    const aircraft = state.aircraft.find((item) => item.id === plan.aircraft);
    const context = { plan, aircraft, stations: { departure, destination, alternate }, now: new Date() };
    renderBrief($("brief"), { ...context, alerts: dispatchAlerts(context) });
    printBrief(plan, context.now);
  } catch (error) {
    $("planner-error").textContent = `Could not prepare the brief: ${error.message}.`;
    $("planner-error").hidden = false;
    $("planner-error").scrollIntoView({ block: "center" });
  } finally {
    button.disabled = false;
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
  state.plan = null;
  $("plan-result").hidden = true;
  drawRoute();
}

function clearAlternates() {
  state.alternatesRequest += 1;
  $("alternates-result").hidden = true;
  $("alternates-count").hidden = true;
  $("alternates-error").hidden = true;
}

function alternateRow(item) {
  const { metar } = item;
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
      $("planner").requestSubmit();
    });
    result.append(use);
  }
  const weather = el("td", {});
  if (metar) {
    const category = el("strong", { className: "pill", text: item.flight_category ?? "–" });
    category.dataset.tone = CATEGORY_TONE[item.flight_category] ?? "unknown";
    weather.append(category,
      el("small", { text: visibilityText(metar.visibility) }),
      el("small", { text: metar.ceiling_ft_agl == null ? "No ceiling" : `Ceiling ${feet(metar.ceiling_ft_agl)}` }));
  } else weather.textContent = "–";
  const runway = el("td", { text: item.runway ?? "–" });
  if (item.runway) {
    runway.append(el("small", { text: `Crosswind ${item.crosswind_kt} kt` }),
      el("small", { text: item.ils ? `${item.ils}${item.ils_verified ? "" : "*"}` : "No ILS listed" }));
  }
  return el("tr", {}, el("td", {}, el("strong", { text: item.icao }), el("small", { text: item.city })),
    el("td", { text: `${item.distance_nm} NM` }), weather, runway, result);
}

async function submitAlternates(event) {
  event.preventDefault();
  const form = $("alternates-form");
  const button = form.querySelector("button");
  clearAlternates();
  const request = state.alternatesRequest;
  button.disabled = true;
  try {
    const { destination, limit } = Object.fromEntries(new FormData(form));
    if (!/^[a-z]{4}$/i.test(destination.trim())) throw new Error("Enter a four-letter destination ICAO code, such as VIDP");
    if (!(Number(limit) > 0 && Number(limit) <= 60)) throw new Error("Enter a crosswind limit between 1 and 60 kt");
    const departure = findAirport($("planner").elements.departure.value);
    const body = await api("/api/route/alternates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destination, crosswind_limit_kt: Number(limit), aircraft: $("aircraft-select").value,
        departure: departure?.icao ?? null, sample: $("sample-toggle").checked,
      }),
    });
    if (request !== state.alternatesRequest) return;
    const count = body.alternates.filter((item) => item.status === "suitable").length;
    $("alternates-count").replaceChildren(String(count), el("span", { className: "visually-hidden", text: " suitable" }));
    $("alternates-count").hidden = false;
    $("alternates-summary").textContent = body.alternates.length
      ? `${count} of ${body.alternates.length} airports within ${body.max_distance_nm} NM of ${body.destination} are suitable, using ${body.source === "live" ? "live" : "sample"} weather${departure && departure.icao !== body.destination ? ` and leaving out departure ${departure.icao}` : ""}.`
      : `No airport in the dataset is within ${body.max_distance_nm} NM of ${body.destination}.`;
    $("alternates-table").tBodies[0].replaceChildren(...body.alternates.map(alternateRow));
    $("alternates-table").hidden = !body.alternates.length;
    const { with_ils: ils, without_ils: other } = body.minima;
    $("alternates-note").textContent = `Planning minima: ${number(ils.visibility_m)} m and ${ils.ceiling_ft} ft with ILS, ${number(other.visibility_m)} m and ${number(other.ceiling_ft)} ft without. Score is half distance, half weather margin. Based on current METARs, not the forecast at arrival. * ILS unconfirmed.`;
    $("alternates-result").hidden = false;
  } catch (error) {
    if (request !== state.alternatesRequest) return;
    $("alternates-error").textContent = error.message;
    $("alternates-error").hidden = false;
  } finally {
    button.disabled = false;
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
  drawRoute();
}

function showClock() {
  $("clock").textContent = `${new Date().toISOString().slice(11, 16)} UTC`;
}

/** Marks the section being read. The scroller is <main> on wide screens and the page on narrow ones. */
function trackSections() {
  const nav = document.querySelector(".side nav");
  const links = [...nav.querySelectorAll("a")];
  let shown = null;
  const update = () => {
    const line = innerHeight * 0.35;
    const scroller = getComputedStyle($("main")).overflowY === "auto" ? $("main") : document.documentElement;
    const atEnd = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
    const passed = links.filter((link) => document.querySelector(link.hash).getBoundingClientRect().top <= line);
    const current = atEnd ? links.at(-1) : passed.at(-1) ?? links[0];
    for (const link of links) {
      if (link === current) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
    if (current !== shown) nav.scrollLeft = current.offsetLeft - 60;
    shown = current;
  };
  let queued = false;
  addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; update(); });
  }, { capture: true, passive: true });
  update();
}

function refresh() {
  loadBriefing();
  loadOverview();
}

async function start() {
  showTheme();
  showClock();
  setInterval(showClock, 5000);
  trackSections();
  $("theme-toggle").addEventListener("click", toggleTheme);
  try {
    const [dataset, aircraft] = await Promise.all([api("/api/airports"), api("/api/aircraft")]);
    Object.assign(state, { airports: dataset.airports, aircraft });
  } catch (error) {
    $("airport-name").textContent = "AeroBrief could not start";
    $("notices").replaceChildren(el("li", { text: `${error.message}. Check that the server is running, then reload.` }));
    $("notices").hidden = false;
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
  initE6B($("e6b"));

  $("airport-select").addEventListener("change", loadBriefing);
  $("sample-toggle").addEventListener("change", () => {
    refresh();
    findAlternates();
  });
  $("map-reset").addEventListener("click", showAllAirports);
  $("alternates-form").addEventListener("submit", submitAlternates);
  $("alternates-form").addEventListener("input", clearAlternates);
  $("planner").addEventListener("input", (event) => {
    if (event.target.name === "destination") $("alternates-form").elements.destination.value = event.target.value;
    if (["departure", "destination"].includes(event.target.name)) clearAlternates();
    clearPlan();
  });
  $("refresh").addEventListener("click", refresh);
  $("planner").addEventListener("submit", submitPlan);
  $("export-brief").addEventListener("click", exportBrief);
  $("export-brief").disabled = false;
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
