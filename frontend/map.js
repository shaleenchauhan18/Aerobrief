/** Map maths that does not need Leaflet. */

const METRES_PER_FOOT = 0.3048;
const METRES_PER_DEGREE = 111320;
const MARGIN = 1.25;

/**
 * South-west and north-east corners of a square around an airport, a little wider than its longest runway.
 * The data has no position for each runway, only the airport's own point, which lies near the middle of them.
 */
export function runwayArea({ latitude, longitude, runways }) {
  const longest = Math.max(...runways.map(({ length_ft }) => length_ft)) * METRES_PER_FOOT;
  const north = (longest * MARGIN) / 2 / METRES_PER_DEGREE;
  const east = north / Math.cos((latitude * Math.PI) / 180);
  return [[latitude - north, longitude - east], [latitude + north, longitude + east]];
}
