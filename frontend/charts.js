const charts = {};
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const FUEL_LABELS = {
  trip: "Trip", contingency: "Contingency", alternate: "Alternate",
  final_reserve: "Final reserve", taxi: "Taxi",
};

function draw(id, config) {
  const box = document.getElementById(`${id}-box`);
  box.hidden = !window.Chart || !config;
  charts[id]?.destroy();
  delete charts[id];
  if (!box.hidden) charts[id] = new window.Chart(document.getElementById(id), config);
}

function baseOptions(title, unit, legend) {
  const muted = token("--muted");
  const font = { family: token("--sans"), size: 12 };
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  return {
    indexAxis: "y",
    responsive: true,
    maintainAspectRatio: false,
    animation: still ? false : { duration: 300 },
    interaction: { mode: "index", axis: "y", intersect: false },
    plugins: {
      title: { display: true, text: title, align: "start", color: token("--ink"), font: { ...font, size: 13, weight: 600 } },
      legend: { display: legend, position: "top", align: "start", labels: { color: muted, font, boxWidth: 10, boxHeight: 10 } },
      tooltip: { callbacks: { label: (item) => `${item.dataset.label}: ${item.formattedValue} ${unit}` } },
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

const bars = (label, data, color) => ({
  label, data, backgroundColor: color, borderRadius: 4, maxBarThickness: 14,
  categoryPercentage: 0.75, barPercentage: 0.85,
});

export function drawWindChart(runways) {
  const rows = runways.filter((runway) => runway.headwind_kt != null);
  document.getElementById("wind-chart-box").style.height = `${90 + rows.length * 34}px`;
  draw("wind-chart", rows.length ? {
    type: "bar",
    data: {
      labels: rows.map((runway) => runway.runway),
      datasets: [
        bars("Headwind (negative is tailwind)", rows.map((r) => r.headwind_kt), token("--series-1")),
        bars("Crosswind", rows.map((r) => r.crosswind_kt), token("--series-2")),
      ],
    },
    options: baseOptions("Wind components by runway (kt)", "kt", true),
  } : null);
}

export function drawFuelChart(fuel) {
  const keys = Object.keys(FUEL_LABELS);
  draw("fuel-chart", fuel ? {
    type: "bar",
    data: {
      labels: keys.map((key) => FUEL_LABELS[key]),
      datasets: [bars("Fuel", keys.map((key) => fuel[key]), token("--series-1"))],
    },
    options: baseOptions("Fuel by purpose (kg)", "kg", false),
  } : null);
}

export { FUEL_LABELS };
