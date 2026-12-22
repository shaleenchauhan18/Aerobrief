import { stationAlerts } from "./brief.js";
import { buildTafTimeline } from "./charts.js";
import { visibilityText } from "./format.js";

const HOUR = 3600 * 1000;
const OLDEST_USABLE_METAR = 3 * HOUR; // also in main.py, for alternates
const SEVERITY = ["go", "caution", "unknown", "stop"];
const worst = (levels) => SEVERITY[Math.max(0, ...levels.map((level) => SEVERITY.indexOf(level)))];

/**
 * Judge one airport for the hours the flight uses it. The facts and limits come from the brief's alerts;
 * this decides what they mean for this aircraft at this time.
 */
function stationCheck(role, briefing, aircraft, now, eta) {
  const { metar, taf, runway_analysis: analysis } = briefing;
  const reasons = [];
  const add = (level, text) => reasons.push({ level, text });
  const runway = analysis.runways.find((item) => item.best);
  const departing = role === "departure";
  const [from, to] = departing ? [now, now + HOUR] : role === "destination" ? [Math.max(now, eta - HOUR), eta + HOUR] : [eta, eta + 2 * HOUR];
  const moment = departing ? "departure" : "arrival";
  const lowVisibilityRunway = !aircraft.piston && ["CAT II", "CAT III"].includes(runway?.ils);

  for (const alert of stationAlerts(briefing, aircraft, new Date(now))) {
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
      case "storm": add("stop", `${alert.weather} at the airport now.`); break;
      case "convective": add("caution", "Storm clouds reported."); break;
      case "fog": add("caution", "High risk of fog forming."); break;
      case "icing": add(aircraft.piston ? "stop" : "caution", "High risk of airframe icing."); break;
      case "icing-moderate": if (aircraft.piston) add("caution", "Some risk of airframe icing."); break;
      case "induction-icing": add("caution", "Risk of engine intake icing."); break;
      case "density": if (aircraft.piston) add("caution", "Thin air: expect a longer take-off run."); break;
      case "forecast":
        if (alert.from < to && alert.to > from) {
          add(lowVisibilityRunway ? "caution" : "stop", `Forecast to be below CAT I limits around ${moment}.`);
        }
        break;
    }
  }
  if (metar && (!metar.visibility || !metar.wind)) add("unknown", `${metar.visibility ? "Wind" : "Visibility"} is missing from the report.`);
  const timeline = buildTafTimeline(taf, now);
  if (!departing && !timeline) add("caution", "No forecast for the arrival time.");
  else if (!departing && timeline.end < eta) add("caution", "The forecast ends before arrival.");

  let level = worst(reasons.map((reason) => reason.level));
  // Another alternate can be chosen, so a poor one never stops the flight by itself.
  if (role === "alternate" && ["stop", "unknown"].includes(level)) {
    level = "caution";
    add("caution", "Choose another alternate.");
  }
  reasons.sort((a, b) => SEVERITY.indexOf(b.level) - SEVERITY.indexOf(a.level));
  const clear = metar && runway ? `${visibilityText(metar.visibility)} visibility, crosswind ${runway.max_crosswind_kt ?? 0} kt on runway ${runway.runway}.` : "";
  return { role, level, reasons: reasons.length ? reasons.map((reason) => reason.text) : [clear] };
}

/** The alternate finder has already judged this airport for its arrival time, so its answer is used as it is. */
function alternateCheck({ status, reasons, cautions, conditions, basis, runway }) {
  const notes = [...reasons, ...cautions].map((text) => `${text}.`);
  if (status !== "suitable") notes.push("Choose another alternate.");
  const clear = `${visibilityText(conditions?.visibility)} visibility ${basis === "forecast" ? "forecast" : "now"}, runway ${runway} usable.`;
  return { role: "alternate", level: notes.length ? "caution" : "go", reasons: notes.length ? notes : [clear] };
}

/** Sample reports have fixed times, so a sample flight leaves when they were made. */
function departureTime(stations, now) {
  const times = Object.values(stations).filter(({ source, metar }) => source !== "live" && metar?.observed_at)
    .map(({ metar }) => Date.parse(metar.observed_at));
  return times.length ? Math.max(...times) : now.getTime();
}

/** Can the planned flight go, leaving now? Missing reports give "unknown", never "go". */
export function flightCheck({ plan, aircraft, stations, now, alternate = null }) {
  const start = departureTime(stations, now);
  const eta = start + plan.ete_minutes * 60000;
  const checks = [
    {
      role: "aircraft", level: plan.problems.length ? "stop" : "go",
      reasons: plan.problems.length ? plan.problems.map((text) => `${text}.`) : ["Weight, fuel and range are within limits."],
    },
    ...Object.entries(stations).map(([role, briefing]) => (role === "alternate" && alternate
      ? alternateCheck(alternate) : stationCheck(role, briefing, aircraft, start, eta))),
  ];
  const weather = [...Object.values(stations), ...(alternate ? [alternate] : [])];
  return {
    level: worst(checks.map((check) => check.level)), checks, eta,
    sample: weather.some(({ source }) => source !== "live"),
    delayed: weather.some(({ delayed_since: since }) => Boolean(since)),
  };
}
