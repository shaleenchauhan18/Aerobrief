import { degrees } from "./windrose.js";

export function el(tag, { text, ...properties } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

/**
 * Disable a button while it works, and return a function that enables it again.
 * A disabled button loses the keyboard focus, so it gets it back unless the focus has moved on.
 */
export function pauseButton(button) {
  const hadFocus = document.activeElement === button;
  button.disabled = true;
  return () => {
    button.disabled = false;
    if (hadFocus && [null, document.body].includes(document.activeElement)) button.focus({ preventScroll: true });
  };
}

/** `term` is text or an element, such as a glossary button. */
export function fact(term, value, detail) {
  const dd = el("dd", { text: value });
  if (detail) dd.append(el("small", { text: detail }));
  return el("div", {}, el("dt", {}, term), dd);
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

const indiaDay = (time) => india(time, { day: "numeric", month: "short" });
const utcTime = (time) => clock(time, { hour: "2-digit", minute: "2-digit" });

/** "02:58 IST (21:28 UTC)". The pages show both zones; the PDF brief uses UTC alone. */
export const bothTimes = (time) => `${indiaTime(time)} IST (${utcTime(time)} UTC)`;

/** With the Indian day: "23 Dec 02:58 IST (21:28 UTC)". */
export const bothDayTimes = (time) => `${indiaDay(time)} ${bothTimes(time)}`;

/** "23 Dec 05:30 to 11:30 IST (00:00 to 06:00 UTC)", repeating the day only when it changes. */
export function bothRange(from, to) {
  if (!to) return bothDayTimes(from);
  const day = indiaDay(to) === indiaDay(from) ? "" : `${indiaDay(to)} `;
  return `${indiaDay(from)} ${indiaTime(from)} to ${day}${indiaTime(to)} IST (${utcTime(from)} to ${utcTime(to)} UTC)`;
}

/** A time in both zones, with the Indian day: "Tomorrow 06:30 IST (01:00 UTC)". */
export function leaveText(time, now) {
  const date = indiaDay(time);
  const day = date === indiaDay(now) ? "Today" : date === indiaDay(now + 86400000) ? "Tomorrow" : date;
  return `${day} ${bothTimes(time)}`;
}
