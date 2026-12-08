// AgentWatch card view and activity feed. All agent text goes through textContent, never innerHTML:
// transcripts can contain anything, including HTML.

import { avatar, setState } from './icons.js';
import { agentsToAnnounce } from './notify.js';
import { setUpPhoneDialog } from './phone.js';
import { nameOf, stateOf } from './state.js';
import { openTerminal } from './terminal.js';
import { createTour } from './tour.js';
import { buildTree } from './tree.js';
import { chartForest, isMember, nodeLabel, renderChart } from './chart.js';
import { renderThreads } from './threads.js';
import { createMemoryView } from './memory.js';
import { createWorld } from './world.js';
import { meetingsNow } from './world-logic.js';
import { matchCommands, slashQuery } from './complete.js';
import { play, setSoundsOn, soundForChange, soundsOn, unlockSounds } from './sounds.js';
import { VOICE_LANGUAGES, canDictate, canRead, createDictation, readingAloud, setReadingAloud, setVoiceLanguage, speak, stopSpeaking, voiceLanguage } from './voice.js';

const STAGES = ['spec', 'plan', 'implement', 'test', 'review', 'merge', 'merged'];
const GATE_FRESH_MS = 7 * 24 * 60 * 60_000;
const GROUP_KEY = 'aw-group';
/** The first time, the loading screen stays long enough to be seen. */
const FIRST_SPLASH_MS = 1800;
const LAYOUT_KEY = 'aw-layout';
const DEVICE_KEY = 'aw-device';
/** Only the phone listener is served over HTTPS. */
const onPhone = location.protocol === 'https:';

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
/** Roles and reporting lines. */
let company = { roles: [], reportsTo: {} };
/** Messages between agents. */
let conversations = { paused: false, threads: [], errands: [], listening: [], antigravity: false };
let meetingTimer;
/** Set while a card is being dragged in the chart, so redrawing does not drop it. */
let draggingInChart = false;
let chartError = '';
let chartErrorTimer;
let groupBy = localStorage.getItem(GROUP_KEY) === 'task' ? 'task' : 'repo';
const listEl = document.getElementById('agents');
const worldEl = document.getElementById('world');
const LAYOUTS = ['world', 'watch', 'cards', 'chart', 'memory'];
let layout = LAYOUTS.includes(localStorage.getItem(LAYOUT_KEY)) ? localStorage.getItem(LAYOUT_KEY) : 'world';
/** World and Watch are the same office in different dress. */
const inOffice = () => layout === 'world' || layout === 'watch';
const chartEl = document.getElementById('chart');
const memoryEl = document.getElementById('memory');
const world = createWorld(worldEl, {
  onSelect: (id) => select(id),
  sourceLabel: (source) => SOURCE_LABEL[source] ?? source,
});
/** What arrived for each agent since you last opened it. */
const unread = new Map();
/** Elements are kept between updates, so animations carry on instead of starting over. */
const nodes = new Map();
const cardEls = new Map();
const groupEls = new Map();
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
  const params = new URLSearchParams(location.hash.slice(1));
  // The Android app pairs by itself and hands the page its token this way, in the fragment.
  const given = params.get('device');
  if (given) {
    history.replaceState(null, '', location.pathname);
    localStorage.setItem(DEVICE_KEY, given);
    return given;
  }
  const code = params.get('pair');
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

/** An element that holds others. Only text gets dir="auto", or right-to-left text would flip the layout. */
function box(tag, className, ...children) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

/** Puts exactly these children in this order, moving only the ones that are out of place. */
function arrange(parent, children) {
  children.forEach((child, i) => {
    if (parent.children[i] !== child) parent.insertBefore(child, parent.children[i] ?? null);
  });
  while (parent.children.length > children.length) parent.lastElementChild.remove();
}

function makeNode(a) {
  const parts = {
    avatar: avatar(a.source),
    title: el('div', 'title'),
    meta: el('span', 'meta'),
    warn: el('span', 'warn'),
    action: el('div', 'action'),
    status: el('span', 'status'),
    stats: el('span', 'stats'),
    toggle: el('button', 'toggle'),
  };
  parts.toggle.type = 'button';
  const node = box(
    'div',
    'node',
    parts.avatar,
    box(
      'div',
      'body',
      parts.title,
      box('div', 'sub', parts.meta, parts.warn),
      parts.action,
      box('div', 'foot', parts.status, parts.stats, parts.toggle),
    ),
  );
  node.dataset.id = a.id;
  node.tabIndex = 0;
  node.setAttribute('role', 'button');
  node.parts = parts;
  return node;
}

function agentNode({ agent: a, depth, children }, group) {
  let node = nodes.get(a.id);
  if (!node) nodes.set(a.id, (node = makeNode(a)));
  const { parts } = node;
  const news = unread.get(a.id);
  const state = stateOf(a, news);
  node.title = a.cwd ?? '';
  node.dataset.state = state.name;
  node.classList.toggle('child', depth > 0);
  node.classList.toggle('deeper', depth > 1);
  node.classList.toggle('selected', a.id === selectedId);
  node.classList.toggle('unread', !!news);
  setState(parts.avatar, state, news?.count);

  setText(parts.title, nameOf(a));
  const details = [
    SOURCE_LABEL[a.source] ?? a.source,
    a.role,
    // In task view the group says this already.
    groupBy === 'repo' && tasks.has(`${a.repo}\n${a.branch}`) ? `${a.branch}: ${a.stage}` : '',
    a.model,
    a.pid ? `pid ${a.pid}` : '',
    // Say where a child works when that differs from the group it is shown in.
    (a.repo ?? a.cwd ?? '') !== group.key.split('\n')[0] && !a.area ? a.project : '',
  ];
  setText(parts.meta, details.filter(Boolean).join(' · '));
  setText(parts.warn, a.tierWarning ? ' ▲ costly model' : '');
  parts.warn.title = a.tierWarning ?? '';

  if (parts.action.textContent !== (a.lastAction ?? '')) {
    parts.action.textContent = a.lastAction ?? '';
    restart(parts.action, 'arrived');
  }
  setText(parts.status, state.label);
  const context = kTokens(a.contextTokens);
  setText(parts.stats, [context && `${context} context`, money(a.cost), ago(a.lastEventAt)].filter(Boolean).join(' · '));

  parts.toggle.hidden = !children;
  if (children) {
    const closed = collapsed.has(a.id);
    setText(parts.toggle, `${closed ? '▸' : '▾'} ${children} ${children === 1 ? 'subagent' : 'subagents'}`);
    parts.toggle.setAttribute('aria-expanded', String(!closed));
  }
  return node;
}

