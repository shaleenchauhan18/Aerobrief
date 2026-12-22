import { drawFuelChart, drawWindChart, FUEL_LABELS } from "./charts.js";
import { degrees, WindRose } from "./windrose.js";

const REFRESH_MS = 5 * 60 * 1000;
const CATEGORY_TONE = { VFR: "good", MVFR: "info", IFR: "bad", LIFR: "severe" };
const ILS_TONE = { "CAT I": "good", "LVP Alert": "warn", "CAT II": "bad", "CAT III": "severe" };
const RISK_TONE = { LOW: "good", MODERATE: "warn", HIGH: "bad", SEVERE: "severe", ACTIVE: "severe", UNKNOWN: "unknown" };

const $ = (id) => document.getElementById(id);
const state = {
  airports: [], aircraft: [], briefing: null, runway: null, plan: null, categories: {}, request: null,
};
const rose = new WindRose($("windrose"));
let network = null;

function el(tag, { text, ...properties } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

function setValue(id, text, tone) {
  $(id).textContent = text;
  if (tone) $(id).dataset.tone = tone;
  else delete $(id).dataset.tone;
}

function fact(term, value, detail) {
  const dd = el("dd", { text: value });
  if (detail) dd.append(el("small", { text: detail }));
  return el("div", {}, el("dt", { text: term }), dd);
}

async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  const detail = body?.detail;
  throw new Error(
    typeof detail === "string" ? detail
      : Array.isArray(detail) ? detail.map((d) => `${d.loc.at(-1)}: ${d.msg}`).join(". ")
        : `The server returned an error (${response.status})`,
  );
}

