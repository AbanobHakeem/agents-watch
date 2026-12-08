// The office view: each repository is a room, each agent a little robot that walks to where its
// work is. All agent text goes through textContent. The robots and furniture are our own design.

import { nameOf, stateOf } from './state.js';
import { layoutMeeting, layoutRoom, placeOf, pointFor, WALL } from './world-logic.js';

const NS = 'http://www.w3.org/2000/svg';
/** Room units walked per second. */
const SPEED = 22;
const still = matchMedia('(prefers-reduced-motion: reduce)');

export const TOOL_COLOURS = {
  claude: '#e8734a',
  codex: '#12a594',
  antigravity: '#7c5cff',
  local: '#d6409f',
  cursor: '#5b6478',
  unknown: '#8b90a5',
};

function node(tag, attrs, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.append(n);
  return n;
}

const group = (parent, className) => node('g', { class: className }, parent);
const rect = (parent, x, y, width, height, rx, className, extra = {}) =>
  node('rect', { x, y, width, height, rx, class: className, ...extra }, parent);
const circle = (parent, cx, cy, r, className, extra = {}) => node('circle', { cx, cy, r, class: className, ...extra }, parent);
const ellipse = (parent, cx, cy, rx, ry, className, extra = {}) =>
  node('ellipse', { cx, cy, rx, ry, class: className, ...extra }, parent);

function canvas(width, height, className) {
  const svg = node('svg', { viewBox: `0 0 ${width} ${height}`, class: className, 'aria-hidden': 'true' });
  svg.style.setProperty('--w', width);
  svg.style.setProperty('--h', height);
  return svg;
}

