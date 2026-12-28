import { bothDayTimes, bothRange, bothTimes, indiaTime, visibilityText } from "./format.js";

const charts = {};
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const FUEL_LABELS = {
  trip: "Trip", contingency: "Contingency", alternate: "Alternate",
  final_reserve: "Final reserve", taxi: "Taxi",
};

const HOUR = 3600 * 1000;
export const MINIMA = { ifr: { visibility: 4800, ceiling: 1000 }, cat1: { visibility: 800, ceiling: 200 } };
const EMPTY = { visibility: null, ceiling: null, speed: null, gust: null };

const known = (values) => values.filter((value) => value != null);
const lowest = (...values) => (known(values).length ? Math.min(...known(values)) : null);
const highest = (...values) => (known(values).length ? Math.max(...known(values)) : null);

/** Apply a TAF group, keeping earlier values for anything the group does not mention. */
function applyGroup(base, period) {
  const next = { ...base };
  if (period.visibility) next.visibility = Math.min(period.visibility.meters, 10000);
  if (period.clouds.length || period.sky_clear) next.ceiling = period.ceiling_ft_agl;
  if (period.wind) {
    next.speed = period.wind.speed_kt;
    next.gust = period.wind.gust_kt;
  }
  return next;
}

const worstOf = (a, b) => ({
  visibility: lowest(a.visibility, b.visibility),
  ceiling: lowest(a.ceiling, b.ceiling),
  speed: highest(a.speed, b.speed),
  gust: highest(a.gust, b.gust),
});

function minimaLevel({ visibility, ceiling }) {
  const below = ({ visibility: v, ceiling: c }) =>
    (visibility != null && visibility < v) || (ceiling != null && ceiling < c);
  return below(MINIMA.cat1) ? "cat1" : below(MINIMA.ifr) ? "ifr" : null;
}

/**
 * Turn decoded TAF groups into a time series covering up to 24 hours.
 * While a BECMG change is under way the worse of the old and new values is used.
 */
export function buildTafTimeline(taf, now = Date.now()) {
  const validFrom = Date.parse(taf?.valid_from);
  const validTo = Date.parse(taf?.valid_to);
  if (!taf?.periods.length || !(validTo > validFrom)) return null;
  const inside = now >= validFrom && now < validTo;
  const start = inside ? Math.floor(now / HOUR) * HOUR : validFrom;
  const end = Math.min(start + 24 * HOUR, validTo);

  const groups = taf.periods.map((period) => ({
    period, from: Date.parse(period.valid_from), to: Date.parse(period.valid_to),
    temporary: period.change === "TEMPO" || period.change.startsWith("PROB"),
  }));

  const stateAt = (time) => {
    let prevailing = EMPTY;
    let temporary = null;
    for (const { period, from, to, temporary: isTemporary } of groups) {
      if (time < from) continue;
      if (isTemporary) {
        if (time < to) {
          const overlay = applyGroup(EMPTY, period);
          temporary = temporary ? worstOf(temporary, overlay) : overlay;
        }
      } else {
        const next = applyGroup(prevailing, period);
        prevailing = period.change === "BECMG" && time < to ? worstOf(prevailing, next) : next;
      }
    }
    return { prevailing, temporary, level: minimaLevel(temporary ? worstOf(prevailing, temporary) : prevailing) };
  };

  const times = new Set([start, end]);
  for (let time = start; time < end; time += HOUR / 2) times.add(time);
  for (const { from, to } of groups) for (const time of [from, to]) if (time > start && time < end) times.add(time);
  const points = [...times].sort((a, b) => a - b).map((time) => ({ time, ...stateAt(Math.min(time, end - 1)) }));

  const periods = [];
  points.slice(0, -1).forEach(({ time, level }, index) => {
    const until = points[index + 1].time;
    const last = periods.at(-1);
    if (!level) return;
    if (last?.level === level && last.to === time) last.to = until;
    else periods.push({ level, from: time, to: until });
  });
  return { start, end, points, periods };
}