/** Play a CSS animation from the start, even if it is already on the element. */
function restart(node, name) {
  node.classList.remove(name);
  void node.offsetWidth;
  node.classList.add(name);
}

/** Light an agent up when something worth a look arrives. */
const lit = new Map();
function lightUp(id) {
  const node = nodes.get(id);
  if (Date.now() - (lit.get(id) ?? 0) < 1500) return;
  lit.set(id, Date.now());
  world.flash(id);
  if (node) restart(node, 'flash');
}

function groupSection(group) {
  let section = groupEls.get(group.key);
  if (!section) {
    section = box('section', 'group', box('h2', 'group-head'), box('div', 'cards'));
    groupEls.set(group.key, section);
  }
  const [head, grid] = section.children;
  const task = groupBy === 'task' ? tasks.get(group.key) : undefined;
  const signature = JSON.stringify([group.name, group.count, task?.stage, task?.cost]);
  if (head.dataset.signature !== signature) {
    head.dataset.signature = signature;
    head.title = group.key.replace('\n', ' · ');
    head.replaceChildren(el('span', '', group.name));
    head.append(el('span', 'count', `${group.count} ${group.count === 1 ? 'agent' : 'agents'}`));
    if (task) head.append(pipeline(task), stagePicker(task), el('span', 'count', money(task.cost)));
  }

  // Each top-level agent gets a card, with its subagents inside it.
  const cards = [];
  let members;
  for (const row of group.rows) {
    if (row.depth === 0 || !members) cards.push((members = []));
    members.push(agentNode(row, group));
  }
  arrange(
    grid,
    cards.map((list) => {
      const id = list[0].dataset.id;
      let card = cardEls.get(id);
      if (!card) cardEls.set(id, (card = box('article', 'card')));
      arrange(card, list);
      card.dataset.state = list.some((n) => n.dataset.state === 'asking') ? 'asking' : list[0].dataset.state;
      return card;
    }),
  );
  return section;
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
  // Rebuilding a group would close a stage list you have open.
  if (document.activeElement?.matches('#agents select')) return;
  // An agent with an open request shows as needing you, which also moves it to the top.
  const shown = [...agents.values()].map((a) =>
    approvals.some((r) => forAgent(r, a)) ? { ...a, status: 'waiting', blocked: 'approval' } : a,
  );
  const groups = buildTree(shown, collapsed, groupBy);
  document.getElementById('empty').hidden = groups.length > 0;
  // Moving an element drops keyboard focus, so put it back.
  const focused = document.activeElement;
  listEl.hidden = layout !== 'cards';
  worldEl.hidden = !inOffice();
  chartEl.hidden = layout !== 'chart';
  memoryEl.hidden = layout !== 'memory';
  worldEl.dataset.skin = layout;
  // In the office everyone is shown: collapsing is for the cards.
  if (inOffice()) world.render(buildTree(shown, new Set(), groupBy), { selectedId, unread, meetings: meetings(shown) });
  else if (layout === 'cards') arrange(listEl, groups.map(groupSection));
  else if (layout === 'chart' && !draggingInChart) drawChart(shown);
  if (focused?.isConnected && listEl.contains(focused) && focused !== document.activeElement) focused.focus();
  for (const map of [nodes, cardEls]) for (const [id] of map) if (!agents.has(id)) map.delete(id);
  for (const [key, section] of groupEls) if (!section.isConnected) groupEls.delete(key);
  renderSummary(shown);
  renderDetailHead();
  soundChanges(shown);
}

/** Who is talking now, and a redraw for when the first of those meetings breaks up. */
function meetings(shown) {
  const free = new Set(shown.filter((a) => a.status !== 'finished' && !a.blocked).map((a) => a.id));
  const now = meetingsNow(conversations.threads, (id) => free.has(id));
  clearTimeout(meetingTimer);
  if (now.length) meetingTimer = setTimeout(render, Math.min(...now.map((m) => m.until)) - Date.now() + 50);
  const roleOf = (id) => company.roles.find((r) => r.holder === id)?.title;
  return now.map((m) => ({ ...m, roles: [roleOf(m.left), roleOf(m.right)] }));
}

