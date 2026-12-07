// AgentWatch list view and activity feed. All agent text goes through textContent, never innerHTML:
// transcripts can contain anything, including HTML.

import { agentsToAnnounce } from './notify.js';
import { setUpPhoneDialog } from './phone.js';
import { openTerminal } from './terminal.js';
import { buildTree } from './tree.js';

const STAGES = ['spec', 'plan', 'implement', 'test', 'review', 'merge', 'merged'];
const GATE_FRESH_MS = 7 * 24 * 60 * 60_000;
const GROUP_KEY = 'aw-group';
const DEVICE_KEY = 'aw-device';
/** Only the phone listener is served over HTTPS. */
const onPhone = location.protocol === 'https:';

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
let view = 'activity';
let terminalView;
/** Set after "New agent", until its row arrives. */
let openWhenSeen;
let approvals = [];
let tasks = new Map();
let tasksSeen = false;
let groupBy = localStorage.getItem(GROUP_KEY) === 'task' ? 'task' : 'repo';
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

/** A phone swaps the code from the QR for its own token, and keeps that. */
async function pairPhone() {
  const code = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (!code) return localStorage.getItem(DEVICE_KEY);
  history.replaceState(null, '', location.pathname);
  const device = navigator.userAgent.match(/iPhone|iPad|Android/)?.[0] ?? 'Phone';
  const res = await fetch('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name: device }),
  }).catch(() => undefined);
  if (!res?.ok) return localStorage.getItem(DEVICE_KEY);
  const issued = (await res.json()).token;
  localStorage.setItem(DEVICE_KEY, issued);
  return issued;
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

function money(cost) {
  if (!cost) return '';
  const amount = cost.usd > 0 && cost.usd < 0.01 ? '<$0.01' : `$${cost.usd.toFixed(2)}`;
  return cost.partial ? `${amount}+` : amount;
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
    // In task view the group says this already.
    groupBy === 'repo' && tasks.has(`${a.repo}\n${a.branch}`) ? `${a.branch}: ${a.stage}` : '',
    a.model,
    a.pid ? `pid ${a.pid}` : '',
    // Say where a child works when that differs from the group it is shown in.
    (a.repo ?? a.cwd ?? '') !== group.key.split('\n')[0] && !a.area ? a.project : '',
  ];
  const sub = el('span', 'sub', details.filter(Boolean).join(' · '));
  if (a.tierWarning) {
    const warning = el('span', 'warn', ' ▲ costly model');
    warning.title = a.tierWarning;
    sub.append(warning);
  }
  label.append(sub);
  name.append(toggle, el('span', `dot ${a.status}`), label);

  tr.append(
    name,
    el('td', '', a.title ?? (a.role ? `Subagent: ${a.role}` : '')),
    el('td', 'status', a.blocked ? `needs you: ${a.blocked}` : (STATUS_LABEL[a.status] ?? a.status)),
    el('td', 'action', a.lastAction ?? ''),
    el('td', 'num', kTokens(a.contextTokens)),
    el('td', 'num', money(a.cost)),
    el('td', 'num', ago(a.lastEventAt)),
  );
  return tr;
}

function groupRow(group) {
  const tr = el('tr', 'group');
  const th = el('th', '', group.name);
  th.colSpan = 7;
  th.title = group.key.replace('\n', ' · ');
  th.append(el('span', 'count', `${group.count} ${group.count === 1 ? 'agent' : 'agents'}`));
  const task = groupBy === 'task' ? tasks.get(group.key) : undefined;
  if (task) th.append(pipeline(task), stagePicker(task), el('span', 'count', money(task.cost)));
  tr.append(th);
  return tr;
}

function pipeline(task) {
  const line = el('span', 'pipeline');
  STAGES.forEach((stage, i) => {
    line.append(i ? ' → ' : '', el(stage === task.stage ? 'b' : 'span', '', stage));
  });
  return line;
}

function stagePicker(task) {
  const picker = el('select');
  picker.dataset.task = task.key;
  picker.setAttribute('aria-label', `Stage of ${task.branch}`);
  picker.append(...STAGES.map((s) => new Option(s, s, false, s === task.stage)));
  return picker;
}

