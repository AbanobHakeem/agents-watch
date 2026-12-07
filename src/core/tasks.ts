// A task is a branch of a repository. Its stage comes from the roles working on it, or from you,
// and its cost is added up from the agents seen on it. Kept in a file, because both must outlast
// the agents: they disappear from the list soon after they finish.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { branchOf } from '../platform/repo.ts';
import { STAGES, stageOf, type Stage } from './roles.ts';
import type { Store } from './store.ts';
import type { Agent } from './types.ts';

/** Work done directly on these is not a task. */
const NOT_TASKS = ['main', 'master', 'HEAD'];
const FORGET_MS = 90 * 24 * 60 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

interface Record_ {
  repo: string;
  branch: string;
  stage: Stage;
  /** When the thing that set the stage happened. */
  stageAt: string;
  /** Who set it: you, an agent's role, or nothing better than "someone is working". */
  by: 'you' | 'role' | 'guess';
  updatedAt: string;
  /** Estimated dollars per agent, so reading a transcript again does not count it twice. */
  costs: { [agentId: string]: number };
  /** Some of the work used a model with no known price. */
  partial?: boolean;
  mergedAt?: string;
}

export interface Task {
  key: string;
  repo: string;
  branch: string;
  stage: Stage;
  updatedAt: string;
  mergedAt?: string;
  cost?: { usd: number; partial?: boolean };
}

export interface Week {
  merged: number;
  /** Average estimated cost of the merged tasks that have one. */
  costPerMerge?: number;
}

export const taskKey = (repo: string, branch: string) => `${repo}\n${branch}`;

export class Tasks extends EventEmitter<{ change: [] }> {
  private store: Store;
  private file?: string;
  private records = new Map<string, Record_>();
  /** The branch of agents whose tool does not record one, as first seen while they worked. */
  private branches = new Map<string, string>();
  private saving?: NodeJS.Timeout;
  private now: () => number;

  /** Without a file nothing is kept between runs. */
  constructor(store: Store, file?: string, now: () => number = Date.now) {
    super();
    this.store = store;
    this.file = file;
    this.now = now;
    this.load();
    store.on('agent', (agent) => this.note(agent));
    store.on('removed', (id) => this.branches.delete(id));
  }

  list(): Task[] {
    return [...this.records].map(([key, r]) => {
      const spent = Object.values(r.costs);
      return {
        key,
        repo: r.repo,
        branch: r.branch,
        stage: r.stage,
        updatedAt: r.updatedAt,
        mergedAt: r.mergedAt,
        cost: spent.length ? { usd: spent.reduce((a, b) => a + b, 0), partial: r.partial } : undefined,
      };
    });
  }

  week(): Week {
    const merged = this.list().filter((t) => t.mergedAt && this.now() - Date.parse(t.mergedAt) < WEEK_MS);
    const costs = merged.flatMap((t) => (t.cost ? [t.cost.usd] : []));
    return {
      merged: merged.length,
      costPerMerge: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : undefined,
    };
  }

  /** Your word on where a task stands. Roles take over again when an agent does something later. */
  setStage(key: string, stage: Stage): boolean {
    const r = this.records.get(key);
    if (!r || !STAGES.includes(stage)) return false;
    const at = new Date(this.now()).toISOString();
    Object.assign(r, { stage, stageAt: at, by: 'you', updatedAt: at });
    r.mergedAt = stage === 'merged' ? at : undefined;
    this.changed();
    this.spread(key, stage);
    return true;
  }

  /** Every agent on a task shows its stage, including the ones doing nothing right now. */
  private spread(key: string, stage: Stage): void {
    for (const agent of this.store.list()) {
      if (this.keyFor(agent) === key) this.store.annotate(agent.id, { stage });
    }
  }

  /** Write now, for shutdown. */
  flush(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ tasks: Object.fromEntries(this.records) }, null, 2), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (err) {
      console.error('[tasks] could not save:', (err as Error).message);
    }
  }

  private keyFor(agent: Agent): string | undefined {
    const branch = this.branchFor(agent);
    return agent.repo && branch && !NOT_TASKS.includes(branch) ? taskKey(agent.repo, branch) : undefined;
  }

  private branchFor(agent: Agent): string | undefined {
    if (agent.branch) return agent.branch;
    const seen = this.branches.get(agent.id);
    // Only while it works: later the folder may be on another branch altogether.
    if (seen || !agent.cwd || (agent.status !== 'running' && agent.status !== 'waiting')) return seen;
    const branch = branchOf(agent.cwd);
    if (branch) this.branches.set(agent.id, branch);
    return branch;
  }

  private note(agent: Agent): void {
    if (!agent.repo) return;
    let changed = false;
    // A session that moved between branches spent money on each of them.
    for (const [branch, usd] of Object.entries(agent.cost?.byBranch ?? {})) {
      if (NOT_TASKS.includes(branch)) continue;
      const r = this.record(agent.repo, branch, agent.lastEventAt);
      if (r.costs[agent.id] !== usd) {
        r.costs[agent.id] = usd;
        changed = true;
      }
    }

    const key = this.keyFor(agent);
    if (key) {
      const known = this.records.has(key);
      const r = this.record(agent.repo, this.branchFor(agent)!, agent.lastEventAt);
      changed ||= !known;
      if (agent.cost?.partial && !r.partial) changed = r.partial = true;
      const at = agent.lastEventAt ?? '';
      if (at > r.updatedAt) r.updatedAt = at;
      const stage = stageOf(agent.role, agent.status === 'finished');
      // A role outranks a guess; otherwise the later event wins. "merged" is only ever yours to undo.
      const moves = stage && r.stage !== 'merged' && (r.by === 'guess' || at > r.stageAt);
      // A review that finishes without a new line of its own still moves the task on.
      const finished = stage === 'merge' && r.stage === 'review' && at >= r.stageAt;
      let moved = false;
      if (moves || finished) {
        moved = r.stage !== stage;
        changed ||= moved;
        Object.assign(r, { stage, stageAt: at, by: 'role' });
      }
      if (agent.stage !== r.stage || !agent.branch) this.store.annotate(agent.id, { stage: r.stage, branch: r.branch });
      if (moved) this.spread(key, r.stage);
    }
    if (changed) this.changed();
  }

  private record(repo: string, branch: string, at: string | undefined): Record_ {
    const key = taskKey(repo, branch);
    let r = this.records.get(key);
    if (!r) {
      const time = at ?? new Date(this.now()).toISOString();
      r = { repo, branch, stage: 'implement', stageAt: time, by: 'guess', updatedAt: time, costs: {} };
      this.records.set(key, r);
    }
    return r;
  }

  private changed(): void {
    this.emit('change');
    if (this.file) this.saving ??= setTimeout(() => this.flush(), 2000).unref();
  }

  private load(): void {
    if (!this.file) return;
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    try {
      for (const [key, r] of Object.entries<Record_>(JSON.parse(text).tasks)) {
        if (!STAGES.includes(r.stage) || typeof r.repo !== 'string' || typeof r.branch !== 'string' || !r.costs) continue;
        if (this.now() - Date.parse(r.updatedAt) < FORGET_MS) this.records.set(key, r);
      }
    } catch {
      console.error(`[tasks] ${this.file} is not valid; starting afresh`);
    }
  }
}