/** One bar per hour: the prevailing wind, and the highest value once gusts and temporary changes are included. */
export function hourlyWind({ start, end, points }) {
  const hours = [];
  for (let from = start; from < end; from += HOUR) {
    const to = Math.min(from + HOUR, end);
    // The state at the start of the hour also counts, and is always one of the points.
    const inside = points.filter((point) => point.time >= from && point.time < to);
    const speed = highest(...inside.map((point) => point.prevailing.speed));
    const peak = highest(...inside.flatMap(({ prevailing, temporary }) =>
      [prevailing.speed, prevailing.gust, temporary?.speed, temporary?.gust]));
    hours.push({ from, to, speed, peak });
  }
  return hours;
}

/** The worst visibility in each of up to eight equal blocks, including temporary changes. */
export function visibilityBlocks({ start, end, points }) {
  const step = Math.ceil((end - start) / HOUR / 8) * HOUR;
  const blocks = [];
  for (let from = start; from < end; from += step) {
    const inside = points.filter((point) => point.time >= from && point.time < Math.min(from + step, end));
    blocks.push({ from, meters: lowest(...inside.flatMap(({ prevailing, temporary }) => [prevailing.visibility, temporary?.visibility])) });
  }
  return blocks;
}

/** A longer time than this between two reports is shown as a gap. Airports report every 30 or 60 minutes. */
const REPORT_GAP = 1.25 * HOUR;

/** Past reports as chart data. Missing reports and values stay missing: the line breaks and the hour has no bar. */
export function buildHistory(history) {
  const start = Date.parse(history.from);
  const end = (Math.floor(Date.parse(history.to) / HOUR) + 1) * HOUR;
  const reports = history.observations.map(({ observed_at, wind, visibility }) => ({ time: Date.parse(observed_at), wind, visibility }));
  const visibility = [];
  let gaps = !reports.length || reports[0].time - start > REPORT_GAP || Date.parse(history.to) - reports.at(-1).time > REPORT_GAP;
  reports.forEach((report, index) => {
    const before = reports[index - 1]?.time;
    if (report.time - before > REPORT_GAP) {
      visibility.push({ x: (before + report.time) / 2, y: null });
      gaps = true;
    }
    visibility.push({ x: report.time, y: report.visibility ? Math.min(report.visibility.meters, 10000) : null });
  });
  const hours = [];
  for (let from = start; from < end; from += HOUR) {
    const winds = reports.filter(({ time }) => time >= from && time < from + HOUR).map(({ wind }) => wind);
    const speed = highest(...winds.map((wind) => wind?.speed_kt));
    hours.push({ from, to: from + HOUR, speed, peak: highest(speed, ...winds.map((wind) => wind?.gust_kt)) });
  }
  return { start, end, visibility, hours, gaps };
}

/** What changed, in plain words. */
export function historySummary({ observations }) {
  if (!observations.length) return "No report was received from this airport in the last 12 hours.";
  const seen = observations.filter(({ visibility }) => visibility);
  const metres = ({ visibility }) => Math.min(visibility.meters, 10000);
  const parts = [];
  if (seen.length === 1) parts.push(`Visibility was ${visibilityText(seen[0].visibility)} in the only report, at ${bothTimes(seen[0].observed_at)}.`);
  else if (seen.length) {
    const [first, last] = [seen[0], seen.at(-1)];
    const low = seen.reduce((worst, report) => (metres(report) < metres(worst) ? report : worst));
    const steady = seen.every((report) => metres(report) === metres(first));
    const change = metres(last) - metres(first);
    parts.push(steady ? `Visibility stayed at ${visibilityText(first.visibility)}.`
      : change ? `Visibility ${change > 0 ? "rose" : "fell"} from ${visibilityText(first.visibility)} to ${visibilityText(last.visibility)}.`
        : `Visibility changed, but is back at ${visibilityText(last.visibility)}.`);
    if (!steady) parts.push(`The lowest was ${visibilityText(low.visibility)} at ${bothTimes(low.observed_at)}.`);
  } else parts.push("No visibility was reported.");
  const peak = highest(...observations.flatMap(({ wind }) => [wind?.speed_kt, wind?.gust_kt]));
  if (peak != null) parts.push(`The strongest wind, including gusts, was ${peak} kt.`);
  return parts.join(" ");
}