async function setStage(key, stage) {
  await post('/api/tasks', { key, stage });
}

function render() {
  // Rebuilding the table would close a stage list you have open.
  if (document.activeElement?.matches('#agents select')) return;
  // An agent with an open request shows as needing you, which also moves it to the top.
  const shown = [...agents.values()].map((a) =>
    approvals.some((r) => forAgent(r, a)) ? { ...a, status: 'waiting', blocked: 'approval' } : a,
  );
  const groups = buildTree(shown, collapsed, groupBy);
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
    a.model,
    a.stage ? `${a.branch}: ${a.stage}` : '',
    a.tokens?.output ? `${kTokens(a.tokens.output)} tokens out` : '',
    a.cost ? `about ${money(a.cost)} at API prices` : '',
    a.tierWarning,
  ]
    .filter(Boolean)
    .join(' · ');
  renderControls(a);
}

const messageEl = document.getElementById('message');
const hintEl = document.getElementById('hint');
const sendButton = document.getElementById('send');
const interruptButton = document.getElementById('interrupt');
const stopButton = document.getElementById('stop');

/** Why a message cannot be sent to this agent, or '' when it can. */
function cannotSend(a) {
  if (!a.terminalId) return 'AgentWatch did not start this agent, so it cannot type into it.';
  if (a.terminalExited) return 'This agent has exited.';
  if (approvals.some((r) => forAgent(r, a))) return 'It is waiting for your decision: see the request above.';
  if (a.blocked) return `It is asking a question: answer it ${onPhone ? 'on the computer' : 'in the Terminal tab'}.`;
  if (a.id.startsWith('term:') && (a.source === 'claude' || a.source === 'codex')) {
    return `No session yet: type your first message ${onPhone ? 'on the computer' : 'in the Terminal tab'}.`;
  }
  return '';
}

function renderControls(a) {
  const owned = !!a.terminalId && !a.terminalExited;
  const reason = cannotSend(a);
  messageEl.disabled = sendButton.disabled = !!reason;
  messageEl.placeholder = reason ? '' : 'Message this agent… (Enter sends, Shift+Enter for a new line)';
  interruptButton.disabled = !owned;
  // Other Claude sessions can be stopped by ending their process; subagents have none.
  stopButton.disabled = !owned && !(a.source === 'claude' && a.pid && a.status !== 'finished');
  hintEl.textContent = hintEl.dataset.error || reason;
  hintEl.classList.toggle('error', !!hintEl.dataset.error);

  const goalEl = document.getElementById('goal');
  goalEl.hidden = !a.goal;
  goalEl.textContent = a.goal ? `Goal: ${a.goal}` : '';

  // A phone never gets the terminal: typing there could do anything.
  const available = { activity: true, plan: !!a.hasPlan, terminal: !!a.terminalId && !onPhone };
  document.getElementById('tabs').hidden = !available.plan && !available.terminal;
  for (const b of document.querySelectorAll('#tabs button')) b.hidden = !available[b.dataset.view];
  showView(available[view] ? view : 'activity', a.terminalId);
  if (a.hasPlan && view === 'plan') void loadPlan(a);
}

const planEl = document.getElementById('plan');
let planShown;

/** Fetched again whenever the agent does something, since it may have edited the plan. */
async function loadPlan(a) {
  const key = `${a.id}|${a.lastEventAt}`;
  if (key === planShown) return;
  planShown = key;
  const res = await fetch(`/api/agents/${encodeURIComponent(a.id)}/plan`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (a.id !== selectedId) return;
  planEl.textContent = res.ok ? (await res.json()).text : 'The plan could not be read.';
}

function showView(next, terminalId) {
  const terminal = next === 'terminal' && terminalId;
  const plan = next === 'plan';
  feedEl.hidden = !!terminal || plan;
  planEl.hidden = !plan;
  document.getElementById('terminal').hidden = !terminal;
  document.getElementById('detail').classList.toggle('with-terminal', !!terminal);
  for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-pressed', String(b.dataset.view === next));
  if (terminalView && terminalView.id !== terminalId) closeTerminal();
  if (terminal && !terminalView) terminalView = openTerminal(document.getElementById('terminal'), terminalId, token);
}

function closeTerminal() {
  terminalView?.close();
  terminalView = undefined;
}

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function control(action, body) {
  const id = selectedId;
  delete hintEl.dataset.error;
  try {
    await post(`/api/agents/${encodeURIComponent(id)}/${action}`, body);
    return true;
  } catch (err) {
    if (id === selectedId) hintEl.dataset.error = err.message;
    return false;
  } finally {
    renderDetailHead();
  }
}

document.getElementById('compose').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = messageEl.value.trim();
  if (!text) return;
  if (await control('message', { text })) messageEl.value = '';
});
messageEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    document.getElementById('compose').requestSubmit();
  }
});
interruptButton.addEventListener('click', () => void control('interrupt'));

