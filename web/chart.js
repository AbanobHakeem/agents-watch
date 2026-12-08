// The org chart: roles and reporting lines, built by talking to agents (docs/COMPANY_PLAN.md).
// chartForest has no DOM, so it can be tested. Agent text goes through textContent only.

/** Subagents work for the agent that started them, not for the company. */
export const isMember = (a) => !(a.parentId && a.role && !a.terminalId);

/**
 * Turn agents and the company into trees for drawing.
 * Each node is { key, role?, agent?, vacant, lastHolder?, children }.
 * `loose` holds agents with no role and no lines yet.
 */
export function chartForest(agents, company) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const nodes = new Map();
  const held = new Set();
  for (const role of company?.roles ?? []) {
    const holder = role.holder ? byId.get(role.holder) : undefined;
    const working = holder && holder.status !== 'finished' && !holder.terminalExited;
    if (role.holder) held.add(role.holder);
    const last = role.history?.at(-1)?.agent;
    nodes.set(`role:${role.id}`, {
      key: `role:${role.id}`,
      role,
      agent: working ? holder : undefined,
      vacant: !working,
      lastHolder: working ? undefined : byId.get(role.holder ?? last),
      children: [],
    });
  }
  for (const a of agents) {
    if (!isMember(a) || held.has(a.id)) continue;
    nodes.set(`agent:${a.id}`, { key: `agent:${a.id}`, agent: a, vacant: false, children: [] });
  }

  const reportsTo = company?.reportsTo ?? {};
  const hasParent = new Set();
  for (const [child, parent] of Object.entries(reportsTo)) {
    const c = nodes.get(child);
    const p = nodes.get(parent);
    if (!c || !p || c === p) continue;
    p.children.push(c);
    hasParent.add(child);
  }

  const order = (x, y) =>
    Number(!x.role) - Number(!y.role) ||
    (x.role?.title ?? '').localeCompare(y.role?.title ?? '') ||
    nameFor(x).localeCompare(nameFor(y));
  for (const n of nodes.values()) n.children.sort(order);

  const roots = [];
  const loose = [];
  for (const n of nodes.values()) {
    if (hasParent.has(n.key)) continue;
    if (n.role || n.children.length) roots.push(n);
    else loose.push(n);
  }
  return { roots: roots.sort(order), loose: loose.sort(order), nodes };
}

