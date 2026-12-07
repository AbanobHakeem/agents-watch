// AgentWatch list view. All agent text goes through textContent, never innerHTML:
// transcripts can contain anything, including HTML.

const STATUS_ORDER = { waiting: 0, running: 1, unknown: 2, idle: 3, finished: 4 };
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

const agents = new Map();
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

function render() {
  const list = [...agents.values()].sort(
    (a, b) =>
      (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
      (b.lastEventAt ?? '').localeCompare(a.lastEventAt ?? ''),
  );
  document.getElementById('empty').hidden = list.length > 0;

  const rows = list.map((a) => {
    const tr = el('tr', a.status);
    tr.title = a.cwd ?? '';

    const status = el('td', 'status');
    status.append(el('span', `dot ${a.status}`), STATUS_LABEL[a.status] ?? a.status);

    const source = el('td', 'source', SOURCE_LABEL[a.source] ?? a.source);
    source.append(el('span', 'sub', [a.model, a.pid ? `pid ${a.pid}` : ''].filter(Boolean).join(' · ')));

    tr.append(
      status,
      source,
      el('td', '', a.project ?? ''),
      el('td', '', a.title ?? ''),
      el('td', 'action', a.lastAction ?? ''),
      el('td', 'num', kTokens(a.contextTokens)),
      el('td', 'num', ago(a.lastEventAt)),
    );
    return tr;
  });
  tbody.replaceChildren(...rows);
}

function connect(token) {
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
    render();
  });
  source.addEventListener('agent', (e) => {
    const a = JSON.parse(e.data);
    agents.set(a.id, a);
    render();
  });
  source.addEventListener('removed', (e) => {
    agents.delete(JSON.parse(e.data).id);
    render();
  });
}

const token = readToken();
if (token) {
  connect(token);
  setInterval(render, 5000); // keep the "Active" column fresh
} else {
  document.getElementById('no-token').hidden = false;
  connEl.textContent = 'not connected';
}