function mix(hex, other, amount) {
  const a = hex.match(/\w\w/g).map((h) => parseInt(h, 16));
  const b = other.match(/\w\w/g).map((h) => parseInt(h, 16));
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * amount).toString(16).padStart(2, '0')).join('')}`;
}

/** One set of gradients for the whole page; every robot points at its tool's. */
function defs() {
  if (document.getElementById('aw-defs')) return;
  const svg = node('svg', { id: 'aw-defs', width: 0, height: 0, 'aria-hidden': 'true' });
  svg.style.position = 'absolute';
  const d = node('defs', {}, svg);
  for (const [tool, colour] of Object.entries(TOOL_COLOURS)) {
    const head = node('linearGradient', { id: `head-${tool}`, x1: 0, y1: 0, x2: 0, y2: 1 }, d);
    node('stop', { offset: 0, 'stop-color': mix(colour, '#ffffff', 0.25) }, head);
    node('stop', { offset: 1, 'stop-color': colour }, head);
    const body = node('linearGradient', { id: `body-${tool}`, x1: 0, y1: 0, x2: 1, y2: 1 }, d);
    node('stop', { offset: 0, 'stop-color': mix(colour, '#ffffff', 0.12) }, body);
    node('stop', { offset: 1, 'stop-color': mix(colour, '#000000', 0.18) }, body);
  }
  const visor = node('linearGradient', { id: 'visor', x1: 0, y1: 0, x2: 0, y2: 1 }, d);
  node('stop', { offset: 0, 'stop-color': '#2b3060' }, visor);
  node('stop', { offset: 1, 'stop-color': '#171a35' }, visor);
  document.body.append(svg);
}

// ---- The robot: 40 x 52. A soft head with a screen for a face, floating hands, little feet.

function robot(source) {
  const tool = source in TOOL_COLOURS ? source : 'unknown';
  const colour = TOOL_COLOURS[tool];
  const dark = mix(colour, '#000000', 0.3);
  const svg = canvas(40, 52, 'robot');

  // Dress for the Watch view, hidden in the office: a long black cloak behind the body.
  const cloak = group(svg, 'gear cloak');
  node('path', { d: 'M9 26Q4 38 5 49Q12 51 20 50.5Q28 51 35 49Q36 38 31 26Z', class: 'cloak-cloth' }, cloak);
  node('path', { d: 'M12 30Q10 40 11 49M28 30Q30 40 29 49', class: 'cloak-fold' }, cloak);

  const feet = group(svg, 'feet');
  if (tool === 'antigravity') {
    ellipse(feet, 20, 47, 9, 2.4, 'jet');
  } else {
    ellipse(feet, 15, 47.5, 4.2, 2.6, 'foot foot-l', { fill: dark });
    ellipse(feet, 25, 47.5, 4.2, 2.6, 'foot foot-r', { fill: dark });
  }
  const body = group(svg, 'torso');
  rect(body, 11, 27, 18, 16, 8, '', { fill: `url(#body-${tool})` });
  ellipse(body, 20, 35, 4.5, 4, '', { fill: '#ffffff', opacity: 0.28 });
  circle(body, 20, 35, 1.8, 'core');
  // A fur collar and a clasp, for the Watch.
  const collar = group(body, 'gear collar');
  node('path', { d: 'M8 28q3-3.5 6-0.6q3-3 6 0q3-3 6 0q3-2.9 6 0.6q-1 3.4-12 3.4t-12-3.4z', class: 'fur' }, collar);
  circle(collar, 20, 31.5, 1.6, 'clasp');

  const head = group(svg, 'head');
  if (tool === 'claude') {
    rect(head, 19.2, 0.5, 1.6, 5, 0.8, '', { fill: dark });
    circle(head, 20, 1.8, 2.4, 'orb');
  }
  if (tool === 'codex') node('path', { d: 'M5 16a15 13 0 0 1 30 0', fill: 'none', stroke: dark, 'stroke-width': 2.4, 'stroke-linecap': 'round' }, head);
  if (tool === 'local') {
    rect(head, 2.5, 12, 4, 9, 2, '', { fill: dark });
    rect(head, 33.5, 12, 4, 9, 2, '', { fill: dark });
  }
  if (tool === 'cursor') node('path', { d: 'M7 9q13-10 26 0v2H7z', fill: dark }, head);
  rect(head, 5, 4, 30, 23, 10, '', { fill: `url(#head-${tool})` });
  if (tool === 'codex') {
    rect(head, 2.5, 13, 4.5, 8, 2.2, '', { fill: dark });
    rect(head, 33, 13, 4.5, 8, 2.2, '', { fill: dark });
  }
  // A hood over the head, for the Watch.
  const hood = group(head, 'gear hood');
  node('path', { d: 'M2.5 24Q1 2 20 1.5Q39 2 37.5 24L34 24Q35 6.5 20 6.5Q5 6.5 6 24Z', class: 'hood-cloth' }, hood);
  node('path', { d: 'M6 24Q5 6.5 20 6.5Q35 6.5 34 24', class: 'hood-rim' }, hood);
  rect(head, 9, 9, 22, 14, 6.5, '', { fill: 'url(#visor)' });
  rect(head, 11, 10, 9, 2, 1, '', { fill: '#ffffff', opacity: 0.18 });
  const eyes = group(head, 'eyes');
  rect(eyes, 14, 13, 4, 6, 2, 'eye');
  rect(eyes, 22, 13, 4, 6, 2, 'eye');
  const shut = group(head, 'eyes-shut');
  node('path', { d: 'M13.5 16.5q2.5 2 5 0M21.5 16.5q2.5 2 5 0', class: 'eye-line' }, shut);
  const happy = group(head, 'eyes-happy');
  node('path', { d: 'M13.5 17q2.5-3 5 0M21.5 17q2.5-3 5 0', class: 'eye-line' }, happy);

  const hands = group(svg, 'hands');
  circle(hands, 7, 34, 3.4, 'hand hand-l', { fill: dark });
  circle(hands, 33, 34, 3.4, 'hand hand-r', { fill: dark });
  return svg;
}

// ---- Furniture. Fills come from the theme through CSS classes.

function prop(width, height, className, drawIt) {
  const svg = canvas(width, height, `prop ${className}`);
  drawIt(svg);
  return svg;
}

function desk() {
  return prop(72, 36, 'desk', (s) => {
    rect(s, 26, 0, 20, 14.5, 2.5, 'lid');
    circle(s, 36, 7, 2, 'lid-dot');
    rect(s, 0, 13, 72, 6.5, 3.2, 'wood');
    rect(s, 3, 13.6, 66, 1.4, 0.7, 'shine');
    rect(s, 5, 19, 62, 11, 3, 'wood-dark');
    rect(s, 9, 26, 3.4, 10, 1.7, 'leg');
    rect(s, 59.6, 26, 3.4, 10, 1.7, 'leg');
  });
}

