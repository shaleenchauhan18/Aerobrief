const NS = "http://www.w3.org/2000/svg";
const CENTRE = 200;

function shape(tag, attributes = {}, text) {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const point = (degrees, radius) => {
  const angle = (degrees * Math.PI) / 180;
  return [CENTRE + radius * Math.sin(angle), CENTRE - radius * Math.cos(angle)];
};

export const degrees = (value) => String(Math.round(value) % 360 || 360).padStart(3, "0") + "°";

export class WindRose {
  constructor(container) {
    this.svg = shape("svg", { viewBox: "0 0 400 400", role: "img" });
    this.readout = document.createElement("dl");
    this.readout.className = "rose-readout";
    this.angles = { runway: 0, wind: 0 };
    this.drawCompass();
    this.runway = this.drawRunway();
    this.wind = this.drawWind();
    container.replaceChildren(this.svg, this.readout);
  }

  drawCompass() {
    this.svg.append(shape("circle", { cx: 200, cy: 200, r: 190, class: "rose-ring" }));
    for (let bearing = 0; bearing < 360; bearing += 10) {
      const major = bearing % 30 === 0;
      const [x1, y1] = point(bearing, 190);
      const [x2, y2] = point(bearing, major ? 178 : 184);
      this.svg.append(shape("line", { x1, y1, x2, y2, class: "rose-tick" }));
      if (!major) continue;
      const [x, y] = point(bearing, 164);
      const cardinal = { 0: "N", 90: "E", 180: "S", 270: "W" }[bearing];
      this.svg.append(shape("text", {
        x, y, class: `rose-label ${cardinal ? "rose-cardinal" : ""}`,
      }, cardinal ?? String(bearing / 10).padStart(2, "0")));
    }
  }

  drawRunway() {
    const group = shape("g", { class: "rose-turn" });
    const near = shape("text", { x: 200, y: 302, class: "rose-paint" });
    const far = shape("text", { x: 200, y: 98, class: "rose-paint", transform: "rotate(180 200 93.5)" });
    group.append(
      shape("rect", { x: 182, y: 82, width: 36, height: 236, class: "rose-strip" }),
      shape("line", { x1: 200, y1: 116, x2: 200, y2: 284, class: "rose-centre" }),
      near, far,
    );
    this.svg.append(group);
    return { group, near, far };
  }

  drawWind() {
    const group = shape("g", { class: "rose-turn" });
    const flow = shape("g", { class: "rose-flow" });
    flow.append(shape("path", { d: "M200 58V136M186 118L200 138L214 118", class: "rose-wind" }));
    group.append(flow);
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
    const verdict = peak == null ? "Wind not reported"
      : `${load > 1 ? "Above" : load > 0.75 ? "Close to" : "Within"} demonstrated limit`;
    const rows = [
      [`Runway ${runway.runway}`, `${degrees(runway.heading_magnetic)} magnetic`],
      ["Wind (magnetic)", windText],
      [tail ? "Tailwind" : "Headwind", known ? `${Math.abs(runway.headwind_kt)} kt` : "–"],
      ["Crosswind", known
        ? `${runway.crosswind_kt} kt${runway.crosswind_from ? ` from the ${runway.crosswind_from}` : ""}`
        : wind ? `Up to ${peak} kt` : "–"],
    ];
    this.readout.className = "rose-readout facts";
    this.readout.replaceChildren(...rows.map(([term, value]) => {
      const row = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = term;
      dd.textContent = value;
      row.append(dt, dd);
      return row;
    }));

    const row = document.createElement("div");
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    const gauge = document.createElement("div");
    const fill = document.createElement("i");
    const detail = document.createElement("small");
    dt.textContent = `${aircraft.name} crosswind`;
    dd.dataset.tone = tone;
    dd.textContent = verdict;
    gauge.className = "gauge";
    fill.style.width = `${Math.min(100, load * 100)}%`;
    gauge.append(fill);
    detail.textContent = `${peak ?? "–"} of ${limit} kt${wind?.gust_kt ? ", including gusts" : ""}`;
    dd.append(gauge, detail);
    row.append(dt, dd);
    this.readout.append(row);
  }
}
