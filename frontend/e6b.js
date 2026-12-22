const RAD = Math.PI / 180;
const FEET_PER_NM = 6076.115;
const SEA_LEVEL_SOUND_KT = 661.4786;

export function topOfDescent({ cruise, target, groundSpeed, angle }) {
  if (cruise <= target) throw new Error("Cruise altitude must be above the target altitude");
  if (groundSpeed <= 0) throw new Error("Ground speed must be above zero");
  if (angle <= 0 || angle > 10) throw new Error("Descent angle must be between 0 and 10°");
  const distance = (cruise - target) / (Math.tan(angle * RAD) * FEET_PER_NM);
  const minutes = (distance / groundSpeed) * 60;
  return { distance, minutes, rate: (cruise - target) / minutes };
}

export function trueAirspeed({ ias, altitude, oat = null }) {
  if (ias <= 0 || ias > 500) throw new Error("IAS must be between 0 and 500 kt");
  if (altitude < -2000 || altitude > 60000) throw new Error("Altitude must be between -2,000 and 60,000 ft");
  if (oat != null && (oat < -100 || oat > 60)) throw new Error("OAT must be between -100 and 60°C");
  const tropopause = 36089.24;
  const isaKelvin = 288.15 - 0.0019812 * Math.min(altitude, tropopause);
  const pressureRatio = altitude <= tropopause
    ? (isaKelvin / 288.15) ** 5.25588
    : 0.223361 * Math.exp((tropopause - altitude) / 20805.8);
  const kelvin = oat == null ? isaKelvin : oat + 273.15;
  const impact = (1 + 0.2 * (ias / SEA_LEVEL_SOUND_KT) ** 2) ** 3.5 - 1;
  const mach = Math.sqrt(5 * ((impact / pressureRatio + 1) ** (2 / 7) - 1));
  if (mach >= 1) throw new Error("That speed and altitude would be supersonic");
  return { tas: mach * SEA_LEVEL_SOUND_KT * Math.sqrt(kelvin / 288.15), mach, oat: kelvin - 273.15 };
}

export function windCorrection({ course, tas, windDirection, windSpeed }) {
  if ([course, windDirection].some((value) => value < 0 || value > 360)) throw new Error("Directions must be between 0 and 360°");
  if (tas <= 0) throw new Error("TAS must be above zero");
  if (windSpeed < 0) throw new Error("Wind speed cannot be negative");
  const angle = (windDirection - course) * RAD;
  const ratio = (windSpeed / tas) * Math.sin(angle);
  if (Math.abs(ratio) > 1) throw new Error("The crosswind is too strong to hold this course");
  const correction = Math.asin(ratio);
  const groundSpeed = tas * Math.cos(correction) - windSpeed * Math.cos(angle);
  if (groundSpeed <= 0) throw new Error("The headwind is too strong to make progress");
  return { correction: correction / RAD, heading: (course + correction / RAD + 360) % 360, groundSpeed };
}

const heading = (value) => String(Math.round(value) % 360 || 360).padStart(3, "0") + "°";
const round = (value) => Math.round(value).toLocaleString("en-IN");

const CALCULATORS = {
  tod: {
    compute: topOfDescent,
    show: (r) => [`${r.distance.toFixed(1)} NM before target`, `${round(r.rate)} ft/min for ${r.minutes.toFixed(1)} min`],
  },
  tas: {
    compute: trueAirspeed,
    show: (r) => [`${round(r.tas)} kt TAS`, `Mach ${r.mach.toFixed(2)} at ${r.oat.toFixed(0)}°C`],
  },
  wca: {
    compute: windCorrection,
    show: (r) => {
      const angle = Math.abs(r.correction).toFixed(1);
      const side = angle === "0.0" ? "" : r.correction > 0 ? " right" : " left";
      return [`${angle}°${side}, heading ${heading(r.heading)}`, `Ground speed ${round(r.groundSpeed)} kt`];
    },
  },
};

export function initE6B(root) {
  for (const form of root.querySelectorAll("form[data-calculator]")) {
    const { compute, show } = CALCULATORS[form.dataset.calculator];
    const output = form.querySelector("output");
    const update = () => {
      const main = document.createElement("strong");
      const detail = document.createElement("span");
      try {
        const values = {};
        for (const input of form.querySelectorAll("input")) {
          if (input.value === "" && !input.validity.badInput && !input.required) continue;
          if (input.value === "") throw new Error("Fill in every required field");
          values[input.name] = Number(input.value);
        }
        [main.textContent, detail.textContent] = show(compute(values));
        delete output.dataset.tone;
      } catch (error) {
        main.textContent = "–";
        detail.textContent = error.message;
        output.dataset.tone = "bad";
      }
      output.replaceChildren(main, detail);
    };
    form.addEventListener("input", update);
    form.addEventListener("submit", (event) => event.preventDefault());
    update();
  }
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !root.open) return;
    root.open = false;
    root.querySelector("summary").focus();
  });
}
