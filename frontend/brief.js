import { buildTafTimeline, FUEL_LABELS } from "./charts.js";
import {
  dayTime, durationText, el, fact, feet, number, periodText, rvrText, skyText, visibilityText, windText,
} from "./format.js";
import { degrees } from "./windrose.js";

const ROLES = { departure: "Departure", destination: "Destination", alternate: "Alternate" };
const STALE_MINUTES = 90;

const lowerFirst = (text) => text[0].toLowerCase() + text.slice(1);
const activeRunway = (briefing) => briefing.runway_analysis.runways.find((runway) => runway.best);

/** `code` identifies each alert for the go/no-go check in check.js. */
export function stationAlerts(briefing, aircraft, now) {
  const { metar, taf, atmosphere, airport, source } = briefing;
  const alerts = [];
  const warn = (code, text, extra) => alerts.push({ level: "warning", code, text, ...extra });
  const caution = (code, text) => alerts.push({ level: "caution", code, text });

  if (!metar) warn("no-metar", "No current METAR; conditions are unknown.");
  if (!taf) caution("no-taf", "No current TAF.");
  if (metar) {
    const age = metar.observed_at ? Math.round((now - new Date(metar.observed_at)) / 60000) : null;
    if (source === "live" && age > STALE_MINUTES) caution("stale", `METAR is ${age} minutes old.`);

    const runway = activeRunway(briefing);
    if (metar.ils_status && metar.ils_status !== "CAT I") {
      const beyond = runway?.below_ils_capability;
      const text = `Low visibility: ${metar.ils_status}${beyond ? `, beyond runway ${runway.runway}'s listed ILS (${runway.ils ?? "none"})` : ""}.`;
      if (metar.ils_status === "LVP Alert" && !beyond) caution("low-visibility", text);
      else warn("low-visibility", text);
    } else if (["IFR", "LIFR"].includes(metar.flight_category)) {
      caution("instrument", `${metar.flight_category} conditions: ${[
        metar.visibility && `visibility ${visibilityText(metar.visibility)}`,
        metar.ceiling_ft_agl != null && `ceiling ${feet(metar.ceiling_ft_agl)}`,
      ].filter(Boolean).join(", ")}.`);
    }

    const crosswind = runway?.max_crosswind_kt;
    const limit = aircraft.crosswind_limit_kt;
    if (crosswind > limit) warn("crosswind", `Crosswind ${crosswind} kt on runway ${runway.runway} exceeds the ${limit} kt limit.`);
    else if (crosswind > limit * 0.75) caution("crosswind-near", `Crosswind ${crosswind} kt on runway ${runway.runway} is close to the ${limit} kt limit.`);
    for (const weather of metar.weather) {
      if (weather.descriptor === "TS" && !weather.recent) warn("storm", `${weather.description}.`, { weather: weather.description });
    }
    if (metar.clouds.some((layer) => layer.convective)) caution("convective", "Convective cloud reported.");
  }
  if (atmosphere) {
    const { fog, icing, carburettor_icing: induction } = atmosphere;
    if (fog.level === "HIGH") caution("fog", `Radiation fog risk: ${lowerFirst(fog.detail)}.`);
    if (["HIGH", "SEVERE"].includes(icing.level)) warn("icing", `Airframe icing ${icing.level.toLowerCase()}: ${lowerFirst(icing.detail)}.`);
    else if (icing.level === "MODERATE") caution("icing-moderate", `Airframe icing moderate: ${lowerFirst(icing.detail)}.`);
    if (aircraft.piston && induction?.level === "HIGH") caution("induction-icing", `Induction icing risk: relative humidity ${induction.relative_humidity_pct}%.`);
    const excess = atmosphere.density_altitude_ft - airport.elevation_ft;
    if (excess >= 2000) caution("density", `Density altitude ${feet(atmosphere.density_altitude_ft)}, ${feet(excess)} above the field.`);
  }
  for (const { level, from, to } of buildTafTimeline(taf, now.getTime())?.periods ?? []) {
    if (level === "cat1") warn("forecast", `Forecast below CAT I minima, ${dayTime(from)} to ${dayTime(to)} UTC.`, { from, to });
  }
  return alerts;
}

/** Warnings first, then cautions, each labelled with the station it applies to. */
export function dispatchAlerts({ plan, aircraft, stations, now }) {
  const alerts = plan.problems.map((text) => ({ level: "warning", scope: "Flight", text: `${text}.` }));
  if (Object.values(stations).some(({ source }) => source !== "live")) {
    alerts.push({ level: "warning", scope: "Data", text: "Includes sample weather, not current conditions." });
  }
  for (const briefing of Object.values(stations)) {
    alerts.push(...stationAlerts(briefing, aircraft, now).map((alert) => ({ ...alert, scope: briefing.airport.icao })));
  }
  return [...alerts.filter((a) => a.level === "warning"), ...alerts.filter((a) => a.level === "caution")];
}

const row = (cells, tag = "td") => el("tr", {}, ...cells.map((text) => el(tag, { text })));

function table(headings, rows, className = "") {
  const head = row(headings, "th");
  for (const cell of head.cells) cell.scope = "col";
  return el("table", { className }, el("thead", {}, head), el("tbody", {}, ...rows));
}

const card = (title, ...content) => el("section", { className: "brief-card" }, el("h2", { text: title }), ...content);