// Stopping takes two clicks; browser confirm() dialogs would freeze the live page.
let armed;
function disarm() {
  clearTimeout(armed);
  armed = undefined;
  stopButton.textContent = 'Stop';
}
stopButton.addEventListener('click', () => {
  if (!armed) {
    stopButton.textContent = 'Click again to stop';
    armed = setTimeout(disarm, 3000);
    return;
  }
  disarm();
  void control('stop');
});

document.getElementById('tabs').addEventListener('click', (e) => {
  const next = e.target.dataset.view;
  if (!next) return;
  view = next;
  renderDetailHead();
  if (next === 'terminal') terminalView?.focus();
  else if (next === 'activity') feedEl.scrollTop = feedEl.scrollHeight;
});

const newDialog = document.getElementById('new-dialog');
const newError = document.getElementById('new-error');
const newButton = document.getElementById('new-agent');

newButton.addEventListener('click', () => {
  const folders = [...new Set([...agents.values()].map((a) => a.cwd).filter(Boolean))].sort();
  document.getElementById('folders').replaceChildren(...folders.map((f) => new Option(f, f)));
  newError.textContent = '';
  newDialog.showModal();
});
document.getElementById('new-cancel').addEventListener('click', () => newDialog.close());
document.getElementById('new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    const terminal = await post('/api/terminals', { command: form.get('command'), cwd: form.get('cwd').trim() });
    newDialog.close();
    openWhenSeen = terminal.id;
    openStarted();
  } catch (err) {
    newError.textContent = err.message;
  }
});

/** Show the terminal of a just-started agent as soon as its row exists. */
function openStarted() {
  const a = openWhenSeen && [...agents.values()].find((x) => x.terminalId === openWhenSeen);
  if (!a) return;
  openWhenSeen = undefined;
  view = 'terminal';
  select(a.id);
  terminalView?.focus();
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
  if (id !== selectedId) {
    messageEl.value = '';
    planEl.textContent = '';
    planShown = undefined;
    delete hintEl.dataset.error;
    disarm();
    // Stay on the terminal when the same agent only got a new row id.
    if (agents.get(id)?.terminalId !== terminalView?.id) closeTerminal();
  }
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
  // Inside the terminal and the message box, Escape belongs to them.
  if (e.key === 'Escape' && selectedId && !newDialog.open && !e.target.closest('#terminal, #message')) {
    select(undefined);
  }
});

tbody.addEventListener('change', async (e) => {
  const key = e.target.dataset.task;
  if (!key) return;
  const stage = e.target.value;
  e.target.blur();
  await setStage(key, stage).catch(() => {});
  render();
});
tbody.addEventListener('focusout', (e) => {
  if (e.target.matches('select')) setTimeout(render);
});

const groupButton = document.getElementById('group-by');
const renderGroupButton = () => groupButton.setAttribute('aria-pressed', String(groupBy === 'task'));
groupButton.addEventListener('click', () => {
  groupBy = groupBy === 'task' ? 'repo' : 'task';
  localStorage.setItem(GROUP_KEY, groupBy);
  renderGroupButton();
  render();
});
renderGroupButton();

const requestsEl = document.getElementById('requests');
const cards = new Map();

const forAgent = (r, a) => r.agentId === a.id || (!!r.terminalId && r.terminalId === a.terminalId);

