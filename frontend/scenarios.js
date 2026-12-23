import { flightCheck } from "./check.js";
import { term } from "./glossary.js";
import { bothRange, bothTimes, durationText, el, fact, indiaTime, periodText, skyText, visibilityText, windText } from "./format.js";

const HOUR = 3600 * 1000;
const LEVELS = {
  go: ["Go", "good"], caution: ["Go with caution", "warn"], stop: ["No-go", "bad"], unknown: ["Can’t tell", "unknown"],
};

/**
 * Mark every choice with the site's own rules, so practice and the go/no-go check always agree.
 * For departure times, the right one is the earliest that can go. For alternates, it is the best ranked.
 */
export function markChoices(scenario, aircraft) {
  const { stations, plan } = scenario;
  const now = new Date(scenario.time);
  const city = (icao) => stations[icao].airport.city;
  const marked = scenario.choices.map((choice) => {
    if (choice.alternate) {
      const found = scenario.alternates.find(({ icao }) => icao === choice.alternate);
      const suitable = found.status === "suitable";
      const reasons = [...found.reasons, ...found.cautions].map((text) => `${text}.`);
      return {
        label: city(choice.alternate), result: suitable ? ["Suitable", "good"] : ["Not suitable", "bad"], usable: suitable,
        reasons: [`Arriving about ${bothTimes(found.arrival_at)}.`, ...(reasons.length ? reasons : [`${visibilityText(found.conditions.visibility)} visibility forecast.`])],
      };
    }
    const delay = choice.delay_hours * HOUR;
    const { level, checks } = flightCheck({
      plan, aircraft, now, delay,
      stations: { departure: stations[scenario.departure], destination: stations[scenario.destination], alternate: stations[scenario.alternate] },
    });
    const names = { aircraft: aircraft.name, departure: city(scenario.departure), destination: city(scenario.destination), alternate: city(scenario.alternate) };
    const reasons = checks.filter((check) => check.level !== "go").map((check) => `${names[check.role]}: ${check.reasons.join(" ")}`);
    return {
      label: delay ? `Wait until ${indiaTime(now.getTime() + delay)} IST` : `Leave now, ${indiaTime(now)} IST`,
      result: LEVELS[level], usable: ["go", "caution"].includes(level),
      reasons: reasons.length ? reasons : ["Nothing in the weather or limits stands in the way."],
    };
  });
  const best = scenario.alternates.length
    ? scenario.choices.findIndex(({ alternate }) => alternate === scenario.alternates[0].icao)
    : marked.findIndex(({ usable }) => usable);
  return marked.map(({ usable, ...choice }, index) => ({ ...choice, right: usable && index === best }));
}

function stationCard(icao, scenario) {
  const { airport, metar, taf, raw, runway_analysis: { runways } } = scenario.stations[icao];
  const role = icao === scenario.departure ? "Departure" : icao === scenario.destination ? "Destination" : scenario.alternates.length ? "Possible alternate" : "Alternate";
  const strips = [...new Set(runways.map(({ strip }) => strip))].join(", ");
  const ils = ["CAT III", "CAT II", "CAT I"].find((category) => runways.some((runway) => runway.ils === category));
  return el("article", { className: "station" },
    el("p", { className: "role", text: role }),
    el("h3", { text: airport.city }),
    el("p", { className: "muted", text: `Runways ${strips}. ` },
      ...(ils ? ["Best ", term("ils", "landing system"), `: ${ils}.`] : ["No ", term("ils", "ILS"), " listed."])),
    el("dl", { className: "now" },
      fact("Wind now", windText(metar.wind)), fact("Visibility now", visibilityText(metar.visibility)), fact("Sky now", skyText(metar))),
    el("p", { className: "role", text: "Forecast" }),
    el("ul", { className: "periods" }, ...taf.periods.map((period) => {
      const { name, weather } = periodText(period);
      const parts = [period.wind && `wind ${windText(period.wind).toLowerCase()}`, period.visibility && `visibility ${visibilityText(period.visibility)}`, weather !== "–" && weather.toLowerCase()];
      return el("li", {}, el("strong", { text: name }), ` ${bothRange(period.valid_from, period.valid_to)}: ${parts.filter(Boolean).join(", ")}`);
    })),
    el("details", { className: "coded" }, el("summary", { text: "Show the coded report" }),
      el("p", { className: "footnote", text: "Times inside the coded report are in UTC." }),
      el("pre", { className: "raw", text: `${raw.metar}\n\n${raw.taf}` })));
}