function draw(id, config) {
  const box = document.getElementById(`${id}-box`);
  box.hidden = !window.Chart || !config;
  charts[id]?.destroy();
  delete charts[id];
  if (!box.hidden) charts[id] = new window.Chart(document.getElementById(id), config);
}

function baseOptions(title, unit, legend) {
  const muted = token("--muted");
  const font = { family: token("--sans"), size: 13 };
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: still ? false : { duration: 300 },
    interaction: { mode: "index", axis: "y", intersect: false },
    plugins: {
      title: { display: true, text: title, align: "start", color: token("--ink"), font: { ...font, size: 15, weight: 600 }, padding: { bottom: 4 } },
      legend: { display: legend, position: "top", align: "start", labels: { color: muted, font, boxWidth: 10, boxHeight: 10 } },
      tooltip: {
        backgroundColor: token("--pop"), titleColor: token("--ink"), bodyColor: token("--ink"), borderColor: token("--edge"), borderWidth: 1,
        padding: 12, cornerRadius: 4, boxPadding: 6, usePointStyle: true, titleFont: { ...font, weight: 500 }, bodyFont: font,
        callbacks: { label: (item) => `${item.dataset.label}: ${item.formattedValue} ${unit}` },
      },
    },
    scales: {
      x: {
        grid: { color: (c) => (c.tick?.value === 0 ? muted : token("--grid")) },
        border: { display: false }, ticks: { color: muted, font, maxTicksLimit: 7 },
      },
      y: { grid: { display: false }, border: { display: false }, ticks: { color: muted, font, autoSkip: false } },
    },
  };
}

/** A temporary value is carried to the end of its interval so the stepped line spans the whole period. */
function series(points, pick) {
  return points.map((point, index) => ({
    x: point.time,
    y: pick(point) ?? (index ? pick(points[index - 1]) : null) ?? null,
  }));
}

function line(label, data, color, dashed = false) {
  return {
    label, data, borderColor: color, backgroundColor: color, borderWidth: 2.5, borderDash: dashed ? [5, 4] : [],
    stepped: "before", pointRadius: 0, pointHoverRadius: 4, pointHitRadius: 10, spanGaps: false,
  };
}

/** Fill that fades towards the axis, recomputed when the chart is resized. */
const fade = (from, to) => ({ chart }) => {
  if (!chart.chartArea) return from;
  const gradient = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
  gradient.addColorStop(0, from);
  gradient.addColorStop(1, to);
  return gradient;
};

const minimaBands = (periods) => ({
  id: "minimaBands",
  beforeDatasetsDraw({ ctx, chartArea, scales }) {
    ctx.save();
    for (const { level, from, to } of periods) {
      const left = scales.x.getPixelForValue(from);
      ctx.fillStyle = token(level === "cat1" ? "--band-cat1" : "--band-ifr");
      ctx.fillRect(left, chartArea.top, scales.x.getPixelForValue(to) - left, chartArea.height);
    }
    ctx.restore();
  },
});

