import { el } from "./format.js";

/** Plain-language meanings. The category figures repeat the README's weather thresholds in rounded kilometres. */
export const TERMS = {
  metar: ["METAR", "A short coded report of the weather at an airport right now. Most airports send one every half hour or hour."],
  taf: ["TAF", "A coded forecast for the area around one airport, covering the next 9 to 30 hours."],
  vfr: ["VFR: visual flight rules", "Clear weather. Visibility is over 8 km and any cloud layer is above 3,000 ft, so pilots can fly by looking outside."],
  mvfr: ["MVFR: marginal VFR", "Fair weather. Visibility is about 5 to 8 km, or the cloud is between 1,000 and 3,000 ft. Flying by sight is possible, with care."],
  ifr: ["IFR: instrument flight rules", "Poor weather. Visibility is under about 5 km, or the cloud is below 1,000 ft, so pilots rely on their instruments."],
  lifr: ["LIFR: low IFR", "Very poor weather. Visibility is under about 1.6 km, or the cloud is below 500 ft. Landing may not be possible."],
  ils: ["ILS: instrument landing system", "Radio beams that guide an aircraft down to the runway when pilots cannot see it. CAT I is the basic level. CAT II and CAT III work in thicker fog, with a suitable aircraft and a trained crew."],
  minima: ["CAT I minima", "The lowest visibility and cloud height in which a basic instrument landing is allowed. Below them, the runway, aircraft and crew must all be approved for more."],
  rvr: ["RVR: runway visual range", "How far a pilot can see along the runway, measured beside it. It is usually reported only in fog or other poor visibility."],
  ceiling: ["Cloud and ceiling", "Cloud heights are measured above the airport. The ceiling is the lowest layer that covers more than half of the sky."],
  dewpoint: ["Dew point", "The temperature at which the air can hold no more moisture. When it is close to the air temperature, fog or low cloud becomes likely."],
  qnh: ["QNH", "The air pressure pilots set on the altimeter so that it shows height above sea level. It changes with the weather."],
  truewind: ["True direction", "Measured from the geographic North Pole. Weather reports give wind this way, as the direction it blows from."],
  magnetic: ["Magnetic direction", "Measured from magnetic north, where a compass points. Runways are numbered by it, so runway 27 points roughly 270°, or west."],
  headwind: ["Headwind and tailwind", "A headwind blows against the aircraft and shortens its take-off and landing. A tailwind blows from behind and makes them longer."],
  crosswind: ["Crosswind", "The part of the wind that blows across the runway. It pushes the aircraft sideways, so each aircraft has a limit."],
  pressurealt: ["Pressure altitude", "The airport's height corrected for today's air pressure. Low pressure makes the airport act as if it were higher."],
  densityalt: ["Density altitude", "The height the air feels like to the aircraft. Hot, thin air raises it, which means a longer take-off run and a weaker climb."],
  nm: ["NM: nautical mile", "The distance unit used in flying. 1 NM is 1.852 km. A speed of 1 NM per hour is 1 knot, written kt."],
  alternate: ["Alternate", "A backup airport to fly to if landing at the destination is not possible. The flight carries enough fuel to reach it."],
  blockfuel: ["Block fuel", "All the fuel on board when the aircraft leaves its parking stand, including the reserves."],
  contingency: ["Contingency fuel", "A little extra for surprises on the way, such as stronger winds or a longer route."],
  reserve: ["Final reserve", "Fuel for circling before landing that should still be in the tanks at the end. Pilots plan never to use it."],
  tod: ["Top of descent", "The point where the aircraft should leave its cruising height to arrive at the lower height smoothly."],
  tas: ["TAS: true airspeed", "The aircraft's real speed through the air. In thin, high air it is much faster than the speed on the instrument. Adding OAT, the outside air temperature, makes it more accurate."],
  ias: ["IAS: indicated airspeed", "The speed shown on the pilot's instrument. It matches the real speed only near sea level."],
  windcorrection: ["Wind correction", "How far to point the nose into the wind so that the aircraft stays on its course instead of drifting."],
};

/** A word that opens its meaning. Never place one inside a button, link or form label. */
export function term(key, text) {
  const button = el("button", { type: "button", className: "term", text });
  button.dataset.term = key;
  button.setAttribute("aria-haspopup", "dialog");
  return button;
}

const inside = (home, key) => home?.querySelector(`.term[data-term="${key}"]`);

/** Run a render that may replace the focused word, then put the focus back on its new copy. */
export function keepTermFocus(render) {
  const active = document.activeElement;
  const key = active?.dataset.term;
  const home = key && active.closest("[id]");
  render();
  if (key && !active.isConnected) inside(home, key)?.focus({ preventScroll: true });
}

/** Where to put a note of this size: under the word, or above it if only that fits, and always on screen. */
export function notePlace(word, note, view, gap = 8, edge = 12) {
  const left = Math.max(edge, Math.min(word.left, view.width - note.width - edge));
  const above = word.top - gap - note.height;
  const fitsBelow = word.bottom + gap + note.height <= view.height - edge;
  return { left, top: fitsBelow || above < edge ? word.bottom + gap : above };
}

/** One shared note for every `.term` button, including those added later. */
export function initGlossary() {
  const title = el("strong", { id: "meaning-title" });
  const text = el("p", { id: "meaning-text" });
  const close = el("button", { type: "button", className: "button small", text: "Close" });
  const note = el("div", { id: "meaning", className: "meaning-note" }, title, text, close);
  note.setAttribute("popover", "auto");
  note.setAttribute("role", "dialog");
  note.setAttribute("aria-labelledby", title.id);
  note.setAttribute("aria-describedby", text.id);
  document.body.append(note);
  for (const button of document.querySelectorAll(".term")) button.setAttribute("aria-haspopup", "dialog");

  let word = null;
  let home = null;
  let pressed = null;
  const isOpen = () => note.matches(":popover-open");
  const place = () => {
    if (!isOpen() || !word.isConnected) return;
    const { left, top } = notePlace(word.getBoundingClientRect(), note.getBoundingClientRect(),
      { width: document.documentElement.clientWidth, height: innerHeight });
    // Page coordinates, so that the note scrolls with its word.
    note.style.left = `${left + scrollX}px`;
    note.style.top = `${top + scrollY}px`;
  };

  // Pressing outside closes the note before the click arrives, so a second press on its word must not reopen it.
  document.addEventListener("pointerdown", (event) => {
    pressed = isOpen() ? event.target.closest?.(".term") : null;
  }, true);
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.(".term");
    if (!button) return;
    const again = event.detail && pressed === button && button === word;
    pressed = null;
    if (again) return;
    [title.textContent, text.textContent] = TERMS[button.dataset.term];
    word = button;
    home = button.closest("[id]");
    button.focus({ preventScroll: true });
    note.showPopover();
    place();
    close.focus({ preventScroll: true });
  });
  close.addEventListener("click", () => note.hidePopover());
  // Closing returns the focus to the word, and Tab then moves on from there.
  note.addEventListener("keydown", (event) => { if (event.key === "Tab") note.hidePopover(); });
  note.addEventListener("toggle", (event) => {
    // A weather refresh may have replaced the word while the note was open.
    if (event.newState === "closed" && !word.isConnected && [document.body, close].includes(document.activeElement)) {
      inside(home, word.dataset.term)?.focus({ preventScroll: true });
    }
  });
  addEventListener("resize", place);
  addEventListener("popstate", () => { if (isOpen()) note.hidePopover(); });
}