function table() {
  return prop(64, 30, 'table', (s) => {
    rect(s, 22, 0, 8, 9, 3, 'cup');
    rect(s, 36, 3, 12, 6, 2, 'lid');
    ellipse(s, 32, 12, 32, 6, 'wood');
    ellipse(s, 32, 11, 28, 3.5, 'shine');
    rect(s, 29, 16, 6, 12, 2, 'leg');
    ellipse(s, 32, 28, 14, 2.5, 'wood-dark');
  });
}

/** The meeting room has a door to come in by, and little else. */
const MEETING_PROPS = ['door', 'board', 'window', 'plant'];
const MEETING = 'meeting room';

const BOOKS = ['#ff8a7a', '#7aa8ff', '#ffc65c', '#6fd3a8', '#b48cff', '#ff9ccf'];

const PROPS = [
  // [width, height, class, x, bottom y, draw]
  [40, 64, 'door', 5, WALL + 1, (s) => {
    rect(s, 0, 0, 40, 64, 8, 'frame');
    rect(s, 5, 5, 30, 59, 6, 'door-face');
    rect(s, 9, 10, 22, 18, 4, 'door-panel');
    rect(s, 9, 33, 22, 24, 4, 'door-panel');
    circle(s, 29, 34, 2, 'knob');
  }],
  [80, 52, 'board', 19, WALL, (s) => {
    rect(s, 4, 44, 3, 8, 1.5, 'leg');
    rect(s, 73, 44, 3, 8, 1.5, 'leg');
    rect(s, 0, 0, 80, 46, 7, 'frame');
    rect(s, 3, 3, 74, 40, 5, 'glass');
    [['#ffd66b', 9, 8, -4], ['#8fd3ff', 23, 10, 3], ['#ff9db5', 37, 7, -2], ['#a6e3a1', 51, 11, 4], ['#ffd66b', 62, 8, -3]].forEach(([fill, x, y, turn]) => {
      rect(s, x, y, 10, 10, 1.5, 'note', { fill, transform: `rotate(${turn} ${x + 5} ${y + 5})` });
    });
    node('path', { d: 'M10 28h22M10 33h34M10 38h16M50 28l6 5 10-9', class: 'scribble' }, s);
  }],
  [56, 72, 'shelf', 37, WALL, (s) => {
    rect(s, 0, 0, 56, 72, 6, 'frame');
    [6, 28, 50].forEach((top, row) => {
      rect(s, 4, top, 48, 18, 3, 'shelf-back');
      let x = 7;
      for (let i = 0; i < 6; i++) {
        const w = 4 + ((i * 7 + row * 3) % 4);
        const h = 11 + ((i * 5 + row) % 6);
        if ((i + row) % 5 !== 3) rect(s, x, top + 18 - h, w, h, 1.4, '', { fill: BOOKS[(i + row * 2) % BOOKS.length] });
        x += w + 1.6;
      }
      rect(s, 3, top + 18, 50, 3, 1.5, 'wood');
    });
  }],
  [40, 80, 'rack', 53, WALL, (s) => {
    rect(s, 2, 0, 36, 80, 8, 'tower');
    rect(s, 7, 6, 26, 46, 4, 'tower-inset');
    for (let i = 0; i < 6; i++) rect(s, 10, 10 + i * 7, 20, 3, 1.5, i % 2 ? 'led led-b' : 'led led-a');
    rect(s, 7, 57, 26, 15, 4, 'term');
    node('path', { d: 'M11 62l3 2.5-3 2.5M17 67h8', class: 'prompt' }, s);
  }],
  [34, 50, 'coffee', 65, WALL, (s) => {
    rect(s, 0, 24, 34, 26, 5, 'wood');
    rect(s, 3, 27, 28, 3, 1.5, 'shine');
    rect(s, 6, 2, 22, 22, 6, 'machine');
    rect(s, 10, 6, 14, 5, 2.5, 'machine-screen');
    rect(s, 13, 15, 8, 9, 2.5, 'cup');
  }],
  [64, 44, 'window', 76, WALL - 8, (s) => {
    rect(s, 0, 0, 64, 44, 10, 'frame');
    rect(s, 4, 4, 56, 36, 7, 'sky');
    ellipse(s, 20, 16, 9, 4.5, 'cloud');
    ellipse(s, 26, 13, 6, 4.5, 'cloud');
    ellipse(s, 46, 27, 8, 3.5, 'cloud');
    circle(s, 50, 12, 4.5, 'sun');
    rect(s, 30.5, 4, 3, 36, 1.5, 'frame');
  }],
  [88, 36, 'couch', 84, WALL + 3, (s) => {
    rect(s, 10, 32, 3, 4, 1.5, 'leg');
    rect(s, 75, 32, 3, 4, 1.5, 'leg');
    rect(s, 6, 0, 76, 22, 11, 'sofa-back');
    rect(s, 2, 15, 84, 18, 9, 'sofa');
    rect(s, 0, 9, 13, 24, 6.5, 'sofa-back');
    rect(s, 75, 9, 13, 24, 6.5, 'sofa-back');
    rect(s, 14, 4, 26, 13, 6, 'cushion');
    rect(s, 48, 4, 26, 13, 6, 'cushion');
  }],
  [30, 42, 'plant', 96, WALL + 1, (s) => {
    [[15, 12, 5, 12, 0], [8, 17, 4.5, 10, -35], [22, 17, 4.5, 10, 35], [11, 8, 4, 9, -15], [19, 8, 4, 9, 15]].forEach(([cx, cy, rx, ry, turn]) => {
      ellipse(s, cx, cy, rx, ry, 'leaf', { transform: `rotate(${turn} ${cx} ${cy + ry})` });
    });
    node('path', { d: 'M6 26h18l-2.5 16h-13z', class: 'pot' }, s);
  }],
];