const number = (value) => value.toLocaleString("en-IN");
const feet = (value) => (value == null ? "–" : `${number(value)} ft`);
const clock = (iso, options) => new Date(iso).toLocaleString("en-GB", { timeZone: "UTC", ...options });
const dayTime = (iso) => clock(iso, { day: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(", ", " ");

function windText(wind) {
  if (!wind) return "–";
  if (wind.calm) return "Calm";
  const direction = wind.variable ? "Variable" : wind.direction_deg == null ? "Direction missing" : degrees(wind.direction_deg);
  return `${direction} at ${wind.speed_kt} kt${wind.gust_kt ? `, gusting ${wind.gust_kt}` : ""}`;
}

function visibilityText(visibility) {
  if (!visibility) return "–";
  if (visibility.meters >= 10000) return "10 km or more";
  const prefix = visibility.qualifier ? `${visibility.qualifier} ` : "";
  return `${prefix}${number(visibility.meters)} m`;
}

const cloudText = (layer) =>
  `${layer.description} ${layer.base_ft_agl == null ? "(height unknown)" : feet(layer.base_ft_agl)}${layer.convective ? ` ${layer.convective}` : ""}`;

const skyText = (report) =>
  report.clouds.map(cloudText).join(", ") || (report.sky_clear ? "No significant cloud" : "–");

function rvrText(rvr) {
  const range = rvr.max_meters ? `${rvr.meters}–${rvr.max_meters}` : rvr.meters;
  return `${rvr.runway}: ${rvr.qualifier ? `${rvr.qualifier} ` : ""}${range} m${rvr.trend ? `, ${rvr.trend}` : ""}`;
}

function renderSummary({ airport, metar, source, notices, runway_analysis: analysis }) {
  $("airport-name").textContent = `${airport.city} ${airport.icao}`;
  const variation = airport.magnetic_variation;
  $("airport-meta").textContent = [
    airport.name, `elevation ${feet(airport.elevation_ft)}`,
    `variation ${Math.abs(variation)}°${variation < 0 ? "W" : "E"}`,
  ].join(", ");
  setValue("flight-category", metar?.flight_category ?? "–", CATEGORY_TONE[metar?.flight_category]);
  setValue("ils-status", metar?.ils_status ?? "–", ILS_TONE[metar?.ils_status]);
  setValue("best-runway", analysis.best_runway ?? "–");
  setValue("source", source === "live" ? "Live" : "Sample", source === "live" ? "good" : "warn");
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

function renderConditions({ metar, raw }) {
  $("raw-metar").textContent = raw.metar ?? "No current METAR";
  if (!metar) {
    $("conditions").replaceChildren(el("p", { className: "muted", text: "No decoded conditions available." }));
    return;
  }
  const { wind, visibility } = metar;
  const temperature = (value) => (value == null ? "–" : `${value}°C`);
  $("conditions").replaceChildren(
    fact("Observed", metar.observed_at ? `${dayTime(metar.observed_at)} UTC` : "–"),
    fact("Wind (true)", windText(wind), wind?.sector_from_deg != null
      ? `Varying ${degrees(wind.sector_from_deg)} to ${degrees(wind.sector_to_deg)}` : ""),
    fact("Visibility", visibilityText(visibility), visibility
      ? `${visibility.statute_miles} statute miles${visibility.minimum_meters ? `; ${visibility.minimum_meters} m to the ${visibility.minimum_direction}` : ""}` : ""),
    fact("Weather", metar.weather.map((w) => w.description).join(", ") || "None reported"),
    fact("Cloud", skyText(metar), `Ceiling: ${metar.ceiling_ft_agl == null ? "none reported" : feet(metar.ceiling_ft_agl)}`),
    fact("Temperature / dew point", `${temperature(metar.temperature_c)} / ${temperature(metar.dewpoint_c)}`),
    fact("QNH", metar.qnh_hpa == null ? "–" : `${metar.qnh_hpa} hPa`, metar.qnh_inhg == null ? "" : `${metar.qnh_inhg.toFixed(2)} inHg`),
    fact("RVR", metar.rvr.map(rvrText).join("; ") || "Not reported"),
  );
  if (metar.trend) $("conditions").append(fact("Trend", metar.trend === "NOSIG" ? "No significant change" : metar.trend));
}

function renderForecast({ taf, raw }) {
  $("raw-taf").textContent = raw.taf ? raw.taf.replace(/ (?=(BECMG|FM\d{6}|PROB\d\d|(?<!PROB\d\d )TEMPO)\b)/g, "\n  ") : "No current TAF";
  const names = { BASE: "Initial", BECMG: "Becoming", TEMPO: "Temporarily", FM: "From", PROB: "Probability", "PROB TEMPO": "Probability" };
  const rows = (taf?.periods ?? []).map((period) => {
    const chance = period.probability_pct ? ` ${period.probability_pct}%` : "";
    const times = [period.valid_from, period.valid_to].filter(Boolean).map(dayTime).join(" to ");
    const sky = period.clouds.length || period.sky_clear ? skyText(period) : "";
    const weather = [...period.weather.map((w) => w.description), sky].filter(Boolean).join("; ");
    return el("tr", {},
      el("td", {}, el("strong", { text: `${names[period.change] ?? period.change}${chance}` }), el("br"), times),
      el("td", { text: windText(period.wind) }),
      el("td", { text: visibilityText(period.visibility) }),
      el("td", { text: weather || "–" }));
  });
  if (!rows.length) rows.push(el("tr", {}, el("td", { colSpan: 4, text: "No forecast periods available." })));
  $("taf-table").tBodies[0].replaceChildren(...rows);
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
      const tag = el("span", { className: "tag", text: "Best" });
      tag.dataset.tone = "good";
      first.append(tag);
    }
    const head = runway.headwind_kt;
    const over = runway.max_crosswind_kt > aircraft.crosswind_limit_kt;
    const cross = el("td", {
      text: runway.crosswind_kt == null ? "–"
        : `${runway.crosswind_kt} kt${runway.crosswind_from ? ` ${runway.crosswind_from}` : ""}${over ? " (over limit)" : ""}`,
    });
    if (over) cross.dataset.tone = "bad";
    const row = el("tr", {}, first,
      el("td", { text: head == null ? "–" : `${Math.abs(head)} kt ${head < 0 ? "tail" : "head"}` }),
      cross,
      el("td", { text: feet(runway.length_ft) }),
      el("td", { text: runway.ils ? `${runway.ils}${runway.ils_verified ? "" : "*"}` : "None listed" }));
    row.setAttribute("aria-selected", runway === selected);
    return row;
  }));
  drawWindChart(analysis.runways);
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
    const label = el("strong", { text: level[0] + level.slice(1).toLowerCase() });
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
    state.categories = (await api(`/api/overview${sample ? "?sample=true" : ""}`)).categories;
    updateMarkers();
  } catch (error) {
    console.warn("Overview unavailable:", error.message);
  }
}

function buildMap() {
  if (!window.L) {
    $("map").classList.add("offline");
    $("map").textContent = "The map could not be loaded.";
    return;
  }
  const map = L.map("map", { scrollWheelZoom: false });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 14, attribution: "&copy; <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors",
  }).addTo(map);
  const markers = Object.fromEntries(state.airports.map((airport) => {
    const marker = L.circleMarker([airport.latitude, airport.longitude], { weight: 2, fillOpacity: 1 })
      .addTo(map).bindTooltip("").on("click", () => selectAirport(airport.icao));
    return [airport.icao, marker];
  }));
  map.fitBounds(state.airports.map((a) => [a.latitude, a.longitude]), { padding: [16, 16] });
  network = { map, markers, route: null };
}

function updateMarkers() {
  if (!network) return;
  const style = getComputedStyle(document.documentElement);
  const color = (name) => style.getPropertyValue(`--${name}`).trim();
  for (const airport of state.airports) {
    const category = state.categories[airport.icao];
    const selected = airport.icao === $("airport-select").value;
    const marker = network.markers[airport.icao];
    marker.setStyle({ radius: selected ? 10 : 7, color: selected ? color("ink") : color("surface"), fillColor: color(CATEGORY_TONE[category] ?? "unknown") });
    marker.setRadius(selected ? 10 : 7);
    marker.setTooltipContent(`${airport.icao} ${airport.city}: ${category ?? "no report"}`);
  }
}