/** Run the practice page inside `root`. Scores last until the page is reloaded. */
export function initPractice(root, scenarios, fleet) {
  const picked = scenarios.map(() => null);
  const marks = scenarios.map((scenario) => markChoices(scenario, fleet.find(({ id }) => id === scenario.aircraft)));
  const button = (text, className, onClick) => {
    const node = el("button", { type: "button", className, text });
    node.addEventListener("click", onClick);
    return node;
  };

  const show = (index, focus = true) => {
    const scenario = scenarios[index];
    const aircraft = fleet.find(({ id }) => id === scenario.aircraft);
    const choices = marks[index];
    const answer = picked[index];
    const done = answer !== null;
    const right = choices.findIndex((choice) => choice.right);
    const alternates = scenario.alternates.length > 0;
    const order = [scenario.departure, scenario.destination, ...(alternates ? scenario.choices.map((choice) => choice.alternate) : [scenario.alternate])];

    const steps = el("ol", { className: "steps" }, ...scenarios.map((item, at) => {
      const step = button(String(at + 1), "step", () => show(at));
      const state = picked[at] === null ? "not answered" : marks[at][picked[at]].right ? "right" : "wrong";
      if (state !== "not answered") step.dataset.tone = state === "right" ? "good" : "bad";
      if (at === index) step.setAttribute("aria-current", "step");
      step.setAttribute("aria-label", `Scenario ${at + 1}, ${item.title}, ${state}`);
      return el("li", {}, step);
    }));

    const title = el("h2", { text: scenario.title, tabIndex: -1 });
    const situation = el("div", { className: "panel situation" },
      el("div", { className: "panel-head" }, title, el("p", { className: "note", text: `Scenario ${index + 1} of ${scenarios.length}` })),
      el("p", { className: "headline", text: scenario.story }),
      el("dl", { className: "facts" },
        fact("Aircraft", aircraft.name), fact("Time now", bothTimes(scenario.time)),
        fact("Flight time", durationText(scenario.plan.ete_minutes)), fact("Crosswind limit", `${aircraft.crosswind_limit_kt} kt`)),
      el("div", { className: "stations" }, ...order.map((icao) => stationCard(icao, scenario))));

    const options = choices.map((choice, at) => {
      const option = button(choice.label, "option", () => { picked[index] = at; show(index); });
      if (!done) return el("li", {}, option);
      option.disabled = true;
      const mark = choice.right ? "Right answer" : at === answer ? "Your answer" : "";
      if (choice.right || at === answer) option.dataset.tone = choice.right ? "good" : "bad";
      const result = el("strong", { className: "pill", text: choice.result[0] });
      result.dataset.tone = choice.result[1];
      return el("li", {}, option, el("div", { className: "why" }, result, mark && el("span", { text: mark }),
        el("p", { text: choice.reasons.join(" ") })));
    });

    const panel = el("div", { className: "panel answer" }, steps,
      el("h2", { text: alternates ? "Which is the best backup airport?" : "When is the earliest this flight can go?" }),
      el("ul", { className: "options" }, ...options));
    let verdict = null;
    if (done) {
      const correct = answer === right;
      verdict = el("p", { className: "outcome", text: correct ? "That’s right" : "Not quite", tabIndex: -1 });
      verdict.dataset.tone = correct ? "good" : "bad";
      const answered = picked.filter((pick) => pick !== null).length;
      const score = picked.filter((pick, at) => pick !== null && marks[at][pick].right).length;
      const next = picked.findIndex((pick, at) => pick === null && at > index);
      const open = next === -1 ? picked.indexOf(null) : next;
      panel.append(verdict, el("p", { className: "headline", text: scenario.lesson }),
        el("p", { className: "muted", text: open === -1 ? `Finished: ${score} of ${scenarios.length} right.` : `${score} of ${answered} right so far.` }),
        open === -1
          ? button("Start again", "button solid", () => { picked.fill(null); show(0); })
          : button("Next scenario", "button solid", () => show(open)));
    } else {
      panel.append(el("p", { className: "footnote", text: "Compare the weather now with the forecast for when the flight would leave and arrive." }));
    }
    root.replaceChildren(situation, panel);
    if (focus) {
      const target = verdict ?? title;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: verdict ? "nearest" : "center" });
    }
  };
  show(0, false);
}