// Changes to memory are for the computer; the phone may read it.
const memoryView = createMemoryView(memoryEl, {
  projects: () => [...new Set([...agents.values()].map((a) => a.repo ?? a.cwd).filter(Boolean))].sort(),
  ...(!onPhone && {
    add: (text, project) => post('/api/memory/add', { text, project }),
    edit: (id, patch) => post(`/api/memory/${id}/edit`, patch),
    remove: (id) => post(`/api/memory/${id}/delete`, {}),
    setDigests: (by) => post('/api/memory/digests', { by }),
    models: async () => {
      const res = await fetch('/api/local', { headers: { Authorization: `Bearer ${token}` } });
      return res.ok ? ((await res.json()).models ?? []) : [];
    },
    removeLog: (id) => post(`/api/memory/log/${id}/delete`, {}),
    clearLog: () => post('/api/memory/log/clear', {}),
    exportAll: async () => {
      const res = await fetch('/api/memory/export', { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error('Could not export');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await res.blob());
      link.download = 'agentwatch-memory.md';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    },
  }),
});

function drawChart(shown) {
  const focusedNode = chartEl.contains(document.activeElement) ? document.activeElement.dataset.node : undefined;
  const forest = chartForest(shown, company);
  renderChart(chartEl, forest, {
    avatar,
    stateOf: (a) => stateOf(a),
    nameOf,
    sourceLabel: (source) => SOURCE_LABEL[source] ?? source,
    selectedId,
    onSelect: (id) => select(id),
    onMove: (node, manager) => void changeChart('/api/company/manager', { node, manager }),
    onDeleteRole: (id) => void changeChart(`/api/company/roles/${encodeURIComponent(id)}/delete`, {}),
    // Agents are started on the computer, not from a phone.
    ...(!onPhone && {
      onHire: (title) => openNewAgent(title ?? '', true),
      onResume: (id) => void changeChart(`/api/agents/${encodeURIComponent(id)}/continue`, {}),
      onAutoResume: (id, on) => void changeChart(`/api/company/roles/${encodeURIComponent(id)}/resume`, { on }),
      onMayHire: (id, on) => void changeChart(`/api/company/roles/${encodeURIComponent(id)}/hiring`, { on }),
    }),
  });
  renderThreads(chartEl, conversations, {
    onOpen: (id) => select(id),
    // A role is called by its title; an agent by its name.
    name: (key) => {
      const role = forest.nodes.get(key)?.role;
      if (role) return role.title;
      const a = agents.get(key.slice('agent:'.length));
      return a ? nameOf(a) : 'An agent no longer listed';
    },
    recipient: (key) => {
      const a = forest.nodes.get(key)?.agent;
      return a && a.status !== 'finished' ? agents.get(a.id) : undefined;
    },
    time: (iso) => `${ago(iso)} ago`,
    // Pausing is for the computer, like the rest of the chart's changes.
    onPause: onPhone ? undefined : (paused) => void changeChart('/api/company/pause', { paused }),
  });
  if (chartError) chartEl.prepend(el('p', 'error', chartError));
  if (focusedNode) chartEl.querySelector(`[data-node="${CSS.escape(focusedNode)}"]`)?.focus();
}

async function changeChart(path, body) {
  try {
    await post(path, body);
    chartError = '';
  } catch (err) {
    chartError = `Could not change the chart: ${err.message}`;
    clearTimeout(chartErrorTimer);
    chartErrorTimer = setTimeout(() => {
      chartError = '';
      render();
    }, 6000);
  }
  render();
}
chartEl.addEventListener('dragstart', () => (draggingInChart = true));
chartEl.addEventListener('dragend', () => {
  draggingInChart = false;
  render();
});

/** The chart node of an agent: its role when it holds one, else itself. */
const nodeOfAgent = (id) => {
  const role = company.roles.find((r) => r.holder === id);
  return role ? `role:${role.id}` : `agent:${id}`;
};

// Role and manager, under the agent's name. Changing them is for the computer, not the phone.
const orgLine = document.getElementById('org-line');
const orgRole = document.getElementById('org-role');
const orgRoleEdit = document.getElementById('org-role-edit');
const orgManager = document.getElementById('org-manager');
let editingRole = false;

function renderOrgLine(a) {
  const member = isMember(a) && !a.id.startsWith('term:');
  orgLine.hidden = onPhone || !member;
  if (orgLine.hidden) return;
  const role = company.roles.find((r) => r.holder === a.id);
  if (!editingRole) {
    setText(orgRole, role ? role.title : 'none');
    orgRole.title = role?.charter ?? '';
    setText(orgRoleEdit, role ? 'Change' : 'Set role');
  }
  if (document.activeElement === orgManager) return; // rebuilding would close the open list
  const forest = chartForest([...agents.values()], company);
  const mine = nodeOfAgent(a.id);
  // Not itself, and not anyone below it, which would make a loop.
  const below = new Set([mine]);
  const walk = (n) => n.children.forEach((c) => (below.add(c.key), walk(c)));
  const own = forest.nodes.get(mine);
  if (own) walk(own);
  const choices = [...forest.nodes.values()].filter((n) => !below.has(n.key));
  const current = company.reportsTo[mine] ?? '';
  orgManager.replaceChildren(
    new Option('Nobody', '', false, !current),
    ...choices.map((n) => new Option(nodeLabel(n, nameOf), n.key, false, n.key === current)),
  );
}

orgManager.addEventListener('change', async () => {
  const a = agents.get(selectedId);
  if (!a) return;
  try {
    await post('/api/company/manager', { node: nodeOfAgent(a.id), manager: orgManager.value || null });
  } catch (err) {
    hintEl.dataset.error = `Could not change who it reports to: ${err.message}`;
    renderDetailHead();
  }
});

orgRoleEdit.addEventListener('click', () => {
  const a = agents.get(selectedId);
  if (!a || editingRole) return;
  editingRole = true;
  const id = a.id;
  const before = company.roles.find((r) => r.holder === id)?.title ?? '';
  const input = el('input');
  input.id = 'org-role-input';
  input.value = before;
  input.placeholder = 'e.g. CTO';
  input.maxLength = 40;
  input.setAttribute('aria-label', 'Role for this agent; empty for none');
  orgRole.replaceChildren(input);
  orgRoleEdit.hidden = true;
  input.focus();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    editingRole = false;
    orgRoleEdit.hidden = false;
    if (save && input.value.trim() !== before) {
      try {
        await post('/api/company/role', { agent: id, title: input.value });
      } catch (err) {
        hintEl.dataset.error = `Could not set the role: ${err.message}`;
      }
    }
    if (id === selectedId) renderDetailHead();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); void finish(false); }
  });
  input.addEventListener('blur', () => void finish(true));
});

// Sound effects follow what changed since the last look. The first look after connecting is silent.
const heard = new Map();
let quietLook = true;
function soundChanges(shown) {
  const audible = !quietLook && inOffice();
  quietLook = false;
  const seen = new Set();
  for (const a of shown) {
    const now = stateOf(a).name;
    seen.add(a.id);
    if (audible) {
      const sound = soundForChange(heard.get(a.id), now);
      if (sound) play(sound);
    }
    heard.set(a.id, now);
  }
  for (const id of heard.keys()) {
    if (seen.has(id)) continue;
    heard.delete(id);
    if (audible) play('leave');
  }
}
const soundsButton = document.getElementById('sounds');
const renderSoundsButton = () => {
  soundsButton.textContent = soundsOn() ? '🔊' : '🔇';
  soundsButton.setAttribute('aria-pressed', String(soundsOn()));
  soundsButton.setAttribute('aria-label', soundsOn() ? 'Sound effects: on' : 'Sound effects: off');
  soundsButton.hidden = !inOffice();
};
soundsButton.addEventListener('click', () => {
  setSoundsOn(!soundsOn());
  renderSoundsButton();
  unlockSounds();
  play('select');
});
// Browsers allow sound only after you have used the page.
for (const kind of ['pointerdown', 'keydown']) document.addEventListener(kind, unlockSounds, { capture: true });

const summaryEl = document.getElementById('summary');

/** How many are asking, waiting and working. Pressing one opens the first of them. */
function renderSummary(shown) {
  const chips = [
    ['asking', 'asking you'],
    ['turn', 'your turn'],
    ['working', 'working'],
  ].flatMap(([name, label]) => {
    const found = shown.filter((a) => stateOf(a).name === name);
    if (!found.length) return [];
    const chip = el('button', `chip ${name}`, `${found.length} ${label}`);
    chip.type = 'button';
    chip.dataset.open = found[0].id;
    return [chip];
  });
  // Finished agents pile up: one click (and a second to confirm) takes them all off the page.
  const done = shown.filter((a) => stateOf(a).name === 'done');
  if (done.length) {
    const clear = el('button', 'chip clear', clearArmed ? `Click again to remove ${done.length}` : `Remove ${done.length} finished`);
    clear.type = 'button';
    clear.dataset.clear = done.map((a) => a.id).join('\n');
    chips.push(clear);
  }
  const signature = chips.map((c) => `${c.textContent}|${c.dataset.open ?? c.dataset.clear}`).join();
  if (summaryEl.dataset.signature === signature) return;
  summaryEl.dataset.signature = signature;
  summaryEl.replaceChildren(...chips);
}

