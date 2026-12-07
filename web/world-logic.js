// Where each agent stands in the office, and what it is doing there. No DOM here, so it can be tested.
// Positions are in room units: the room is 100 wide and `height` tall; a point is where feet touch the floor.

export const WALL = 22;
const DESK_TOP = 48;
const DESK_GAP = 22;
const PER_ROW = 4;

export function layoutRoom(count) {
  const rows = Math.max(1, Math.ceil(count / PER_ROW));
  const desks = Array.from({ length: count }, (_, i) => ({
    x: 14 + (i % PER_ROW) * 24,
    y: DESK_TOP + Math.floor(i / PER_ROW) * DESK_GAP,
  }));
  const front = WALL + 5;
  return {
    height: DESK_TOP + (rows - 1) * DESK_GAP + 9,
    desks,
    stations: {
      door: { x: 5, y: WALL + 1 },
      board: { x: 19, y: front },
      shelf: { x: 37, y: front },
      rack: { x: 53, y: front },
      coffee: { x: 65, y: front },
      couch: { x: 84, y: WALL + 3 },
    },
  };
}

const RUN = /^(Bash|PowerShell|Run)\b|^Command exited/i;
const LOOK = /^(Read|Grep|Glob|List|Search|WebFetch|WebSearch|Web search|Fetch)\b/i;
const PLAN = /^(Subagent:|Updated its plan|TodoWrite|Plan\b|Thinking$)/i;

/** The station an agent walks to and its pose there, from what the page shows about it. */
export function placeOf(agent, state) {
  switch (state.name) {
    // Out from behind the desk, waving.
    case 'asking':
      return { station: 'desk-front', pose: 'ask' };
    case 'turn':
      return { station: 'coffee', pose: 'stand' };
    case 'idle':
      return { station: 'couch', pose: 'sleep' };
    case 'working': {
      const action = agent.lastAction ?? '';
      if (RUN.test(action)) return { station: 'rack', pose: 'busy' };
      if (LOOK.test(action)) return { station: 'shelf', pose: 'busy' };
      if (PLAN.test(action)) return { station: 'board', pose: 'busy' };
      return { station: 'desk', pose: 'type' };
    }
    default:
      return { station: 'desk', pose: 'off' };
  }
}

/** Several agents at one station stand side by side. */
const SPREAD = [0, 5, -5, 10, -10, 15];

export function pointFor(place, deskIndex, layout, slot) {
  const desk = layout.desks[deskIndex] ?? layout.desks[0] ?? { x: 50, y: layout.height - 9 };
  if (place.station === 'desk') return { x: desk.x, y: desk.y - 0.6 };
  if (place.station === 'desk-front') return { x: desk.x, y: desk.y + 5 };
  const base = layout.stations[place.station] ?? layout.stations.door;
  const step = place.station === 'couch' ? [0, -6, 6, -12, 12][slot % 5] : SPREAD[slot % SPREAD.length];
  return { x: base.x + step, y: base.y };
}
