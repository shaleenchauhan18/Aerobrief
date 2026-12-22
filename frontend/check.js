import { stationAlerts } from "./brief.js";
import { buildTafTimeline } from "./charts.js";
import { visibilityText } from "./format.js";

const HOUR = 3600 * 1000;
const OLDEST_USABLE_METAR = 3 * HOUR; // also in main.py, for alternates
const SEVERITY = ["go", "caution", "unknown", "stop"];
const worst = (levels) => SEVERITY[Math.max(0, ...levels.map((level) => SEVERITY.indexOf(level)))];

/**
 * What the brief's alerts mean for this aircraft in one set of conditions. The facts and limits come from
 * the brief. `moment` is set when the conditions are forecast, and `window` when TAF periods matter too.
 */
function judge(briefing, aircraft, now, { moment = null, window = null } = {}) {
  const { metar, runway_analysis: analysis } = briefing;
  const reasons = [];
  const runway = analysis.runways.find((item) => item.best);
  const lowVisibilityRunway = !aircraft.piston && ["CAT II", "CAT III"].includes(runway?.ils);

  for (const alert of stationAlerts(briefing, aircraft, new Date(now))) {
    const add = (level, text) => reasons.push({ level, text, code: alert.code });
    switch (alert.code) {
      case "no-metar": add("unknown", "No current weather report."); break;
      case "stale":
        if (now - Date.parse(metar.observed_at) > OLDEST_USABLE_METAR) add("unknown", "The last weather report is too old to rely on.");
        else add("caution", "The weather report is old.");
        break;
      case "low-visibility":
        if (runway && !runway.below_ils_capability && metar.ils_status === "LVP Alert") add("caution", "Visibility is close to the CAT I limit.");
        else if (runway && !runway.below_ils_capability && lowVisibilityRunway) add("caution", `Low visibility: needs a crew and aircraft approved for ${metar.ils_status}.`);
        else add("stop", `Visibility or cloud is too low for ${runway ? `runway ${runway.runway}` : "the runways"}${aircraft.piston ? " in this aircraft" : ""}.`);
        break;
      case "instrument":
        if (!runway?.ils) add("caution", "Low visibility or cloud, and no ILS listed for the best runway.");
        else if (aircraft.piston || metar.flight_category === "LIFR") add("caution", "Low visibility or cloud: instrument flying only.");
        break;
      case "crosswind": add("stop", `Crosswind of ${runway.max_crosswind_kt} kt is over the ${aircraft.crosswind_limit_kt} kt limit.`); break;
      case "crosswind-near": add("caution", `Crosswind of ${runway.max_crosswind_kt} kt is close to the ${aircraft.crosswind_limit_kt} kt limit.`); break;
      case "storm": add("stop", moment ? `${alert.weather} forecast around ${moment}.` : `${alert.weather} at the airport now.`); break;
      case "convective": add("caution", `Storm clouds ${moment ? "forecast" : "reported"}.`); break;
      case "fog": add("caution", "High risk of fog forming."); break;
      case "icing": add(aircraft.piston ? "stop" : "caution", "High risk of airframe icing."); break;
      case "icing-moderate": if (aircraft.piston) add("caution", "Some risk of airframe icing."); break;
      case "induction-icing": add("caution", "Risk of engine intake icing."); break;
      case "density": if (aircraft.piston) add("caution", "Thin air: expect a longer take-off run."); break;
      case "forecast":
        if (window && alert.from < window.to && alert.to > window.from) {
          add(lowVisibilityRunway ? "caution" : "stop", `Forecast to be below CAT I limits around ${window.moment}.`);
        }
        break;
    }
  }
  if (metar && (!metar.visibility || !metar.wind)) {
    reasons.push({ level: "unknown", code: "missing", text: `${metar.visibility ? "Wind" : "Visibility"} is missing from the ${moment ? "forecast" : "report"}.` });
  }
  return reasons;
}

/** Judge one airport for a flight leaving now, on its current report and the forecast for the hours it is used. */
function stationCheck(role, briefing, aircraft, now, eta) {
  const { metar, taf, runway_analysis: analysis } = briefing;
  const departing = role === "departure";
  const [from, to] = departing ? [now, now + HOUR] : role === "destination" ? [Math.max(now, eta - HOUR), eta + HOUR] : [eta, eta + 2 * HOUR];
  const reasons = judge(briefing, aircraft, now, { window: { from, to, moment: departing ? "departure" : "arrival" } });
  const add = (level, text) => reasons.push({ level, text });
  const runway = analysis.runways.find((item) => item.best);
  const timeline = buildTafTimeline(taf, now);
  if (!departing && !timeline) add("caution", "No forecast for the arrival time.");
  else if (!departing && timeline.end < eta) add("caution", "The forecast ends before arrival.");

  const clear = metar && runway ? `${visibilityText(metar.visibility)} visibility, crosswind ${runway.max_crosswind_kt ?? 0} kt on runway ${runway.runway}.` : "";
  return summary(role, reasons, clear);
}