function requestCard(r) {
  const card = el('article', 'request');
  const a = [...agents.values()].find((x) => forAgent(r, x));
  const who = [SOURCE_LABEL[a?.source] ?? 'An agent', a?.project, a?.title].filter(Boolean).join(' · ');
  const buttons = el('div', 'actions');
  const answer = (label, decision, enabled) => {
    const b = el('button', decision, label);
    b.type = 'button';
    b.disabled = true;
    // A card that has just appeared under the pointer must not take a click meant for another.
    if (enabled) setTimeout(() => (b.disabled = false), 700);
    b.addEventListener('click', async () => {
      try {
        await post(`/api/approvals/${r.id}`, { decision });
      } catch (err) {
        note.textContent = err.message;
      }
    });
    buttons.append(b);
  };
  answer('Approve', 'allow', r.canApprove);
  answer('Deny', 'deny', r.canDeny);
  if (a) {
    const show = el('button', 'show', 'Show agent');
    show.type = 'button';
    show.addEventListener('click', () => select([...agents.values()].find((x) => forAgent(r, x))?.id));
    buttons.append(show);
  }
  const note = el('p', 'sub', r.canApprove ? '' : 'Answer this one in the agent’s own window.');
  if (r.gate) card.classList.add('gate');
  card.append(el('h3', '', `${who} wants to ${r.summary}`), el('pre', '', r.detail), buttons, note);
  return card;
}

/** The second human gate: a reviewed task waits for you to merge it. */
function mergeCard(task) {
  const card = el('article', 'request gate');
  const buttons = el('div', 'actions');
  const note = el('p', 'sub');
  for (const [label, stage, style] of [['I merged it', 'merged', 'allow'], ['Not yet', 'implement', '']]) {
    const b = el('button', style, label);
    b.type = 'button';
    b.disabled = true;
    setTimeout(() => (b.disabled = false), 700);
    b.addEventListener('click', () => void setStage(task.key, stage).catch((err) => (note.textContent = err.message)));
    buttons.append(b);
  }
  const folder = task.repo.split(/[\\/]+/).filter(Boolean).at(-1);
  card.append(
    el('h3', '', `${folder} · ${task.branch}: review finished. Merge?`),
    el('p', '', [
      'Check that the pull request is green, then merge it where you normally do. AgentWatch does not merge or read CI.',
      task.cost ? `Spent so far: about ${money(task.cost)}.` : '',
    ].join(' ')),
    buttons,
    note,
  );
  return card;
}

const mergeGates = () =>
  [...tasks.values()].filter((t) => t.stage === 'merge' && Date.now() - Date.parse(t.updatedAt) < GATE_FRESH_MS);

function renderRequests() {
  const wanted = new Map([
    ...approvals.map((r) => [r.id, () => requestCard(r)]),
    ...mergeGates().map((t) => [`task:${t.key}`, () => mergeCard(t)]),
  ]);
  for (const [id, card] of cards) {
    if (!wanted.has(id)) {
      card.remove();
      cards.delete(id);
    }
  }
  // Existing cards are left in place, so nothing moves while you read one.
  for (const [id, make] of wanted) {
    if (cards.has(id)) continue;
    const card = make();
    cards.set(id, card);
    requestsEl.append(card);
  }
  document.title = wanted.size ? `(${wanted.size}) AgentWatch` : 'AgentWatch';
}

const notifyButton = document.getElementById('notify');
const NOTIFY_KEY = 'aw-notify';
const notifying = () => localStorage.getItem(NOTIFY_KEY) === 'on' && Notification.permission === 'granted';

function renderNotifyButton() {
  const on = notifying();
  notifyButton.textContent = `Notifications: ${on ? 'on' : 'off'}`;
  notifyButton.setAttribute('aria-pressed', String(on));
}

notifyButton.addEventListener('click', async () => {
  if (notifying()) localStorage.setItem(NOTIFY_KEY, 'off');
  else if ((await Notification.requestPermission()) === 'granted') localStorage.setItem(NOTIFY_KEY, 'on');
  renderNotifyButton();
  if (Notification.permission === 'denied') notifyButton.textContent = 'Notifications are blocked by the browser';
});

