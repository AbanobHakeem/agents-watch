// The picture for each tool and each state. The marks are our own, not the vendors' logos.

const NS = 'http://www.w3.org/2000/svg';

const MARKS = {
  claude: ['M14.5 7.2a6.3 6.3 0 1 0 0 9.6', 'M17.5 9v6', 'M14.5 12h6'],
  codex: ['M5.5 7.5 10 12l-4.5 4.5', 'M12.5 16.5H19'],
  antigravity: ['M12 15V5', 'M7.5 9.5 12 5l4.5 4.5', 'M6 19.5h12'],
  cursor: ['M6.5 5.5 18.5 11l-5.2 1.8-1.8 5.2z'],
  local: ['M7.5 7.5h9v9h-9z', 'M10 4v3.5M14 4v3.5M10 16.5V20M14 16.5V20M4 10h3.5M4 14h3.5M16.5 10H20M16.5 14H20'],
  unknown: ['M12 12h.01'],
};

const BADGES = {
  ask: ['M9 9a3 3 0 1 1 4.2 2.8c-.8.4-1.2 1-1.2 1.9v.5', 'M12 18h.01'],
  error: ['M12 6v7', 'M12 18h.01'],
  turn: ['M5 6h14v9h-8l-4 3.5V15H5z'],
  idle: ['M15.5 5a7.5 7.5 0 1 0 3.8 11.6A6.5 6.5 0 0 1 15.5 5z'],
  done: ['M5.5 12.5 10 17l8.5-9.5'],
};

function svg(paths) {
  const node = document.createElementNS(NS, 'svg');
  node.setAttribute('viewBox', '0 0 24 24');
  node.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    node.append(path);
  }
  return node;
}

/** A tool's tile, with room for a working ring and a badge. */
export function avatar(source) {
  const node = document.createElement('span');
  node.className = `avatar tool-${source in MARKS ? source : 'unknown'}`;
  const ring = document.createElement('span');
  ring.className = 'ring';
  const badge = document.createElement('span');
  badge.className = 'badge';
  node.append(ring, svg(MARKS[source] ?? MARKS.unknown), badge);
  return node;
}

/** Changes the state in place, so running animations are not restarted. */
export function setState(node, state, unread = 0) {
  node.dataset.state = state.name;
  const badge = node.querySelector('.badge');
  const key = `${state.badge}:${unread}`;
  if (badge.dataset.key === key) return;
  badge.dataset.key = key;
  badge.className = `badge ${state.badge ?? ''}`;
  if (state.badge === 'new') badge.textContent = unread > 9 ? '9+' : String(unread);
  else badge.replaceChildren(...(BADGES[state.badge] ? [svg(BADGES[state.badge])] : []));
}