let clearArmed;
summaryEl.addEventListener('click', async (e) => {
  const ids = e.target.dataset.clear?.split('\n');
  if (ids) {
    if (!clearArmed) {
      clearArmed = setTimeout(() => {
        clearArmed = undefined;
        render();
      }, 3000);
      return render();
    }
    clearTimeout(clearArmed);
    clearArmed = undefined;
    for (const id of ids) await post(`/api/agents/${encodeURIComponent(id)}/remove`).catch(() => {});
    return render();
  }
  const id = e.target.dataset.open;
  if (!id) return;
  select(id);
  (inOffice() ? worldEl.querySelector(`[data-id="${CSS.escape(id)}"]`) : nodes.get(id))?.scrollIntoView({ block: 'nearest' });
});

function renderDetailHead() {
  const a = agents.get(selectedId);
  if (!a) return;
  const asking = approvals.some((r) => forAgent(r, a));
  const state = stateOf(asking ? { ...a, blocked: 'approval' } : a);
  const slot = document.getElementById('detail-avatar');
  if (slot.dataset.source !== a.source) {
    slot.dataset.source = a.source;
    slot.replaceChildren(avatar(a.source));
  }
  setState(slot.firstChild, state);
  if (!renaming) document.getElementById('detail-title').textContent = nameOf(a);
  document.getElementById('detail-meta').textContent = [
    a.name && a.title ? `“${a.title}”` : '',
    SOURCE_LABEL[a.source] ?? a.source,
    a.project,
    state.label,
    a.model,
    a.stage ? `${a.branch}: ${a.stage}` : '',
    a.tokens?.output ? `${kTokens(a.tokens.output)} tokens out` : '',
    a.cost ? `about ${money(a.cost)} at API prices` : '',
    a.tierWarning,
  ]
    .filter(Boolean)
    .join(' · ');
  renderOrgLine(a);
  renderControls(a);
}

// Renaming: the title turns into a text box. Enter or leaving it saves; Escape cancels; empty goes back to the title.
let renaming = false;
const titleEl = document.getElementById('detail-title');
const renameButton = document.getElementById('rename');
renameButton.addEventListener('click', () => {
  const a = agents.get(selectedId);
  if (!a || renaming) return;
  renaming = true;
  const id = a.id;
  const input = el('input');
  input.id = 'rename-input';
  input.value = a.name ?? '';
  input.placeholder = a.title ?? 'Name this agent';
  input.maxLength = 60;
  input.setAttribute('aria-label', 'Name for this agent');
  titleEl.replaceChildren(input);
  renameButton.hidden = true;
  input.focus();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    renaming = false;
    renameButton.hidden = false;
    if (save && input.value.trim() !== (a.name ?? '')) {
      try {
        await post(`/api/agents/${encodeURIComponent(id)}/name`, { name: input.value });
      } catch (err) {
        hintEl.dataset.error = `Could not rename: ${err.message}`;
      }
    }
    if (id === selectedId) renderDetailHead();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); void finish(false); }
  });
  input.addEventListener('blur', () => void finish(true));
});

const messageEl = document.getElementById('message');
const hintEl = document.getElementById('hint');
const sendButton = document.getElementById('send');
const interruptButton = document.getElementById('interrupt');
const stopButton = document.getElementById('stop');

/** Conversations that can be reopened inside AgentWatch: Claude Code and Codex sessions, not subagents. */
const canContinue = (a) => !onPhone && new RegExp(`^${a.source}:[0-9a-f-]{36}$`, 'i').test(a.id) && ['claude', 'codex'].includes(a.source);

/** Why a message cannot be sent to this agent, or '' when it can. */
function cannotSend(a) {
  // One AgentWatch runs itself takes messages at any time, and queues them.
  if (a.hosted) return a.status === 'finished' ? 'This agent was stopped.' : '';
  if (!a.terminalId) return 'AgentWatch did not start this agent, so it cannot type into it.';
  if (a.terminalExited) return 'This agent has exited.';
  if (approvals.some((r) => forAgent(r, a))) return 'It is waiting for your decision: see the request above.';
  if (a.blocked) return `It is asking a question: answer it ${onPhone ? 'on the computer' : 'in the Terminal tab'}.`;
  if (a.id.startsWith('term:') && (a.source === 'claude' || a.source === 'codex')) {
    return `No session yet: type your first message ${onPhone ? 'on the computer' : 'in the Terminal tab'}.`;
  }
  return '';
}

// "Ask…": have the open agent ask a colleague something.
const askButton = document.getElementById('ask-open');
const askDialog = document.getElementById('ask-dialog');
const askError = document.getElementById('ask-error');
const askTo = document.getElementById('ask-to');
const askQuestion = document.getElementById('ask-question');
const errandLine = document.getElementById('errand');
let askingFor;

const canAsk = (a) =>
  isMember(a) && (a.hosted || ['claude', 'codex'].includes(a.source) || (a.source === 'antigravity' && conversations.antigravity)) && !a.id.startsWith('term:') && a.status !== 'finished' && !a.terminalExited;

function renderAsk(a) {
  askButton.hidden = !canAsk(a);
  const errand = conversations.errands.find((e) => e.agent === a.id);
  errandLine.hidden = !errand;
  if (!errand) return;
  const node = chartForest([...agents.values()], company).nodes.get(errand.to);
  const who = node?.role?.title ?? (node ? nodeLabel(node, nameOf) : 'a colleague');
  // Antigravity cannot be woken: it takes this in as a turn there ends.
  const when = a.source !== 'antigravity' ? 'when its turn ends.' : 'when its next turn ends. If it is idle, send it any message there.';
  setText(errandLine.querySelector('span'), `Will ask ${who} ${when}`);
}