const minimaLines = {
  id: "minimaLines",
  afterDatasetsDraw({ ctx, chartArea, scales }) {
    ctx.save();
    ctx.strokeStyle = token("--muted");
    ctx.fillStyle = token("--muted");
    ctx.font = `11px ${token("--sans")}`;
    ctx.setLineDash([2, 3]);
    for (const [label, value] of [["IFR 4,800 m", MINIMA.ifr.visibility], ["CAT I 800 m", MINIMA.cat1.visibility]]) {
      const y = scales.y.getPixelForValue(value);
      ctx.beginPath();
      ctx.moveTo(chartArea.left, y);
      ctx.lineTo(chartArea.right, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(label, chartArea.right - 4, y - 2);
    }
    ctx.restore();
  },
};

function trendOptions(title, unit, timeline, yMax) {
  const options = baseOptions(title, unit, true);
  const { x, y } = options.scales;
  Object.assign(options.plugins.legend.labels, {
    usePointStyle: true, pointStyle: "line", pointStyleWidth: 28,
    generateLabels: (chart) => window.Chart.defaults.plugins.legend.labels.generateLabels(chart)
      .map((item) => {
        const { borderDash, borderColor } = chart.data.datasets[item.datasetIndex];
        return borderColor ? { ...item, lineDash: borderDash, strokeStyle: borderColor } : { ...item, lineWidth: 0 };
      }),
  });
  options.interaction = { mode: "index", intersect: false };
  options.plugins.tooltip.callbacks.title = ([item]) =>
    item && bothDayTimes(item.parsed.x);
  options.scales = {
    x: {
      ...y, type: "linear", offset: false, grid: { display: false, offset: false }, min: timeline.start, max: timeline.end,
      afterBuildTicks: (axis) => {
        const ticks = [];
        for (let t = Math.ceil(timeline.start / (3 * HOUR)) * 3 * HOUR; t <= timeline.end; t += 3 * HOUR) ticks.push({ value: t });
        axis.ticks = ticks;
      },
      ticks: { ...y.ticks, maxRotation: 0, callback: (value) => indiaTime(value) },
      title: { display: true, text: "Indian time", color: y.ticks.color, font: y.ticks.font },
    },
    y: { ...x, beginAtZero: true, ...yMax },
  };
  return options;
}

export function drawTafCharts(timeline) {
  const points = timeline?.points ?? [];
  const has = (pick) => points.some((point) => pick(point) != null);
  const first = token("--series-1");

  const visibility = (p) => p.prevailing.visibility;
  const temporaryVisibility = (p) => p.temporary?.visibility;
  draw("taf-visibility-chart", has(visibility) || has(temporaryVisibility) ? {
    type: "line",
    data: {
      datasets: [
        { ...line("Visibility", series(points, visibility), first), fill: "origin", backgroundColor: fade(token("--fill-1"), "transparent") },
        ...(has(temporaryVisibility) ? [line("Temporary visibility", series(points, temporaryVisibility), first, true)] : []),
      ],
    },
    options: trendOptions("Visibility (m), capped at 10,000", "m", timeline, { max: 10000 }),
    plugins: [minimaBands(timeline.periods), minimaLines],
  } : null);

  drawWind("taf-wind-chart", "Wind by hour (kt)", timeline, timeline ? hourlyWind(timeline) : [], "Peak, with gusts and temporary changes", timeline?.periods);
}

/** `history` comes from buildHistory, or is null to clear the charts. */
export function drawHistoryCharts(history) {
  const seen = history?.visibility.some(({ y }) => y != null);
  draw("history-visibility-chart", seen ? {
    type: "line",
    data: { datasets: [{ ...line("Visibility", history.visibility, token("--series-1")), stepped: false, pointRadius: 2.5 }] },
    options: trendOptions("Reported visibility (m), capped at 10,000", "m", history, { max: 10000 }),
    plugins: [minimaLines],
  } : null);
  drawWind("history-wind-chart", "Strongest reported wind by hour (kt)", history, history?.hours ?? [], "Gusts", []);
}

function drawWind(id, title, span, hours, peakLabel, periods) {
  const hasWind = hours.some((hour) => hour.peak != null);
  const bars = (label, pick, color, order) => ({
    label, order, grouped: false, data: hours.map((hour) => ({ x: hour.from + HOUR / 2, y: pick(hour) })),
    backgroundColor: color, borderRadius: 0, borderSkipped: false, barPercentage: 0.8, categoryPercentage: 1, pointStyle: "rectRounded",
  });
  const options = hasWind && trendOptions(title, "kt", span, { suggestedMax: 20 });
  if (options) {
    options.plugins.legend.labels = { ...options.plugins.legend.labels, pointStyle: "rectRounded", pointStyleWidth: 10 };
    options.plugins.tooltip.callbacks.title = ([item]) => {
      const hour = hours[item?.dataIndex];
      return hour && bothRange(hour.from, hour.to);
    };
  }
  draw(id, hasWind ? {
    type: "bar",
    data: {
      datasets: [
        bars("Wind", (hour) => hour.speed, token("--series-2"), 1),
        ...(hours.some((hour) => hour.peak > hour.speed)
          ? [bars(peakLabel, (hour) => hour.peak, token("--series-3"), 2)] : []),
      ],
    },
    options,
    plugins: [minimaBands(periods)],
  } : null);
}

export { FUEL_LABELS };