function drawRoute(plan) {
  if (!network) return;
  network.route?.remove();
  const at = (icao) => {
    const airport = state.airports.find((a) => a.icao === icao);
    return [airport.latitude, airport.longitude];
  };
  const color = getComputedStyle(document.documentElement).getPropertyValue("--series-1").trim();
  network.route = L.layerGroup([
    L.polyline([at(plan.departure), at(plan.destination)], { color, weight: 3, interactive: false }),
    L.polyline([at(plan.destination), at(plan.alternate)], { color, weight: 2, dashArray: "6 6", interactive: false }),
  ]).addTo(network.map);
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
  const hours = Math.floor(plan.ete_minutes / 60);
  const minutes = String(plan.ete_minutes % 60).padStart(2, "0");
  const { block, ...fuel } = plan.fuel_kg;
  $("plan-verdict").textContent = plan.feasible ? "Within the aircraft's planning limits" : plan.problems.join(". ");
  $("plan-verdict").dataset.tone = plan.feasible ? "good" : "bad";
  $("plan-facts").replaceChildren(
    fact("Route", `${plan.departure} to ${plan.destination}`, `Initial track ${degrees(plan.initial_track_true)} true`),
    fact("Distance", `${number(plan.distance_nm)} NM`, "Great circle"),
    fact("Time enroute", `${hours} h ${minutes} min`),
    fact("Alternate", plan.alternate, `${number(plan.alternate_distance_nm)} NM${plan.alternate_auto_selected ? ", nearest with a suitable runway; weather not checked" : ""}`),
    fact("Take-off weight", `${number(plan.weights_kg.takeoff)} kg`, `Maximum ${number(plan.weights_kg.max_takeoff)} kg`),
    fact("Landing weight", `${number(plan.weights_kg.landing)} kg`, `Maximum ${number(plan.weights_kg.max_landing)} kg`),
  );
  const details = { contingency: " (5%)", final_reserve: ` (${plan.reserve_minutes} min)` };
  $("fuel-table").tBodies[0].replaceChildren(...Object.keys(FUEL_LABELS).map((key) =>
    el("tr", {}, el("td", { text: FUEL_LABELS[key] + (details[key] ?? "") }), el("td", { text: number(fuel[key]) }))));
  $("fuel-table").tFoot.replaceChildren(el("tr", {},
    el("th", { scope: "row", text: `Total block fuel (${number(plan.block_fuel_litres)} litres)` }), el("td", { text: number(block) })));
  $("plan-notes").replaceChildren(...plan.notes.map((text) => el("li", { text: `${text}.` })));
  $("plan-result").hidden = false;
  drawFuelChart(plan.fuel_kg);
  drawRoute(plan);
}

async function submitPlan(event) {
  event.preventDefault();
  const form = $("planner");
  const button = form.querySelector("button");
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

function clearPlan() {
  state.plan = null;
  $("plan-result").hidden = true;
  network?.route?.remove();
}

function applyAircraftDefaults() {
  const aircraft = currentAircraft();
  const { altitude, payload } = $("planner").elements;
  altitude.value = aircraft.piston ? `${aircraft.default_altitude_ft} ft` : `FL${aircraft.default_altitude_ft / 100}`;
  payload.value = aircraft.default_payload_kg;
  clearPlan();
}

function showTheme() {
  const dark = document.documentElement.dataset.theme === "dark";
  $("theme-toggle").textContent = dark ? "Light" : "Dark";
  $("theme-toggle").setAttribute("aria-label", `Switch to ${dark ? "light" : "dark"} theme`);
  $("theme-toggle").removeAttribute("aria-pressed");
}

function toggleTheme() {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("aerobrief-theme", theme); } catch { /* storage may be blocked */ }
  showTheme();
  updateMarkers();
  if (state.briefing) drawWindChart(state.briefing.runway_analysis.runways);
  if (state.plan) {
    drawFuelChart(state.plan.fuel_kg);
    drawRoute(state.plan);
  }
}

function refresh() {
  loadBriefing();
  loadOverview();
}

async function start() {
  showTheme();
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
  applyAircraftDefaults();
  buildMap();

  $("airport-select").addEventListener("change", loadBriefing);
  $("sample-toggle").addEventListener("change", refresh);
  $("refresh").addEventListener("click", refresh);
  $("planner").addEventListener("submit", submitPlan);
  $("aircraft-select").addEventListener("change", () => {
    applyAircraftDefaults();
    if (!state.briefing) return;
    renderRunways();
    renderAtmosphere(state.briefing);
  });
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  refresh();
}

start();