/** Judge one airport for a flight leaving later, on the worst weather its forecast allows around that time. */
function forecastCheck(role, briefing, aircraft, now, departure, eta) {
  const departing = role === "departure";
  const at = departing ? departure : eta;
  const [from, to] = [departing ? at : Math.max(now, at - HOUR), at + HOUR];
  const forecast = (briefing.forecast ?? []).map((part) => ({ ...part, from: Date.parse(part.from), to: Date.parse(part.to) }));
  const current = forecast.find((part) => part.from <= at && at <= part.to);
  if (!current) {
    return summary(role, [{ level: "unknown", text: forecast.length ? "The forecast does not cover this time." : "No forecast for this airport." }]);
  }
  const states = forecast.filter((part) => part.from < to && part.to > from).flatMap((part) => part.states);
  const found = new Map();
  for (const state of states) {
    const conditions = {
      airport: briefing.airport, source: briefing.source, metar: state, taf: null, atmosphere: null,
      runway_analysis: { runways: state.runway ? [state.runway] : [] },
    };
    for (const reason of judge(conditions, aircraft, now, { moment: departing ? "departure" : "arrival" })) {
      const known = found.get(reason.code);
      if (!known || SEVERITY.indexOf(reason.level) > SEVERITY.indexOf(known.level)) found.set(reason.code, reason);
    }
  }
  const reasons = [...found.values()];
  const poorNow = briefing.metar && judge(briefing, aircraft, now).some(({ level }) => level === "stop");
  if (poorNow && from - now < 2 * HOUR && !reasons.some(({ level }) => level === "stop")) {
    reasons.push({ level: "caution", text: "Outside limits now, but forecast to improve." });
  }
  const lowest = states.reduce((a, b) => ((b.visibility?.meters ?? Infinity) < (a.visibility?.meters ?? Infinity) ? b : a), states[0]);
  const clear = `${visibilityText(lowest?.visibility)} visibility forecast, runway ${lowest?.runway?.runway ?? "–"} best.`;
  // Set when the newest forecast has ended by then and an earlier, longer one was used.
  return { ...summary(role, reasons, clear), longer: current.longer ? current.issued_at : null };
}

function summary(role, reasons, clear = "") {
  let level = worst(reasons.map((reason) => reason.level));
  // Another alternate can be chosen, so a poor one never stops the flight by itself.
  if (role === "alternate" && ["stop", "unknown"].includes(level)) {
    level = "caution";
    reasons.push({ level: "caution", text: "Choose another alternate." });
  }
  reasons.sort((a, b) => SEVERITY.indexOf(b.level) - SEVERITY.indexOf(a.level));
  return { role, level, reasons: reasons.length ? reasons.map((reason) => reason.text) : [clear] };
}

/** The alternate finder has already judged this airport for its arrival time, so its answer is used as it is. */
function alternateCheck({ status, reasons, cautions, conditions, basis, runway, longer_forecast_at: longer = null }) {
  const notes = [...reasons, ...cautions].map((text) => `${text}.`);
  if (status !== "suitable") notes.push("Choose another alternate.");
  const clear = `${visibilityText(conditions?.visibility)} visibility ${basis === "forecast" ? "forecast" : "now"}, runway ${runway} usable.`;
  return { role: "alternate", level: notes.length ? "caution" : "go", reasons: notes.length ? notes : [clear], longer };
}

/** Sample reports have fixed times, so a sample flight leaves when they were made. */
function departureTime(stations, now) {
  const times = Object.values(stations).filter(({ source, metar }) => source !== "live" && metar?.observed_at)
    .map(({ metar }) => Date.parse(metar.observed_at));
  return times.length ? Math.max(...times) : now.getTime();
}

/** Can the planned flight go, leaving `delay` milliseconds from now? Missing reports give "unknown", never "go". */
export function flightCheck({ plan, aircraft, stations, now, alternate = null, delay = 0 }) {
  const start = departureTime(stations, now);
  const departure = start + delay;
  const eta = departure + plan.ete_minutes * 60000;
  const checks = [
    {
      role: "aircraft", level: plan.problems.length ? "stop" : "go",
      reasons: plan.problems.length ? plan.problems.map((text) => `${text}.`) : ["Weight, fuel and range are within limits."],
    },
    ...Object.entries(stations).map(([role, briefing]) => (role === "alternate" && alternate
      ? alternateCheck(alternate)
      : delay ? forecastCheck(role, briefing, aircraft, start, departure, eta) : stationCheck(role, briefing, aircraft, start, eta))),
  ];
  const weather = [...Object.values(stations), ...(alternate ? [alternate] : [])];
  return {
    level: worst(checks.map((check) => check.level)), checks, eta,
    sample: weather.some(({ source }) => source !== "live"),
    delayed: weather.some(({ delayed_since: since }) => Boolean(since)),
  };
}

/** The result for each possible departure. Alternates are left out: the best one changes with the time. */
export function departureOutlook({ plan, aircraft, stations: { departure, destination }, now, delays }) {
  return delays.map((delay) => {
    const { level, checks } = flightCheck({ plan, aircraft, stations: { departure, destination }, now, delay });
    return { level, longer: checks.some((check) => check.longer) };
  });
}

/** One plain sentence on when to leave. `hours` are { level, label } in time order, starting with now. */
export function departureAdvice(hours) {
  const best = ["go", "caution"].find((level) => hours.some((hour) => hour.level === level));
  if (!best) {
    return hours.some(({ level }) => level === "stop")
      ? "No good time to leave in the hours the forecasts cover."
      : "The forecasts do not cover these hours, so there is no best time to show.";
  }
  const first = hours.findIndex(({ level }) => level === best);
  const length = hours.slice(first).findIndex(({ level }) => level !== best);
  const end = length === -1 ? null : hours[first + length];
  const until = end ? ` until ${end.level === "unknown" ? "the forecast ends at " : ""}${end.label}` : "";
  const time = first ? `from ${hours[first].label}${until}` : end ? `now${until}` : "any hour shown";
  return best === "go" ? `Best time to leave: ${time}.` : `No hour is fully clear. Possible with caution: ${time}.`;
}