askButton.addEventListener('click', () => {
  const a = agents.get(selectedId);
  if (!a) return;
  const mine = nodeOfAgent(a.id);
  const nodes = [...chartForest([...agents.values()], company).nodes.values()]
    // Roles, filled or not, and whoever else is at work.
    .filter((n) => n.key !== mine && (n.role || n.agent.status !== 'finished'));
  if (!nodes.length) {
    hintEl.dataset.error = 'There is nobody else to ask yet.';
    return renderDetailHead();
  }
  askingFor = a.id;
  setText(document.getElementById('ask-title'), `Have ${nameOf(a)} ask a colleague`);
  askTo.replaceChildren(...nodes.sort((x, y) => Number(!x.role) - Number(!y.role)).map((n) => new Option(nodeLabel(n, nameOf), n.key)));
  askQuestion.value = '';
  askError.textContent = '';
  askDialog.showModal();
  askQuestion.focus();
});
document.getElementById('ask-cancel').addEventListener('click', () => askDialog.close());
document.getElementById('ask-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await post(`/api/agents/${encodeURIComponent(askingFor)}/ask`, { to: askTo.value, question: askQuestion.value });
    askDialog.close();
    delete hintEl.dataset.error;
  } catch (err) {
    askError.textContent = err.message;
  }
});
askQuestion.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) document.getElementById('ask-form').requestSubmit();
});
errandLine.querySelector('button').addEventListener('click', () => {
  if (selectedId) void post(`/api/agents/${encodeURIComponent(selectedId)}/ask`, { cancel: true }).catch(() => {});
});

