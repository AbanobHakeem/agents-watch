// Arranges agents into repository groups and parent-child order. No DOM here, so it can be tested.

const RANK = { waiting: 0, running: 1, unknown: 2, idle: 3, finished: 4 };

const baseName = (p) => p.split(/[\\/]+/).filter(Boolean).at(-1) ?? p;

/** Which group a top-level agent belongs to. Functions such as support replace the repository. */
function groupOf(a, by) {
  if (a.area) return { key: `area:${a.area}`, name: a.area };
  const folder = a.repo ?? a.cwd ?? '';
  const name = folder ? `${baseName(folder)}/` : 'no folder';
  if (by !== 'task' || !a.repo || !a.branch) return { key: folder, name };
  // The same shape as the service's task key.
  return { key: `${a.repo}\n${a.branch}`, name: `${name} ${a.branch}` };
}

/**
 * Returns [{ key, name, count, rows: [{ agent, depth, children }] }]. A child sits under its
 * parent even when it works in another repository. Anything that needs you floats up, along
 * with the parents above it.
 */
export function buildTree(agents, collapsed = new Set(), by = 'repo') {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const children = new Map();
  const roots = [];
  for (const a of agents) {
    if (a.parentId && a.parentId !== a.id && byId.has(a.parentId)) {
      if (!children.has(a.parentId)) children.set(a.parentId, []);
      children.get(a.parentId).push(a);
    } else roots.push(a);
  }

  // Best status and latest activity anywhere under a node. `seen` guards against parent loops.
  const summaries = new Map();
  const summarise = (a, seen = new Set()) => {
    if (summaries.has(a.id)) return summaries.get(a.id);
    seen.add(a.id);
    let rank = RANK[a.status] ?? 9;
    let last = a.lastEventAt ?? '';
    for (const c of children.get(a.id) ?? []) {
      if (seen.has(c.id)) continue;
      const s = summarise(c, seen);
      rank = Math.min(rank, s.rank);
      if (s.last > last) last = s.last;
    }
    const result = { rank, last };
    summaries.set(a.id, result);
    return result;
  };
  const order = (x, y) => summarise(x).rank - summarise(y).rank || summarise(y).last.localeCompare(summarise(x).last);

  const visited = new Set();
  const walk = (a, depth, rows, hidden) => {
    if (visited.has(a.id)) return 0;
    visited.add(a.id);
    const kids = [...(children.get(a.id) ?? [])].sort(order);
    if (!hidden) rows.push({ agent: a, depth, children: kids.length });
    let count = 1;
    for (const c of kids) count += walk(c, depth + 1, rows, hidden || collapsed.has(a.id));
    return count;
  };

  const groups = new Map();
  const add = (root) => {
    const { key, name } = groupOf(root, by);
    if (!groups.has(key)) groups.set(key, { key, name, count: 0, rows: [] });
    const group = groups.get(key);
    group.count += walk(root, 0, group.rows, false);
  };
  roots.sort(order).forEach(add);
  // Agents whose parents form a loop have no root: show them rather than lose them.
  for (const a of agents) if (!visited.has(a.id)) add(a);

  return [...groups.values()];
}
