export const SONAR_SECONDS = 10;
export const SONAR_CHARGES = 3;
export const SONAR_TARGETS = 4;
export const SONAR_MARKS = 2;
export const SONAR_LEAD_MS = 350;
export const SONAR_ECHO_MS = 185;

// Three broad bands, followed by nine smaller areas along a serpentine path.
const edges = [0, 3, 6, 10];
export const SONAR_AREAS = [
  ...[0, 1, 2].map(row => makeArea(row, 0, true)),
  ...[0, 1, 2].flatMap(row => (row === 1 ? [2, 1, 0] : [0, 1, 2]).map(col => makeArea(row, col, false))),
];

function makeArea(row, col, wide) {
  const top = edges[row], left = edges[col];
  const height = edges[row + 1] - top, width = wide ? 10 : edges[col + 1] - left;
  const duration = wide ? 1000 : 7000 / 9;
  return { top, left, height, width, duration, wide };
}

export function sonarSlot(elapsed) {
  if (elapsed < 0 || elapsed >= SONAR_SECONDS * 1000) return null;
  let offset = elapsed;
  for (const [index, area] of SONAR_AREAS.entries()) {
    if (offset < area.duration) return { index, area, offset };
    offset -= area.duration;
  }
  return null;
}

export function containsCell(area, cell) {
  const row = Math.floor(cell / 10), col = cell % 10;
  return row >= area.top && row < area.top + area.height && col >= area.left && col < area.left + area.width;
}

export function pickSonarTargets(ships, incoming, random) {
  const living = ships.map((ship, id) => ({ ship, id })).filter(({ ship }) => !ship.every(cell => incoming.has(cell)));
  const targets = new Set();
  while (targets.size < SONAR_TARGETS && living.length) {
    const index = Math.floor(random() * living.length);
    targets.add(living.splice(index, 1)[0].id);
  }
  return targets;
}