function metarLine({ metar }) {
  if (!metar) return el("p", { text: "No current METAR." });
  const temperature = (value) => (value == null ? "–" : `${value}°C`);
  return el("dl", { className: "brief-facts" },
    fact("Category / ILS", `${metar.flight_category ?? "–"} / ${metar.ils_status ?? "–"}`),
    fact("Wind (true)", windText(metar.wind)),
    fact("Visibility", visibilityText(metar.visibility), metar.rvr.length ? `RVR ${metar.rvr.map(rvrText).join("; ")}` : ""),
    fact("Weather", metar.weather.map((w) => w.description).join(", ") || "None reported"),
    fact("Cloud", skyText(metar)),
    fact("Temp / dew point", `${temperature(metar.temperature_c)} / ${temperature(metar.dewpoint_c)}`),
    fact("QNH", metar.qnh_hpa == null ? "–" : `${metar.qnh_hpa} hPa`));
}

function stationCard(role, briefing) {
  const { airport, taf, raw, source } = briefing;
  const content = [metarLine(briefing), el("p", { className: "brief-raw", text: raw.metar ?? "METAR not available" })];
  if (taf?.periods.length) {
    content.push(table(["Forecast (UTC)", "Period", "Wind", "Visibility", "Weather and cloud"], taf.periods.map((period) => {
      const { name, times, weather } = periodText(period);
      return row([name, times, windText(period.wind), visibilityText(period.visibility), weather]);
    }), "brief-taf"));
  }
  content.push(el("p", { className: "brief-raw", text: raw.taf ?? "TAF not available" }));
  const sample = source === "live" ? "" : " (sample data)";
  return card(`${ROLES[role]}: ${airport.icao} ${airport.city}, elevation ${feet(airport.elevation_ft)}${sample}`, ...content);
}

function runwayRow([role, briefing], limit) {
  const runway = activeRunway(briefing);
  const name = `${briefing.airport.icao} (${ROLES[role].toLowerCase()})`;
  if (!runway) return row([name, "Not determined", "–", "–", "–", "–"]);
  const head = runway.headwind_kt;
  const crosswind = runway.crosswind_kt == null ? `Up to ${runway.max_crosswind_kt} kt`
    : `${runway.crosswind_kt} kt${runway.crosswind_from ? ` ${runway.crosswind_from}` : ""}${runway.gust_crosswind_kt == null ? "" : `, gust ${runway.gust_crosswind_kt}`}`;
  return row([
    name,
    `${runway.runway} (${degrees(runway.heading_magnetic)}M)`,
    head == null ? "Variable" : `${Math.abs(head)} kt ${head < 0 ? "tail" : "head"}`,
    crosswind,
    runway.max_crosswind_kt > limit ? "Over limit" : `Within ${limit} kt`,
    runway.ils ? `${runway.ils}${runway.ils_verified ? "" : "*"}` : "None listed",
  ]);
}

export function renderBrief(root, { plan, aircraft, stations, alerts, now }) {
  const live = Object.values(stations).every(({ source }) => source === "live");
  const stamp = now.toLocaleString("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const { block, ...fuel } = plan.fuel_kg;
  const detail = { contingency: " (5% of trip)", final_reserve: ` (${plan.reserve_minutes} min)` };
  const fuelTable = table(["Fuel", "kg"], Object.entries(FUEL_LABELS).map(([key, label]) =>
    row([label + (detail[key] ?? ""), number(fuel[key])])), "brief-fuel");
  fuelTable.append(el("tfoot", {}, row([`Block fuel (${number(plan.block_fuel_litres)} litres)`, number(block)])));

  const risks = alerts.length
    ? el("ul", { className: "brief-alerts" }, ...alerts.map(({ level, scope, text }) => {
      const item = el("li", {}, el("strong", { text: level === "warning" ? "WARNING" : "Caution" }), el("span", { text: `${scope}: ${text}` }));
      item.dataset.level = level;
      return item;
    }))
    : el("p", { text: "No alerts from the available data." });

  root.replaceChildren(
    el("header", { className: "brief-head" },
      el("div", {}, el("p", { className: "brief-brand", text: "AeroBrief dispatch brief" }),
        el("h1", { text: `${plan.departure} to ${plan.destination}` })),
      el("p", {}, `Prepared ${stamp} UTC`, el("br"), live ? "Live weather, AviationWeather.gov" : "SAMPLE WEATHER INCLUDED", el("br"),
        el("strong", { text: "Training use only. Not for operational flight planning." }))),
    card("Route summary", el("dl", { className: "brief-facts" },
      fact("Aircraft", aircraft.name),
      fact("Distance", `${number(plan.distance_nm)} NM`, `Track ${degrees(plan.initial_track_true)} true`),
      fact("Departure", plan.departure_at ? `${dayTime(plan.departure_at)} UTC` : "Now"),
      fact("Time enroute", durationText(plan.ete_minutes), "Still air"),
      fact("Cruise", feet(plan.planned_altitude_ft)),
      fact("Alternate", plan.alternate, `${number(plan.alternate_distance_nm)} NM from ${plan.destination}`),
      fact("Take-off weight", `${number(plan.weights_kg.takeoff)} kg`, `Max ${number(plan.weights_kg.max_takeoff)}`),
      fact("Landing weight", `${number(plan.weights_kg.landing)} kg`, `Max ${number(plan.weights_kg.max_landing)}`),
      fact("Planning limits", plan.feasible ? "Within limits" : "EXCEEDED"))),
    card("Risk alerts", risks),
    el("div", { className: "brief-pair" },
      card("Active runway wind", table(["Airport", "Runway", "Head / tail", "Crosswind", "Limit", "ILS"],
        Object.entries(stations).map((entry) => runwayRow(entry, aircraft.crosswind_limit_kt))),
      el("p", { className: "brief-note", text: "* ILS category unconfirmed; check AIP India. Runway is the best match for the reported wind, not an ATC assignment." })),
      card("Fuel reserve", fuelTable)),
    ...Object.entries(stations).map(([role, briefing]) => stationCard(role, briefing)),
  );
}