function renderControls(a) {
  renderAsk(a);
  const hosted = !!a.hosted && a.status !== 'finished';
  const owned = hosted || (!!a.terminalId && !a.terminalExited);
  const reason = cannotSend(a);
  messageEl.disabled = sendButton.disabled = dictateButton.disabled = !!reason;
  if (reason) dictation.stop();
  messageEl.placeholder = reason ? 'You cannot type to this agent yet' : 'Message this agent…  (Enter sends, Shift+Enter for a new line)';
  interruptButton.disabled = !owned;
  // Other Claude sessions can be stopped by ending their process; subagents have none.
  stopButton.disabled = !owned && !(a.source === 'claude' && a.pid && a.status !== 'finished');
  // The Continue here box explains itself, so the reason is not repeated under it.
  const offered = (!a.terminalId || a.terminalExited) && canContinue(a);
  hintEl.textContent = hintEl.dataset.error || (offered ? '' : reason);
  hintEl.classList.toggle('error', !!hintEl.dataset.error);
  hintEl.hidden = !hintEl.textContent;
  renderTakeover(a);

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
  dictation.stop();
  if (await control('message', { text })) messageEl.value = '';
});
// Slash commands: typing / lists the agent's commands, like its own prompt does.
const slashEl = document.getElementById('slash');
const commandCache = new Map();
let slashItems = [];
let slashAt = 0;
async function commandsFor(id) {
  if (!commandCache.has(id)) {
    commandCache.set(id, fetch(`/api/agents/${encodeURIComponent(id)}/commands`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => []));
  }
  return commandCache.get(id);
}
function closeSlash() {
  slashEl.hidden = true;
  slashItems = [];
  messageEl.removeAttribute('aria-activedescendant');
}
function drawSlash() {
  slashEl.replaceChildren(
    ...slashItems.map((c, i) => {
      const li = el('li', i === slashAt ? 'active' : '');
      li.id = `slash-${i}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === slashAt));
      li.dataset.index = String(i);
      li.append(el('b', '', `/${c.name}`), el('span', '', c.description));
      if (c.from !== 'built-in') li.append(el('em', '', c.from === 'project' ? 'project' : 'yours'));
      return li;
    }),
  );
  slashEl.hidden = !slashItems.length;
  messageEl.setAttribute('aria-activedescendant', `slash-${slashAt}`);
  slashEl.children[slashAt]?.scrollIntoView({ block: 'nearest' });
}
async function updateSlash() {
  const query = slashQuery(messageEl.value);
  const id = selectedId;
  if (query === undefined || messageEl.disabled || !id) return closeSlash();
  const commands = await commandsFor(id);
  if (id !== selectedId || slashQuery(messageEl.value) !== query) return;
  slashItems = matchCommands(commands, query);
  slashAt = 0;
  drawSlash();
}
function acceptSlash(i = slashAt) {
  const c = slashItems[i];
  if (!c) return;
  messageEl.value = `/${c.name} `;
  closeSlash();
  messageEl.focus();
  fitMessage();
}
messageEl.addEventListener('input', () => void updateSlash());
messageEl.addEventListener('blur', () => setTimeout(closeSlash, 150));
// Registered before the Enter-sends handler below, so it can take the keys first.
messageEl.addEventListener('keydown', (e) => {
  if (slashEl.hidden) return;
  const move = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (move) {
    slashAt = (slashAt + move + slashItems.length) % slashItems.length;
    drawSlash();
  } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && messageEl.value.trim() !== `/${slashItems[slashAt]?.name}`)) {
    acceptSlash();
  } else if (e.key === 'Escape') {
    closeSlash();
  } else return;
  e.preventDefault();
  e.stopImmediatePropagation();
});
slashEl.addEventListener('mousedown', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  e.preventDefault();
  acceptSlash(Number(li.dataset.index));
});

// The box grows with what you write, up to a point.
const fitMessage = () => {
  messageEl.style.height = 'auto';
  messageEl.style.height = `${Math.min(messageEl.scrollHeight + 2, 160)}px`;
};
messageEl.addEventListener('input', fitMessage);
messageEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    document.getElementById('compose').requestSubmit();
  }
});
interruptButton.addEventListener('click', () => void control('interrupt'));

// "Continue here": reopen a conversation started elsewhere in a terminal AgentWatch owns.
const takeoverEl = document.getElementById('takeover');
const continueButton = document.getElementById('continue');
const takeoverNote = document.getElementById('takeover-note');
let continueArmed;
function renderTakeover(a) {
  const show = (!a.terminalId || a.terminalExited) && canContinue(a);
  takeoverEl.hidden = !show;
  if (!show) return;
  const busy = a.status === 'running';
  // Claude is closed where it runs now; Codex cannot be closed from here.
  const closesIt = a.source === 'claude' && a.pid && a.status !== 'finished';
  continueButton.disabled = busy;
  if (!continueArmed) continueButton.textContent = confirmedClosed.has(a.id) ? 'I closed it, continue' : 'Continue here';
  takeoverNote.textContent = busy
    ? 'It is working right now. When it finishes its turn you can continue it here.'
    : closesIt
      ? `Reopens this conversation in AgentWatch with all its history, so you can type to it. It is closed ${a.entrypoint?.includes('vscode') ? 'in VS Code' : 'where it runs now'} first.`
      : a.source === 'codex'
        ? 'Reopens this conversation in AgentWatch with all its history. Close it in its own window first.'
        : 'Reopens this conversation in AgentWatch with all its history, so you can type to it.';
}
continueButton.addEventListener('click', async () => {
  const a = agents.get(selectedId);
  if (!a) return;
  const closesIt = a.source === 'claude' && a.pid && a.status !== 'finished';
  if (closesIt && !continueArmed) {
    continueButton.textContent = 'Click again: close it there and continue here';
    continueArmed = setTimeout(() => {
      continueArmed = undefined;
      renderDetailHead();
    }, 4000);
    return;
  }
  clearTimeout(continueArmed);
  continueArmed = undefined;
  const id = a.id;
  continueButton.disabled = true;
  continueButton.textContent = 'Opening…';
  const res = await fetch(`/api/agents/${encodeURIComponent(id)}/continue`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ closed: confirmedClosed.has(id) }),
  });
  const data = await res.json().catch(() => ({}));
  continueButton.disabled = false;
  if (res.ok) {
    play('arrive');
    messageEl.focus();
  } else if (data.stillOpen) {
    // It could not be closed from here: you close it, then say so.
    confirmedClosed.add(id);
    hintEl.dataset.error = 'AgentWatch cannot close it from here. Close its VS Code panel (or the window it runs in), then press “I closed it”.';
  } else {
    hintEl.dataset.error = data.error ?? `HTTP ${res.status}`;
  }
  renderDetailHead();
  if (confirmedClosed.has(id) && !res.ok) continueButton.textContent = 'I closed it, continue';
});
const confirmedClosed = new Set();

// Stopping takes two clicks; browser confirm() dialogs would freeze the live page.
let armed;
function disarm() {
  clearTimeout(armed);
  armed = undefined;
  stopButton.textContent = 'Stop';
  removeButton.textContent = 'Remove';
}

const removeButton = document.getElementById('remove');
let removeArmed;
removeButton.addEventListener('click', async () => {
  if (!removeArmed) {
    removeButton.textContent = 'Click again to remove';
    removeArmed = setTimeout(() => {
      removeArmed = undefined;
      removeButton.textContent = 'Remove';
    }, 3000);
    return;
  }
  clearTimeout(removeArmed);
  removeArmed = undefined;
  removeButton.textContent = 'Remove';
  await control('remove');
});

// Talking instead of typing.
const dictateButton = document.getElementById('dictate');
const voiceLangEl = document.getElementById('voice-lang');
const readButton = document.getElementById('read-aloud');
const dictation = createDictation(messageEl, (listening, problem) => {
  dictateButton.setAttribute('aria-pressed', String(listening));
  dictateButton.title = listening ? 'Stop listening' : 'Speak your message';
  if (problem) hintEl.dataset.error = problem;
  else if (listening) delete hintEl.dataset.error;
  hintEl.textContent = hintEl.dataset.error || (listening ? 'Listening… press Send when you are done.' : '');
  hintEl.hidden = !hintEl.textContent;
  hintEl.classList.toggle('error', !!hintEl.dataset.error);
});
dictateButton.hidden = voiceLangEl.hidden = !canDictate;
dictateButton.addEventListener('click', () => dictation.toggle());
voiceLangEl.append(...VOICE_LANGUAGES.map(([value, label]) => Object.assign(el('option', '', label), { value })));
voiceLangEl.value = voiceLanguage();
voiceLangEl.addEventListener('change', () => setVoiceLanguage(voiceLangEl.value));
readButton.hidden = !canRead;
const renderReadButton = () => readButton.setAttribute('aria-pressed', String(readingAloud()));
renderReadButton();
readButton.addEventListener('click', () => {
  setReadingAloud(!readingAloud());
  renderReadButton();
});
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

const pickerPath = document.getElementById('picker-path');
const pickerList = document.getElementById('picker-list');
const pickerRoots = document.getElementById('picker-roots');
let picker = {};

/** Show the folders inside `dir`, and choose `dir` itself. */
async function browse(dir) {
  newError.textContent = '';
  const query = new URLSearchParams({ hidden: document.getElementById('picker-hidden').checked ? '1' : '0' });
  if (dir) query.set('path', dir);
  const res = await fetch(`/api/folders?${query}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
  const data = await res?.json().catch(() => undefined);
  if (!res?.ok) {
    // A folder that was moved or deleted: start from home instead.
    if (dir && !picker.path) return browse();
    newError.textContent = data?.error ?? 'Could not list folders.';
    return;
  }
  picker = data;
  pickerPath.value = data.path;
  document.getElementById('picker-up').disabled = !data.parent;
  pickerRoots.hidden = !data.roots?.length;
  if (data.roots?.length) {
    pickerRoots.replaceChildren(...data.roots.map((r) => new Option(r, r, false, data.path.toUpperCase().startsWith(r))));
  }
  const items = data.folders.map((name) => {
    const li = el('li');
    const b = el('button', 'folder', name);
    b.type = 'button';
    b.dataset.name = name;
    li.append(b);
    return li;
  });
  if (!items.length) items.push(el('li', 'sub', 'No folders inside.'));
  pickerList.replaceChildren(...items);
  pickerList.scrollTop = 0;
}

const joinPath = (dir, name) => `${dir}${/[\\/]$/.test(dir) ? '' : dir.includes('\\') ? '\\' : '/'}${name}`;
pickerList.addEventListener('click', (e) => {
  const name = e.target.closest('button.folder')?.dataset.name;
  if (name) void browse(joinPath(picker.path, name));
});
document.getElementById('picker-up').addEventListener('click', () => picker.parent && void browse(picker.parent));
document.getElementById('picker-home').addEventListener('click', () => void browse(picker.home));
document.getElementById('picker-hidden').addEventListener('change', () => void browse(picker.path));
pickerRoots.addEventListener('change', () => void browse(pickerRoots.value));
document.getElementById('recent').addEventListener('click', (e) => {
  const dir = e.target.dataset.dir;
  if (dir) void browse(dir);
});

const roleInput = document.getElementById('new-role');
const commandInput = document.getElementById('new-command');
const modelInput = document.getElementById('new-model');
const modelNote = document.getElementById('new-model-note');
const isLocal = () => commandInput.value === 'local';

/** A local model is chosen from what Ollama has installed, asked each time. */
async function showModelField() {
  const local = isLocal();
  document.getElementById('new-local').hidden = !local;
  document.getElementById('new-hire-note').hidden = local;
  modelInput.required = local;
  if (!local) return;
  modelNote.textContent = 'Looking for models…';
  const res = await fetch('/api/local', { headers: { Authorization: `Bearer ${token}` } });
  const { models = [], error } = res.ok ? await res.json() : {};
  if (!isLocal()) return;
  modelInput.replaceChildren(...models.map((m) => new Option(m, m)));
  modelNote.textContent = models.length
    ? 'It reads files in its folder on its own, and asks you before it changes one or runs a command. Small models suit reviewing, sorting and notes more than coding.'
    : (error ?? 'No model that can use tools is installed. For example: ollama pull qwen3.5:4b');
}
commandInput.addEventListener('change', () => void showModelField());
/** The role's description is only asked for when there is a role. */
function showRoleFields() {
  const title = roleInput.value.trim();
  const role = company.roles.find((r) => r.title.toLowerCase() === title.toLowerCase());
  document.getElementById('new-hire').hidden = !title;
  document.getElementById('new-charter').placeholder = role?.charter ?? 'What it is responsible for';
}
roleInput.addEventListener('input', showRoleFields);

function openNewAgent(role = '', hiring = false) {
  const recent = [...new Set([...agents.values()].map((a) => a.repo ?? a.cwd).filter(Boolean))].sort().slice(0, 8);
  document.getElementById('recent').replaceChildren(
    ...recent.map((dir) => {
      const b = el('button', 'chip', dir.split(/[\\/]+/).filter(Boolean).at(-1) ?? dir);
      b.type = 'button';
      b.title = dir;
      b.dataset.dir = dir;
      return b;
    }),
  );
  newError.textContent = '';
  document.getElementById('new-title').textContent = hiring ? 'Hire an agent' : 'New agent';
  document.getElementById('role-titles').replaceChildren(...company.roles.map((r) => new Option(r.title, r.title)));
  roleInput.value = role;
  document.getElementById('new-charter').value = '';
  showRoleFields();
  void showModelField();
  newDialog.showModal();
  void browse(picker.path ?? recent[0]);
  if (hiring && !role) roleInput.focus();
}
newButton.addEventListener('click', () => openNewAgent());
document.getElementById('new-cancel').addEventListener('click', () => newDialog.close());
document.getElementById('new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    const title = form.get('role').trim();
    const where = { cwd: form.get('cwd').trim(), ...(title && { position: { title, charter: form.get('charter') } }) };
    if (isLocal()) {
      const { agentId } = await post('/api/local', { model: modelInput.value, ...where });
      newDialog.close();
      openWhenSeen = agentId;
    } else {
      const terminal = await post('/api/terminals', { command: form.get('command'), ...where });
      newDialog.close();
      openWhenSeen = terminal.id;
    }
    openStarted();
  } catch (err) {
    newError.textContent = err.message;
  }
});

/** Open a just-started agent as soon as its row exists: its terminal, or the message box. */
function openStarted() {
  const a = openWhenSeen && [...agents.values()].find((x) => x.terminalId === openWhenSeen || x.id === openWhenSeen);
  if (!a) return;
  openWhenSeen = undefined;
  view = a.hosted ? 'activity' : 'terminal';
  select(a.id);
  if (a.hosted) messageEl.focus();
  else terminalView?.focus();
}

const feedEl = document.getElementById('feed');

/** Your messages and its replies are chat bubbles; the steps in between are small lines. */
function feedRow(e) {
  const li = el('li', e.kind);
  const time = el('time', '', new Date(e.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  time.title = new Date(e.time).toLocaleString();
  if (e.kind === 'tool_result' && e.summary === 'Tool finished') li.classList.add('quiet');
  const text = el('span', 'text');
  text.dir = 'auto';
  // A step like "Bash: npm test" or "Read app.js" gets its tool as a label.
  const step = e.kind === 'tool_call' && e.summary.match(/^([A-Z][\w ]{0,20}?)(?::\s|\s)(.+)$/s);
  if (step) text.append(el('b', 'tool', step[1]), document.createTextNode(step[2]));
  else text.textContent = e.kind === 'assistant' ? (e.text ?? e.summary) : e.summary;
  li.append(text, time);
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
  const row = feedRow(e);
  row.classList.add('arriving');
  feedEl.append(row);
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
  if (id && id !== selectedId && inOffice()) play('select');
  if (id !== selectedId) {
    messageEl.value = '';
    planEl.textContent = '';
    planShown = undefined;
    delete hintEl.dataset.error;
    disarm();
    dictation.stop();
    stopSpeaking();
    closeSlash();
    // Stay on the terminal when the same agent only got a new row id.
    if (agents.get(id)?.terminalId !== terminalView?.id) closeTerminal();
  }
  const opening = !!id && id !== selectedId;
  const cameraMoves = inOffice() && world.focusOf(id) !== world.focusOf(selectedId);
  selectedId = id;
  unread.delete(id);
  feed = [];
  renderFeed();
  const show = () => {
    detailEl.hidden = !id;
    document.body.classList.toggle('with-detail', !!id);
    render();
  };
  // The camera glides to the new room where the browser can animate it; elsewhere it just cuts.
  if (cameraMoves && document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.startViewTransition(show);
  } else show();
  // The chat slides in each time it opens or changes agent.
  if (opening) {
    detailEl.classList.remove('opening');
    void detailEl.offsetWidth;
    detailEl.classList.add('opening');
  }
  if (id) void loadHistory(id);
  if (opening) tour.panelOpened();
}
const detailEl = document.getElementById('detail');
const tour = createTour();

/** Fade the loading screen away. Safe to call again: it is only there once. */
function hideSplash() {
  const splash = document.getElementById('splash');
  if (!splash || splash.classList.contains('done')) return;
  splash.classList.add('done');
  setTimeout(() => splash.remove(), 400);
}

/** The first agents have arrived: show the page and, the first time, what its buttons do. */
let ready = false;
function pageReady() {
  if (ready) return;
  ready = true;
  const wait = tour.firstTime ? Math.max(0, FIRST_SPLASH_MS - performance.now()) : 0;
  setTimeout(() => {
    hideSplash();
    setTimeout(() => tour.start(), 450);
  }, wait);
}

listEl.addEventListener('click', (e) => {
  const node = e.target.closest('.node');
  if (!node) return;
  if (e.target.closest('button.toggle')) {
    const { id } = node.dataset;
    if (!collapsed.delete(id)) collapsed.add(id);
    render();
    return;
  }
  select(node.dataset.id);
});
listEl.addEventListener('keydown', (e) => {
  // A focused toggle button handles Enter and Space itself.
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.node')) {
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

listEl.addEventListener('change', async (e) => {
  const key = e.target.dataset.task;
  if (!key) return;
  const stage = e.target.value;
  e.target.blur();
  await setStage(key, stage).catch(() => {});
  render();
});
listEl.addEventListener('focusout', (e) => {
  if (e.target.matches('select')) setTimeout(render);
});

const THEMES = [
  ['light', 'Light', '#ffffff'],
  ['dark', 'Dark', '#1f1f1f'],
  ['mid', 'Mid', '#9aa0ab'],
  ['girly', 'Girly', '#ff6fb5'],
];
const THEME_KEY = 'aw-theme';
const themesEl = document.getElementById('themes');
function setTheme(name) {
  // With no choice yet, follow the system's light or dark setting.
  if (!THEMES.some(([id]) => id === name)) name = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = name;
  localStorage.setItem(THEME_KEY, name);
  for (const b of themesEl.children) b.setAttribute('aria-pressed', String(b.dataset.theme === name));
}
themesEl.append(
  ...THEMES.map(([id, label, swatch]) => {
    const b = el('button');
    b.type = 'button';
    b.dataset.theme = id;
    b.title = `${label} theme`;
    b.setAttribute('aria-label', `${label} theme`);
    b.style.setProperty('--swatch', swatch);
    return b;
  }),
);
themesEl.addEventListener('click', (e) => e.target.dataset.theme && setTheme(e.target.dataset.theme));
setTheme(localStorage.getItem(THEME_KEY));

const layoutButton = document.getElementById('layout');
const renderLayoutButton = () => {
  for (const b of layoutButton.children) b.setAttribute('aria-pressed', String(b.dataset.layout === layout));
  renderSoundsButton();
};
layoutButton.addEventListener('click', (e) => {
  const next = e.target.closest('[data-layout]')?.dataset.layout;
  if (!next || next === layout) return;
  layout = next;
  localStorage.setItem(LAYOUT_KEY, layout);
  renderLayoutButton();
  render();
});
renderLayoutButton();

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
  const who = [SOURCE_LABEL[a?.source] ?? 'An agent', a?.project, a && nameOf(a)].filter(Boolean).join(' · ');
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
  const icon = avatar(a?.source ?? 'unknown');
  setState(icon, { name: 'asking', badge: 'ask' });
  const heading = box('div', 'request-head', icon, el('h3', '', `${who} wants to ${r.summary}`));
  card.append(heading, el('pre', '', r.detail), buttons, note);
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
const notifying = () => 'Notification' in window && localStorage.getItem(NOTIFY_KEY) === 'on' && Notification.permission === 'granted';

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

const describeAgent = (a) => [SOURCE_LABEL[a?.source], a?.project, a && nameOf(a)].filter(Boolean).join(' · ');

function connect() {
  const source = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);

  source.addEventListener('open', () => {
    connEl.textContent = 'live';
    connEl.classList.add('live');
  });
  source.addEventListener('error', async () => {
    connEl.textContent = 'reconnecting…';
    connEl.classList.remove('live');
    hideSplash();
    if (!onPhone) return;
    // Removed on the computer: forget the token and say so, instead of retrying for ever.
    const res = await fetch('/api/agents', { headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
    if (res?.status !== 401) return;
    source.close();
    localStorage.removeItem(DEVICE_KEY);
    showNotPaired();
  });
  source.addEventListener('snapshot', (e) => {
    quietLook = true;
    agents.clear();
    for (const a of JSON.parse(e.data)) agents.set(a.id, a);
    // After a reconnect the feed may have missed lines.
    if (selectedId && !agents.has(selectedId)) select(undefined);
    else if (selectedId) select(selectedId);
    else render();
    pageReady();
  });
  source.addEventListener('agent', (e) => {
    const a = JSON.parse(e.data);
    const before = agents.get(a.id);
    for (const reason of agentsToAnnounce(before, a)) notify(reason, describeAgent(a), a.id, a.id);
    agents.set(a.id, a);
    render();
    const needsYou = (a.blocked && !before?.blocked) || (before?.status === 'running' && a.status === 'waiting');
    if (needsYou) lightUp(a.id);
    openStarted();
  });
  source.addEventListener('event', (e) => {
    const event = JSON.parse(e.data);
    if (event.agentId === selectedId) addToFeed(event);
    if (inOffice()) play(event.kind === 'error' ? 'error' : event.kind === 'assistant' ? 'reply' : '');
    if (event.agentId === selectedId && event.kind === 'assistant' && readingAloud()) speak(event.text ?? event.summary);
    // Replies and errors are news; the steps in between only update the card's latest line.
    if (!['assistant', 'error', 'finished'].includes(event.kind)) return;
    if (event.agentId !== selectedId && event.kind !== 'finished') {
      const news = unread.get(event.agentId) ?? { count: 0, error: false };
      unread.set(event.agentId, { count: news.count + 1, error: news.error || event.kind === 'error' });
      render();
    }
    lightUp(event.agentId);
  });
  source.addEventListener('models', (e) => {
    const models = JSON.parse(e.data);
    const line = document.getElementById('models');
    line.hidden = !models.length;
    line.textContent = `Local models loaded: ${models.join(', ')}`;
  });
  source.addEventListener('memory', (e) => memoryView.update(JSON.parse(e.data)));
  source.addEventListener('worklog', (e) => memoryView.updateLog(JSON.parse(e.data)));
  source.addEventListener('threads', (e) => {
    conversations = JSON.parse(e.data);
    render();
  });
  source.addEventListener('company', (e) => {
    company = JSON.parse(e.data);
    render();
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
  hideSplash();
}

document.getElementById('empty-icons').append(...['claude', 'codex', 'antigravity', 'local'].map(avatar));

const tourButton = document.getElementById('tour-open');
tourButton.addEventListener('click', () => tour.replay());

// Scanning a new code while the page is open only changes the part after "#".
if (onPhone) addEventListener('hashchange', () => location.reload());
token = onPhone ? await pairPhone() : readToken();
if (token) {
  tourButton.hidden = false;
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
  setInterval(render, 5000); // keep the ages fresh
} else if (onPhone) {
  showNotPaired();
} else {
  document.getElementById('no-token').hidden = false;
  connEl.textContent = 'not connected';
  hideSplash();
}
