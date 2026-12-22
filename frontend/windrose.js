const NS = "http://www.w3.org/2000/svg";
const CENTRE = 200;

export function shape(tag, attributes = {}, text) {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const point = (degrees, radius) => {
  const angle = (degrees * Math.PI) / 180;
  return [CENTRE + radius * Math.sin(angle), CENTRE - radius * Math.cos(angle)];
};

/** Circular arc between two bearings, measured clockwise from the top. */
export function arcPath(cx, cy, radius, from, to) {
  const at = (bearing) => {
    const angle = (bearing * Math.PI) / 180;
    return `${(cx + radius * Math.sin(angle)).toFixed(2)} ${(cy - radius * Math.cos(angle)).toFixed(2)}`;
  };
  return `M${at(from)}A${radius} ${radius} 0 ${to - from > 180 ? 1 : 0} 1 ${at(to)}`;
}

export const degrees = (value) => String(Math.round(value) % 360 || 360).padStart(3, "0") + "°";

export class WindRose {
  constructor(container) {
    this.svg = shape("svg", { viewBox: "0 0 400 400", role: "img" });
    this.readout = document.createElement("dl");
    this.readout.className = "rose-readout";
    this.angles = { runway: 0, wind: 0 };
    this.drawCompass();
    this.wind = this.drawWind();
    this.runway = this.drawRunway();
    container.replaceChildren(this.svg, this.readout);
  }

  drawCompass() {
    this.svg.append(shape("circle", { cx: 200, cy: 200, r: 160, class: "rose-disc" }));
    for (let bearing = 0; bearing < 360; bearing += 10) {
      const major = bearing % 30 === 0;
      const [x1, y1] = point(bearing, 168);
      const [x2, y2] = point(bearing, major ? 156 : 162);
      this.svg.append(shape("line", { x1, y1, x2, y2, class: `rose-tick ${major ? "major" : ""}` }));
      if (!major) continue;
      const [x, y] = point(bearing, 185);
      const cardinal = { 0: "N", 90: "E", 180: "S", 270: "W" }[bearing];
      this.svg.append(shape("text", {
        x, y, class: `rose-label ${cardinal ? "rose-cardinal" : ""}`,
      }, cardinal ?? String(bearing / 10).padStart(2, "0")));
    }
  }

  drawRunway() {
    const group = shape("g", { class: "rose-turn" });
    const end = (transform) => {
      const half = shape("g", transform ? { transform } : {});
      for (const x of [181, 187, 193, 207, 213, 219]) {
        half.append(shape("line", { x1: x, y1: 332, x2: x, y2: 312, class: "rose-mark" }));
      }
      for (const x of [186, 214]) half.append(shape("line", { x1: x, y1: 272, x2: x, y2: 254, class: "rose-mark", "stroke-width": 6 }));
      const label = shape("text", { x: 200, y: 302, class: "rose-paint" });
      half.append(label);
      group.append(half);
      return label;
    };
    group.append(
      shape("rect", { x: 172, y: 60, width: 56, height: 280, class: "rose-strip" }),
      shape("path", { d: "M176 62V338M224 62V338", class: "rose-edge" }),
      shape("line", { x1: 200, y1: 124, x2: 200, y2: 280, class: "rose-centre" }),
    );
    const near = end();
    const far = end("rotate(180 200 200)");
    this.svg.append(group);
    return { group, near, far };
  }

  /** Streams cross the disc in the direction the wind blows; the pointer marks where it comes from. */
  drawWind() {
    const group = shape("g", { class: "rose-turn" });
    for (const offset of [-120, -80, -40, 0, 40, 80, 120]) {
      const reach = Math.sqrt(150 ** 2 - offset ** 2);
      const stream = shape("line", {
        x1: CENTRE + offset, y1: CENTRE - reach, x2: CENTRE + offset, y2: CENTRE + reach, class: "rose-stream",
      });
      stream.style.animationDelay = `${-Math.abs(offset * 7) % 1700}ms`;
      group.append(stream);
    }
    group.append(shape("path", { d: "M186 26H214L200 56Z", class: "rose-pointer" }));
    this.svg.append(group);
    return group;
  }

  turn(key, node, target) {
    const current = this.angles[key];
    this.angles[key] = current + ((((target - current) % 360) + 540) % 360) - 180;
    node.style.transform = `rotate(${this.angles[key]}deg)`;
  }

  update({ runway, wind, variation, aircraft }) {
    const [first, second] = runway.strip.split("/");
    this.runway.near.textContent = runway.runway;
    this.runway.far.textContent = runway.runway === first ? second : first;
    this.turn("runway", this.runway.group, runway.heading_magnetic);

    const directional = wind?.direction_deg != null;
    this.wind.style.display = directional ? "" : "none";
    let windText = "Not reported";
    if (directional) {
      const magnetic = (wind.direction_deg - variation + 360) % 360;
      this.turn("wind", this.wind, magnetic);
      windText = `${degrees(magnetic)} at ${wind.speed_kt} kt`;
    } else if (wind) {
      windText = wind.calm ? "Calm" : `Variable at ${wind.speed_kt} kt`;
    }
    if (wind?.gust_kt) windText += `, gusting ${wind.gust_kt}`;
    this.svg.setAttribute(
      "aria-label",
      `Runway ${runway.runway}, magnetic heading ${degrees(runway.heading_magnetic)}. Wind ${windText}, magnetic.`,
    );
    this.updateReadout(runway, wind, windText, aircraft);
  }

  updateReadout(runway, wind, windText, aircraft) {
    const known = runway.headwind_kt != null;
    const tail = known && runway.headwind_kt < 0;
    const limit = aircraft.crosswind_limit_kt;
    const peak = runway.max_crosswind_kt;
    const load = peak == null ? 0 : peak / limit;
    const tone = peak == null ? "unknown" : load > 1 ? "bad" : load > 0.75 ? "warn" : "good";
    const verdict = peak == null ? aircraft.name
      : `${aircraft.name}, ${load > 1 ? "exceeded" : load > 0.75 ? "close to limit" : "within limit"}`;
    const item = (term, value, detail) => {
      const row = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      const small = document.createElement("small");
      dt.textContent = term;
      dd.textContent = value;
      small.textContent = detail;
      dd.append(small);
      row.append(dt, dd);
      return row;
    };
    const margin = item("Crosswind limit", `${limit} kt`, verdict);
    margin.querySelector("dd").dataset.tone = tone;
    const bar = document.createElement("span");
    bar.className = `bar${load > 1 ? " over" : ""}`;
    bar.setAttribute("aria-hidden", "true");
    bar.append(document.createElement("i"));
    bar.firstChild.style.width = `${Math.min(100, load * 100)}%`;
    margin.append(bar);
    this.readout.replaceChildren(
      item(tail ? "Tailwind" : "Headwind", known ? `${Math.abs(runway.headwind_kt)} kt` : "–",
        `Runway ${runway.runway}, ${degrees(runway.heading_magnetic)} magnetic`),
      item("Crosswind", known ? `${runway.crosswind_kt} kt` : wind ? `Up to ${peak} kt` : "–",
        known && runway.crosswind_from ? `From the ${runway.crosswind_from}${wind.gust_kt ? `, ${peak} kt in gusts` : ""}` : windText),
      margin,
    );
  }
}