/** Can this finished session be opened again? */
export const resumable = (a) => /^(claude|codex):[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(a?.id ?? '') && !!a.cwd;

function nameFor(node) {
  const a = node.agent ?? node.lastHolder;
  return a?.name || a?.title || '';
}

/** How to pick a node in a list: role first, then who. */
export function nodeLabel(node, nameOf) {
  const who = node.agent ? nameOf(node.agent) : 'vacant';
  return node.role ? `${node.role.title} · ${who}` : who;
}

/**
 * Draw the chart into `container`.
 * `ui` gives: avatar(source), stateOf(agent), nameOf(agent), sourceLabel(source), selectedId,
 * onSelect(agentId), onMove(nodeKey, managerKey | null), onDeleteRole(roleId), and where agents can
 * be started, onHire(roleTitle?), onResume(agentId), onAutoResume(roleId, on), onMayHire(roleId, on).
 */
export function renderChart(container, forest, ui) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) {
      node.textContent = text;
      node.dir = 'auto';
    }
    return node;
  };

  const dropTarget = (node, manager) => {
    node.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes('text/x-aw-node')) return;
      e.preventDefault();
      node.classList.add('drop');
    });
    node.addEventListener('dragleave', () => node.classList.remove('drop'));
    node.addEventListener('drop', (e) => {
      node.classList.remove('drop');
      const dragged = e.dataTransfer.getData('text/x-aw-node');
      if (!dragged || dragged === manager) return;
      e.preventDefault();
      e.stopPropagation();
      ui.onMove(dragged, manager);
    });
  };

  const button = (label, onClick, className = 'pill') => {
    const b = el('button', className, label);
    b.type = 'button';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick(b);
    });
    return b;
  };

  /** What you can do about an empty role. */
  const vacancy = (n) => {
    const actions = el('div', 'org-actions');
    if (ui.onHire) actions.append(button('Hire…', () => ui.onHire(n.role.title)));
    // Only the session that still holds the role: one that left it was told to.
    if (ui.onResume && n.role.holder && resumable(n.lastHolder)) {
      actions.append(button('Bring back', () => ui.onResume(n.lastHolder.id)));
      const on = !!n.role.autoResume;
      const wake = button(on ? 'Wakes on message ✓' : 'Wake on message', () => ui.onAutoResume(n.role.id, !on));
      wake.setAttribute('aria-pressed', String(on));
      wake.title = 'Open the last holder again by itself when a colleague writes to this role';
      actions.append(wake);
    }
    // Two clicks, like Remove, so a role is not lost to a stray click.
    const remove = button('Remove role', () => {
      if (remove.dataset.armed) return ui.onDeleteRole(n.role.id);
      remove.dataset.armed = '1';
      remove.textContent = 'Sure?';
      setTimeout(() => {
        delete remove.dataset.armed;
        remove.textContent = 'Remove role';
      }, 3000);
    }, 'pill quiet-danger');
    actions.append(remove);
    return actions;
  };

  const card = (n) => {
    const c = el('div', 'org-card');
    c.draggable = true;
    c.dataset.node = n.key;
    if (n.vacant) c.classList.add('vacant');
    if (n.agent && n.agent.id === ui.selectedId) c.classList.add('selected');
    c.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-aw-node', n.key);
      e.dataTransfer.effectAllowed = 'move';
    });
    dropTarget(c, n.key);

    const shown = n.agent ?? n.lastHolder;
    if (shown) c.append(ui.avatar(shown.source));
    const text = el('div', 'org-text');
    text.append(el('strong', 'org-role', n.role ? n.role.title : 'No role'));
    if (n.agent) {
      const state = ui.stateOf(n.agent);
      c.dataset.state = state.name;
      text.append(el('span', 'org-name', ui.nameOf(n.agent)));
      text.append(el('span', 'sub', [ui.sourceLabel(n.agent.source), n.agent.project, state.label].filter(Boolean).join(' · ')));
    } else {
      text.append(el('span', 'org-name', 'Vacant'));
      text.append(el('span', 'sub', n.lastHolder
        ? `Last held by ${ui.nameOf(n.lastHolder)}`
        : n.role.history?.length ? 'Its last holder is gone' : 'Nobody has held it yet'));
    }
    if (n.role?.charter) c.title = n.role.charter;
    c.append(text);
    // Starting agents costs money, so it is off until you switch it on for the agent in a role.
    if (n.role && n.agent && ui.onMayHire) {
      const on = !!n.role.mayHire;
      const hiring = button(on ? 'May hire ✓' : 'Let it hire', () => ui.onMayHire(n.role.id, !on));
      hiring.setAttribute('aria-pressed', String(on));
      hiring.title = 'Let this agent start agents that report to it, in its own folder, without asking you. They cost what any agent costs.';
      c.append(hiring);
    }

    if (n.agent) {
      c.tabIndex = 0;
      c.setAttribute('role', 'button');
      c.addEventListener('click', () => ui.onSelect(n.agent.id));
      c.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          ui.onSelect(n.agent.id);
        }
      });
    } else if (n.role) {
      c.append(vacancy(n));
    }
    return c;
  };

  const branch = (n) => {
    const li = el('li');
    li.append(card(n));
    if (n.children.length) {
      const ul = el('ul');
      ul.append(...n.children.map(branch));
      li.append(ul);
    }
    return li;
  };

  const top = el('section', 'org-tree');
  const head = el('div', 'threads-head');
  head.append(el('h2', 'group-head', 'The company'));
  if (ui.onHire) head.append(button('Hire…', () => ui.onHire()));
  top.append(head);
  if (forest.roots.length) {
    const ul = el('ul', 'org');
    ul.append(...forest.roots.map(branch));
    top.append(ul);
  } else {
    top.append(el('p', 'sub org-hint', 'Nobody has a role yet. Tell an agent "from now on you are the CTO", or drag one agent onto another to make it report there.'));
  }

  const rest = el('section', 'org-loose');
  rest.append(el('h2', 'group-head', 'Not in the chart yet'));
  rest.append(el('p', 'sub org-hint', 'Drop an agent here to have it report to nobody.'));
  const row = el('div', 'org-row');
  row.append(...forest.loose.map(card));
  rest.append(row);
  dropTarget(rest, null);

  container.replaceChildren(top, rest);
}
