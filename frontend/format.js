import { degrees } from "./windrose.js";

export function el(tag, { text, ...properties } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

export function fact(term, value, detail) {
  const dd = el("dd", { text: value });
  if (detail) dd.append(el("small", { text: detail }));
  return el("div", {}, el("dt", { text: term }), dd);
}

export const number = (value) => value.toLocaleString("en-IN");
export const feet = (value) => (value == null ? "–" : `${number(value)} ft`);
const clock = (iso, options) => new Date(iso).toLocaleString("en-GB", { timeZone: "UTC", ...options });
export const dayTime = (iso) => clock(iso, { day: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(", ", " ");

export function windText(wind) {
  if (!wind) return "–";
  if (wind.calm) return "Calm";
  const direction = wind.variable ? "Variable" : wind.direction_deg == null ? "Direction missing" : degrees(wind.direction_deg);
  return `${direction} at ${wind.speed_kt} kt${wind.gust_kt ? `, gusting ${wind.gust_kt}` : ""}`;
}

export function visibilityText(visibility) {
  if (!visibility) return "–";
  if (visibility.meters >= 10000) return "10 km or more";
  const prefix = visibility.qualifier ? `${visibility.qualifier} ` : "";
  return `${prefix}${number(visibility.meters)} m`;
}

const cloudText = (layer) =>
  `${layer.description} ${layer.base_ft_agl == null ? "(height unknown)" : feet(layer.base_ft_agl)}${layer.convective ? ` ${layer.convective}` : ""}`;

export const skyText = (report) =>
  report.clouds.map(cloudText).join(", ") || (report.sky_clear ? "No significant cloud" : "–");

export function rvrText(rvr) {
  const range = rvr.max_meters ? `${rvr.meters}–${rvr.max_meters}` : rvr.meters;
  return `${rvr.runway}: ${rvr.qualifier ? `${rvr.qualifier} ` : ""}${range} m${rvr.trend ? `, ${rvr.trend}` : ""}`;
}

const PERIOD_NAMES = {
  BASE: "Initial", BECMG: "Becoming", TEMPO: "Temporarily", FM: "From",
  PROB: "Probability", "PROB TEMPO": "Probability",
};

export function periodText(period) {
  const chance = period.probability_pct ? ` ${period.probability_pct}%` : "";
  const sky = period.clouds.length || period.sky_clear ? skyText(period) : "";
  return {
    name: `${PERIOD_NAMES[period.change] ?? period.change}${chance}`,
    times: [period.valid_from, period.valid_to].filter(Boolean).map(dayTime).join(" to "),
    weather: [...period.weather.map((w) => w.description), sky].filter(Boolean).join("; ") || "–",
  };
}

export const durationText = (minutes) => `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;

const india = (time, options) => new Date(time).toLocaleString("en-GB", { timeZone: "Asia/Kolkata", ...options });
export const indiaTime = (time) => india(time, { hour: "2-digit", minute: "2-digit" });

/** A time in both zones, with the Indian day: "Tomorrow 06:30 IST (01:00 UTC)". */
export function leaveText(time, now) {
  const date = (value) => india(value, { day: "numeric", month: "short" });
  const day = date(time) === date(now) ? "Today" : date(time) === date(now + 86400000) ? "Tomorrow" : date(time);
  return `${day} ${indiaTime(time)} IST (${clock(time, { hour: "2-digit", minute: "2-digit" })} UTC)`;
}
