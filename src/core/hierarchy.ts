// Parents across tools, read from the process tree (PLAN.md, "Hierarchy", level 2).
// If one agent's shell started another, the second is a descendant process of the first.

import { agentSourceOf, startedMs, type ProcessInfo } from '../platform/processes.ts';
import type { Store } from './store.ts';
import type { Agent } from './types.ts';

/** How long after its process starts a Codex thread may be created and still be matched to it. */
const START_BEFORE_MS = 2_000; // process start times are only precise to the second
const START_AFTER_MS = 20_000;

export interface ProcessTree {
  agents: Map<number, ProcessInfo>;
  parents: Map<number, number>;
}

/**
 * Claude says which process each session is; Codex does not. A Codex process is matched to a
 * thread only when exactly one thread was created as it started and no other process fits it.
 */
export function matchCodexProcesses(agents: Agent[], tree: ProcessTree): Map<number, string> {
  // Codex subagent threads carry a role and have no process of their own.
  // A closed session has none either, and would make a newer one look like it could be either.
  const threads = agents.filter(
    (a) => a.source === 'codex' && a.startedAt && !a.role && !a.id.startsWith('term:') && a.status !== 'finished',
  );
  const claims = new Map<string, number[]>();
  for (const proc of tree.agents.values()) {
    if (agentSourceOf(proc) !== 'codex') continue;
    const start = startedMs(proc);
    const fits = threads.filter((t) => {
      const delay = Date.parse(t.startedAt!) - start;
      return delay >= -START_BEFORE_MS && delay <= START_AFTER_MS;
    });
    if (fits.length === 1) claims.set(fits[0]!.id, [...(claims.get(fits[0]!.id) ?? []), proc.pid]);
  }
  const owners = new Map<number, string>();
  for (const [id, pids] of claims) {
    // Codex can start helpers of its own, such as its background server, alongside a session.
    // Processes of one family count as one: the session belongs to the one that started the rest.
    const top = pids.filter((pid) => !hasAncestorIn(pid, pids, tree));
    if (top.length === 1) owners.set(top[0]!, id);
  }
  return owners;
}

function hasAncestorIn(pid: number, others: number[], tree: ProcessTree): boolean {
  const seen = new Set([pid]);
  for (let up = tree.parents.get(pid); up && !seen.has(up); up = tree.parents.get(up)) {
    if (others.includes(up)) return true;
    seen.add(up);
  }
  return false;
}

export function findProcessParents(agents: Agent[], tree: ProcessTree): Array<[child: string, parent: string]> {
  const owners = matchCodexProcesses(agents, tree);
  for (const a of agents) if (a.pid && a.status !== 'finished') owners.set(a.pid, a.id);


  const links: Array<[string, string]> = [];
  for (const [pid, id] of owners) {
    const seen = new Set([pid]);
    for (let up = tree.parents.get(pid); up && !seen.has(up); up = tree.parents.get(up)) {
      seen.add(up);
      const parent = owners.get(up);
      if (parent && parent !== id) {
        links.push([id, parent]);
        break;
      }
    }
  }
  return links;
}

/** Links are remembered by the store, so they survive after the processes exit. */
export function linkByProcessTree(store: Store, tree: ProcessTree): void {
  for (const [child, parent] of findProcessParents(store.list(), tree)) store.link(child, parent);
}