function place(node, x, y, height) {
  node.style.left = `${x}%`;
  node.style.top = `${(y / height) * 100}%`;
  node.style.zIndex = String(Math.round(y * 10));
}

export function createWorld(container, { onSelect, sourceLabel }) {
  defs();
  const rooms = new Map();
  const people = new Map();

  container.addEventListener('click', (e) => {
    const person = e.target.closest('.person');
    if (person && !person.classList.contains('leaving')) onSelect(person.dataset.id);
  });

  let roomCount = 0;

  function room(key, only) {
    let r = rooms.get(key);
    if (r) return r;
    const el = document.createElement('section');
    el.className = 'room';
    const floor = document.createElement('div');
    floor.className = 'floor';
    const sign = document.createElement('div');
    sign.className = 'sign';
    const name = document.createElement('span');
    const count = document.createElement('span');
    count.className = 'count';
    sign.append(name, count);
    floor.append(sign);
    const props = PROPS.filter(([, , cls]) => !only || only.includes(cls)).map(([width, height, cls, x, y, drawIt]) => {
      const svg = prop(width, height, cls, drawIt);
      floor.append(svg);
      return { svg, x, y };
    });
    el.append(floor);
    // Lets the browser animate a room growing when the camera zooms into it.
    el.style.viewTransitionName = `aw-room-${++roomCount}`;
    r = { el, floor, name, count, props, desks: [], height: 0 };
    rooms.set(key, r);
    return r;
  }

  function person(a) {
    let p = people.get(a.id);
    if (p) return p;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `person tool-${a.source}`;
    el.dataset.id = a.id;
    const figure = document.createElement('span');
    figure.className = 'figure';
    figure.append(robot(a.source));
    const shadow = document.createElement('span');
    shadow.className = 'shadow';
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.dir = 'auto';
    const bubble = document.createElement('span');
    bubble.className = 'bubble';
    const speech = document.createElement('span');
    speech.className = 'speech';
    speech.dir = 'auto';
    el.append(shadow, figure, tag, bubble, speech);
    p = { el, tag, bubble, speech, x: undefined, y: undefined, room: undefined, lastAction: a.lastAction };
    people.set(a.id, p);
    return p;
  }

  /** `faceLeft` is which way to look once there; left out, the way it was walking. */
  function walk(p, r, to, faceLeft) {
    clearTimeout(p.arrive);
    if (p.room !== r) {
      // A new arrival comes in through the door.
      const door = layoutRoom(0).stations.door;
      p.room = r;
      p.x = door.x;
      p.y = door.y;
      p.el.style.transitionDuration = '0s';
      place(p.el, p.x, p.y, r.height);
      r.floor.append(p.el);
      void p.el.offsetWidth;
    }
    const distance = Math.hypot(to.x - p.x, to.y - p.y);
    if (distance < 0.1 && p.height === r.height) return;
    const seconds = still.matches ? 0 : distance / SPEED;
    p.el.style.transitionDuration = `${seconds}s`;
    if (Math.abs(to.x - p.x) > 0.5) p.el.classList.toggle('facing-left', to.x < p.x);
    p.el.classList.toggle('walking', seconds > 0.05);
    // While walking, stay in front of whatever it passes.
    place(p.el, to.x, to.y, r.height);
    p.el.style.zIndex = String(Math.round(Math.max(p.y, to.y) * 10) + 1);
    p.x = to.x;
    p.y = to.y;
    p.height = r.height;
    p.arrive = setTimeout(() => {
      p.el.classList.remove('walking');
      if (faceLeft !== undefined) p.el.classList.toggle('facing-left', faceLeft);
      p.el.style.zIndex = String(Math.round(to.y * 10));
    }, seconds * 1000);
  }

  function say(p, text) {
    if (!text || still.matches) return;
    p.speech.textContent = text.length > 46 ? `${text.slice(0, 45)}…` : text;
    p.speech.classList.remove('show');
    void p.speech.offsetWidth;
    p.speech.classList.add('show');
  }

  /** Size a room and put its furniture back where it belongs. */
  function fit(r, height) {
    if (r.height === height) return;
    r.height = height;
    r.floor.style.aspectRatio = `100 / ${height}`;
    r.floor.style.setProperty('--wall-line', `${(WALL / height) * 100}%`);
    for (const { svg, x, y } of r.props) place(svg, x, y, height);
  }

  /** Everything about a robot that does not depend on where it stands. */
  function dress(a, depth, { selectedId, unread }) {
    const news = unread.get(a.id);
    const state = stateOf(a, news);
    const p = person(a);
    const { el } = p;
    el.classList.remove('leaving');
    el.dataset.state = state.name;
    el.classList.toggle('small', depth > 0);
    el.classList.toggle('selected', a.id === selectedId);
    const title = nameOf(a);
    p.tag.textContent = title;
    const label = `${sourceLabel(a.source)}: ${title}. ${state.label}${a.lastAction ? `. ${a.lastAction}` : ''}`;
    el.setAttribute('aria-label', label);
    el.title = label;
    const bubble = state.badge === 'new' ? String(news.count > 9 ? '9+' : news.count) : { ask: '?', error: '!', turn: '…', idle: 'z' }[state.badge] ?? '';
    p.bubble.textContent = bubble;
    p.bubble.className = `bubble ${state.badge ?? ''}`;
    return { p, state };
  }

  /** Those talking with each other leave their desks for a table, and say what was said. */
  function holdMeetings(meetings, here, seen) {
    const r = room(MEETING, MEETING_PROPS);
    r.el.classList.add('meeting');
    if (container.firstChild !== r.el) container.prepend(r.el);
    r.name.textContent = 'Meeting room';
    r.count.textContent = '';
    r.el.title = 'Agents talking with each other';
    const layout = layoutMeeting(meetings.length);
    fit(r, layout.height);
    while (r.desks.length < meetings.length) {
      const t = table();
      r.floor.append(t);
      r.desks.push(t);
    }
    while (r.desks.length > meetings.length) r.desks.pop().remove();

    meetings.forEach(({ left, right, speaker, text, roles = [] }, i) => {
      place(r.desks[i], layout.tables[i].x, layout.tables[i].y + 1, layout.height);
      [left, right].forEach((id, side) => {
        const { agent: a, depth } = here.get(id);
        const { p } = dress(a, depth, seen);
        // Its role says more here than the name of its task.
        if (roles[side]) p.tag.textContent = roles[side];
        p.el.dataset.pose = 'stand';
        p.speech.classList.remove('show');
        p.speech.classList.toggle('hold', id === speaker);
        if (id === speaker) p.speech.textContent = text.length > 46 ? `${text.slice(0, 45)}…` : text;
        // Its own news is not announced from the table.
        p.lastAction = a.lastAction;
        walk(p, r, layout.seats[i][side], side === 1);
      });
    });
  }

  function render(groups, { selectedId, unread, meetings = [] }) {
    const seen = { selectedId, unread };
    const seenRooms = new Set();
    const seenPeople = new Set();
    const here = new Map(groups.flatMap((g) => g.rows).map((row) => [row.agent.id, row]));
    const talks = meetings.filter((m) => here.has(m.left) && here.has(m.right));
    const away = new Set(talks.flatMap((m) => [m.left, m.right]));
    const first = talks.length ? 1 : 0;
    groups.forEach((group, i) => {
      const order = first + i;
      const r = room(group.key);
      seenRooms.add(group.key);
      if (container.children[order] !== r.el) container.insertBefore(r.el, container.children[order] ?? null);
      r.name.textContent = group.name;
      r.count.textContent = `${group.count} ${group.count === 1 ? 'agent' : 'agents'}`;
      r.el.title = group.key.replace('\n', ' · ');

      const layout = layoutRoom(group.rows.length);
      fit(r, layout.height);
      while (r.desks.length < layout.desks.length) {
        const d = desk();
        r.floor.append(d);
        r.desks.push(d);
      }
      while (r.desks.length > layout.desks.length) r.desks.pop().remove();
      r.desks.forEach((d, i) => place(d, layout.desks[i].x, layout.desks[i].y, layout.height));

      const slots = {};
      group.rows.forEach(({ agent: a, depth }, i) => {
        seenPeople.add(a.id);
        if (away.has(a.id)) {
          // Its desk stays empty until it is back.
          r.desks[i]?.classList.remove('on', 'busy');
          return;
        }
        const { p, state } = dress(a, depth, seen);
        const spot = placeOf(a, state);
        const slot = (slots[spot.station] = (slots[spot.station] ?? -1) + 1);
        p.el.dataset.pose = spot.pose;
        p.speech.classList.remove('hold');

        r.desks[i]?.classList.toggle('on', spot.pose === 'type');
        r.desks[i]?.classList.toggle('busy', state.name === 'working');
        walk(p, r, pointFor(spot, i, layout, slot));

        if (a.lastAction !== p.lastAction) {
          p.lastAction = a.lastAction;
          if (state.name === 'working') say(p, a.lastAction);
        }
      });
    });

    if (talks.length) {
      seenRooms.add(MEETING);
      holdMeetings(talks, here, seen);
    }

    for (const [id, p] of people) {
      if (seenPeople.has(id) || p.el.classList.contains('leaving')) continue;
      // Gone: walk out through the door, then disappear.
      p.el.classList.add('leaving');
      p.el.dataset.pose = 'stand';
      if (p.room?.el.isConnected) walk(p, p.room, layoutRoom(0).stations.door);
      setTimeout(() => {
        if (!p.el.classList.contains('leaving')) return;
        p.el.remove();
        people.delete(id);
      }, still.matches ? 0 : 4000);
    }
    for (const [key, r] of rooms) {
      if (seenRooms.has(key)) continue;
      r.el.remove();
      rooms.delete(key);
      for (const [id, p] of people) if (p.room === r) people.delete(id);
    }
    zoom(people.get(selectedId));
  }

  /** The camera: the selected agent's room fills the row and moves in on it. */
  function zoom(p) {
    const target = p && !p.el.classList.contains('leaving') ? p.room : undefined;
    container.classList.toggle('zoomed', !!target);
    for (const r of rooms.values()) {
      const on = r === target;
      r.el.classList.toggle('focus', on);
      if (!on) continue;
      r.floor.style.setProperty('--zx', `${p.x}%`);
      r.floor.style.setProperty('--zy', `${(p.y / (p.height || r.height)) * 100}%`);
    }
  }

  /** Which room the camera would be on, to know when it moves. */
  const focusOf = (id) => people.get(id)?.room?.el;

  /** A little jump when something new arrives. */
  function flash(id) {
    const p = people.get(id);
    if (!p || still.matches) return;
    p.el.classList.remove('hop');
    void p.el.offsetWidth;
    p.el.classList.add('hop');
  }

  return { render, flash, focusOf, has: (id) => people.has(id), focus: (id) => people.get(id)?.el.focus() };
}