/** Only while you are looking elsewhere. Commands and prompts are left out: they may show on a lock screen. */
function notify(title, body, tag, agentId) {
  if (!notifying() || (document.visibilityState === 'visible' && document.hasFocus())) return;
  const n = new Notification(title, { body, tag });
  n.onclick = () => {
    window.focus();
    if (agentId && agents.has(agentId)) select(agentId);
    n.close();
  };
}

const describeAgent = (a) => [SOURCE_LABEL[a?.source], a?.project, a?.title].filter(Boolean).join(' · ');

function connect() {
  const source = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);

  source.addEventListener('open', () => {
    connEl.textContent = 'live';
    connEl.classList.add('live');
  });
  source.addEventListener('error', async () => {
    connEl.textContent = 'reconnecting…';
    connEl.classList.remove('live');
    if (!onPhone) return;
    // Removed on the computer: forget the token and say so, instead of retrying for ever.
    const res = await fetch('/api/agents', { headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
    if (res?.status !== 401) return;
    source.close();
    localStorage.removeItem(DEVICE_KEY);
    showNotPaired();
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
    for (const reason of agentsToAnnounce(agents.get(a.id), a)) notify(reason, describeAgent(a), a.id, a.id);
    agents.set(a.id, a);
    render();
    openStarted();
  });
  source.addEventListener('event', (e) => {
    const event = JSON.parse(e.data);
    if (event.agentId === selectedId) addToFeed(event);
  });
  source.addEventListener('models', (e) => {
    const models = JSON.parse(e.data);
    const line = document.getElementById('models');
    line.hidden = !models.length;
    line.textContent = `Local models loaded: ${models.join(', ')}`;
  });
  source.addEventListener('tasks', (e) => {
    const { tasks: next, week } = JSON.parse(e.data);
    const before = new Set(mergeGates().map((t) => t.key));
    tasks = new Map(next.map((t) => [t.key, t]));
    for (const t of mergeGates()) {
      if (tasksSeen && !before.has(t.key)) notify('A task is ready to merge', t.branch, t.key);
    }
    tasksSeen = true;
    const line = document.getElementById('week');
    line.hidden = !week?.merged;
    const each = week?.costPerMerge === undefined ? '' : `, about ${money({ usd: week.costPerMerge })} each`;
    line.textContent = `Merged in 7 days: ${week?.merged}${each}`;
    renderRequests();
    render();
  });
  source.addEventListener('approvals', (e) => {
    const next = JSON.parse(e.data);
    for (const r of next) {
      if (approvals.some((old) => old.id === r.id)) continue;
      const a = [...agents.values()].find((x) => forAgent(r, x));
      notify('An agent is waiting for your decision', describeAgent(a), r.id, a?.id);
    }
    approvals = next;
    renderRequests();
    render();
  });
  source.addEventListener('removed', (e) => {
    const { id } = JSON.parse(e.data);
    const { terminalId } = agents.get(id) ?? {};
    agents.delete(id);
    // A new terminal's placeholder row is replaced by its real session: move over to it.
    if (id === selectedId) select(terminalId && [...agents.values()].find((a) => a.terminalId === terminalId)?.id);
    else render();
  });
}

function showNotPaired() {
  agents.clear();
  approvals = [];
  tasks = new Map();
  select(undefined);
  renderRequests();
  document.getElementById('empty').hidden = true;
  document.getElementById('list').hidden = true;
  document.getElementById('not-paired').hidden = false;
  connEl.textContent = 'not connected';
}

// Scanning a new code while the page is open only changes the part after "#".
if (onPhone) addEventListener('hashchange', () => location.reload());
token = onPhone ? await pairPhone() : readToken();
if (token) {
  connect();
  // Starting agents, notifications and pairing stay on the computer.
  if (!onPhone) {
    newButton.hidden = false;
    setUpPhoneDialog(token, post);
    if ('Notification' in window) {
      notifyButton.hidden = false;
      renderNotifyButton();
    }
  }
  setInterval(render, 5000); // keep the "Active" column fresh
} else if (onPhone) {
  showNotPaired();
} else {
  document.getElementById('no-token').hidden = false;
  connEl.textContent = 'not connected';
}
