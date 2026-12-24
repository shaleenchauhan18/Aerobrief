/** Links that open the same flight. They hold the route and aircraft settings, nothing about the person sharing. */

const LIMITS = { altitude: [1000, 45000], payload: [0, 100000] };

/** The address for a calculated plan. Values the other person would get anyway are left out. */
export function flightLink(plan, payload, aircraft, base) {
  const kilograms = Number(payload.toFixed(1));
  const url = new URL("/", base);
  url.searchParams.set("from", plan.departure);
  url.searchParams.set("to", plan.destination);
  url.searchParams.set("aircraft", plan.aircraft);
  if (!plan.alternate_auto_selected) url.searchParams.set("alternate", plan.alternate);
  if (plan.cruise_altitude_ft !== aircraft.default_altitude_ft) url.searchParams.set("altitude", plan.cruise_altitude_ft);
  if (kilograms !== aircraft.default_payload_kg) url.searchParams.set("payload", kilograms);
  return url.href;
}

/**
 * The flight in a link's query: null if there is none, or `{ error: true }` if any part is missing or wrong,
 * because half of a flight would be a different one. Only known airports, aircraft and plain numbers get through.
 */
export function readFlightLink(query, airports, presets) {
  const params = new URLSearchParams(query);
  const names = ["from", "to", "aircraft", "alternate", "altitude", "payload"];
  if (!names.some((name) => params.has(name))) return null;
  if (names.some((name) => params.getAll(name).length > 1)) return { error: true };

  const airport = (name) => {
    const code = params.get(name)?.toUpperCase();
    return airports.find(({ icao, aliases }) => icao === code || aliases.includes(code))?.icao;
  };
  const amount = (name, pattern) => {
    const text = params.get(name);
    const [low, high] = LIMITS[name];
    return pattern.test(text) && Number(text) >= low && Number(text) <= high ? Number(text) : undefined;
  };
  const optional = (name, read) => (params.has(name) ? read(name) : null);

  const flight = {
    departure: airport("from"), destination: airport("to"),
    aircraft: presets.find(({ id }) => id === params.get("aircraft"))?.id,
    alternate: optional("alternate", airport),
    altitude_ft: optional("altitude", (name) => amount(name, /^\d{1,5}$/)),
    payload_kg: optional("payload", (name) => amount(name, /^\d{1,6}(\.\d)?$/)),
  };
  const wrong = Object.values(flight).includes(undefined)
    || flight.departure === flight.destination || flight.alternate === flight.destination;
  return wrong ? { error: true } : flight;
}
