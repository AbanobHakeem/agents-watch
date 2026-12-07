// AgentWatch list view and activity feed. All agent text goes through textContent, never innerHTML:
// transcripts can contain anything, including HTML.

import { buildTree } from './tree.js';

const STATUS_LABEL = {
  running: 'running',
  waiting: 'waiting for you',
  idle: 'idle',
  finished: 'finished',
  unknown: 'unknown',
};
const SOURCE_LABEL = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  local: 'Local model',
  unknown: 'Unknown',
};

const MAX_FEED = 200;

const agents = new Map();
let token;
let selectedId;
let feed = [];
const collapsed = new Set();
const tbody = document.querySelector('#agents tbody');
const connEl = document.getElementById('connection');

// The token arrives in the URL fragment, which browsers never send to servers or put in logs.
// Keep it for this tab only and take it out of the address bar.
function readToken() {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromHash) {
    sessionStorage.setItem('aw-token', fromHash);
    history.replaceState(null, '', location.pathname);
    return fromHash;
  }
  return sessionStorage.getItem('aw-token');
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  node.dir = 'auto'; // transcripts may be right-to-left, e.g. Arabic
  return node;
}

function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function kTokens(n) {
  if (!n) return '';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function agentRow({ agent: a, depth, children }, group) {
  const tr = el('tr', a.id === selectedId ? `${a.status} selected` : a.status);
  tr.title = a.cwd ?? '';
  tr.dataset.id = a.id;
  tr.tabIndex = 0;

  const name = el('td', 'agent');
  name.classList.add(`depth-${Math.min(depth, 5)}`);
  const toggle = el(children ? 'button' : 'span', 'toggle', children ? (collapsed.has(a.id) ? '▸' : '▾') : '');
  if (children) {
    toggle.type = 'button';
    toggle.setAttribute('aria-label', `${collapsed.has(a.id) ? 'Show' : 'Hide'} subagents`);
    toggle.setAttribute('aria-expanded', String(!collapsed.has(a.id)));
  }
  const label = el('span', 'source', SOURCE_LABEL[a.source] ?? a.source);
  const details = [
    a.role,
    a.model,
    a.pid ? `pid ${a.pid}` : '',
    // Say where a child works when that differs from the group it is shown in.
    (a.repo ?? a.cwd ?? '') !== group.key ? a.project : '',
  ];
  label.append(el('span', 'sub', details.filter(Boolean).join(' · ')));
  name.append(toggle, el('span', `dot ${a.status}`), label);

  tr.append(
    name,
    el('td', '', a.title ?? (a.role ? `Subagent: ${a.role}` : '')),
    el('td', 'status', STATUS_LABEL[a.status] ?? a.status),
    el('td', 'action', a.lastAction ?? ''),
    el('td', 'num', kTokens(a.contextTokens)),
    el('td', 'num', ago(a.lastEventAt)),
  );
  return tr;
}

function groupRow(group) {
  const tr = el('tr', 'group');
  const th = el('th', '', `${group.name}/`);
  th.colSpan = 6;
  th.title = group.key;
  th.append(el('span', 'count', `${group.count} ${group.count === 1 ? 'agent' : 'agents'}`));
  tr.append(th);
  return tr;
}

function render() {
  const groups = buildTree([...agents.values()], collapsed);
  document.getElementById('empty').hidden = groups.length > 0;
  const rows = groups.flatMap((g) => [groupRow(g), ...g.rows.map((r) => agentRow(r, g))]);
  // Rows are rebuilt on every update, so put keyboard focus back where it was.
  const focused = document.activeElement?.dataset?.id;
  tbody.replaceChildren(...rows);
  if (focused) rows.find((r) => r.dataset.id === focused)?.focus();
  renderDetailHead();
}

function renderDetailHead() {
  const a = agents.get(selectedId);
  if (!a) return;
  document.getElementById('detail-title').textContent = a.title ?? 'Untitled';
  document.getElementById('detail-meta').textContent = [
    SOURCE_LABEL[a.source] ?? a.source,
    a.project,
    STATUS_LABEL[a.status] ?? a.status,
    a.tokens?.output ? `${kTokens(a.tokens.output)} tokens out` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const feedEl = document.getElementById('feed');

function feedRow(e) {
  const li = el('li', e.kind);
  const time = new Date(e.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  li.append(el('time', '', time), el('span', '', e.summary));
  return li;
}

function renderFeed() {
  feedEl.replaceChildren(...feed.map(feedRow));
  feedEl.scrollTop = feedEl.scrollHeight;
}

function addToFeed(e) {
  // Follow the newest line only if the reader has not scrolled up.
  const follow = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 40;
  feed.push(e);
  feedEl.append(feedRow(e));
  if (feed.length > MAX_FEED) {
    feed.shift();
    feedEl.firstChild?.remove();
  }
  if (follow) feedEl.scrollTop = feedEl.scrollHeight;
}

const eventKey = (e) => `${e.time}|${e.kind}|${e.summary}`;

async function loadHistory(id) {
  const res = await fetch(`/api/agents/${encodeURIComponent(id)}/events`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok || id !== selectedId) return;
  const history = await res.json();
  if (id !== selectedId) return;
  // Lines that arrived over the stream while we were fetching may or may not be in the reply.
  const known = new Set(history.map(eventKey));
  feed = [...history, ...feed.filter((e) => !known.has(eventKey(e)))].slice(-MAX_FEED);
  renderFeed();
}

function select(id) {
  selectedId = id;
  feed = [];
  renderFeed();
  document.getElementById('detail').hidden = !id;
  document.body.classList.toggle('with-detail', !!id);
  render();
  if (id) void loadHistory(id);
}

tbody.addEventListener('click', (e) => {
  const row = e.target.closest('tr[data-id]');
  if (!row) return;
  if (e.target.closest('button.toggle')) {
    const { id } = row.dataset;
    if (!collapsed.delete(id)) collapsed.add(id);
    render();
    return;
  }
  select(row.dataset.id);
});
tbody.addEventListener('keydown', (e) => {
  // A focused toggle button handles Enter and Space itself.
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('tr[data-id]')) {
    e.preventDefault();
    select(e.target.dataset.id);
  }
});
document.getElementById('detail-close').addEventListener('click', () => select(undefined));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selectedId) select(undefined);
});

function connect() {
  const source = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);

  source.addEventListener('open', () => {
    connEl.textContent = 'live';
    connEl.classList.add('live');
  });
  source.addEventListener('error', () => {
    connEl.textContent = 'reconnecting…';
    connEl.classList.remove('live');
  });
  source.addEventListener('snapshot', (e) => {
    agents.clear();
    for (const a of JSON.parse(e.data)) agents.set(a.id, a);
    // After a reconnect the feed may have missed lines.
    if (selectedId && !agents.has(selectedId)) select(undefined);
    else if (selectedId) select(selectedId);
    else render();
  });
  source.addEventListener('agent', (e) => {
    const a = JSON.parse(e.data);
    agents.set(a.id, a);
    render();
  });
  source.addEventListener('event', (e) => {
    const event = JSON.parse(e.data);
    if (event.agentId === selectedId) addToFeed(event);
  });
  source.addEventListener('removed', (e) => {
    const { id } = JSON.parse(e.data);
    agents.delete(id);
    if (id === selectedId) select(undefined);
    else render();
  });
}

token = readToken();
if (token) {
  connect();
  setInterval(render, 5000); // keep the "Active" column fresh
} else {
  document.getElementById('no-token').hidden = false;
  connEl.textContent = 'not connected';
}
