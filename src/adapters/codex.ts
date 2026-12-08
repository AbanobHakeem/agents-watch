// Codex adapter. Read-only: it watches Codex's files and never writes to them.
//   sessions/YYYY/MM/DD/rollout-*.jsonl   one file per thread, one event per line
//   session_index.jsonl                   thread names
//   goals_1.sqlite                        the goal of each thread

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { Store } from '../core/store.ts';
import { emptyTokens, type Agent, type TokenTotals } from '../core/types.ts';
import type { AgentPaths } from '../platform/paths.ts';
import { projectName } from '../platform/paths.ts';
import { repoRoot } from '../platform/repo.ts';
import { agentSourceOf, type ProcessScanner } from '../platform/processes.ts';
import { readGoals } from './codex-goals.ts';
import { codexStatus, parseRolloutLine, type CodexMeta } from './codex-parse.ts';
import { LineTail } from './tail.ts';

/** Sessions not written to for this long are history, not something to watch. */
const RECENT_MS = 24 * 60 * 60_000;

interface ThreadState {
  tail: LineTail;
  loaded: boolean;
  meta?: CodexMeta;
  model?: string;
  tokens: TokenTotals;
  contextTokens?: number;
  prompt?: string;
  turnOpen?: boolean;
  plan?: string;
  lastEventAt?: string;
  lastAction?: string;
}

/**
 * Codex 0.174 and later keep a lock file for each open session, so one without it is closed even
 * while other Codex processes run. Older sessions, and subagent threads, cannot be told this way.
 */
export function isClosedThread(root: string, meta: CodexMeta): boolean {
  const [major = 0, minor = 0] = (meta.cliVersion ?? '').split('.').map(Number);
  if (meta.subagent || meta.parentId || (major === 0 && !(minor >= 174))) return false;
  const locks = path.join(root, 'thread-writer-locks');
  return fs.existsSync(locks) && !fs.existsSync(path.join(locks, `${meta.id}.lock`));
}

export class CodexAdapter {
  private store: Store;
  private scanner: ProcessScanner;
  private paths: AgentPaths['codex'];
  /** Keyed by rollout file path. */
  private threads = new Map<string, ThreadState>();
  private names = new Map<string, string>();
  private goals = new Map<string, string>();
  private goalsStamp = '';
  private watchers: FSWatcher[] = [];
  private onScan = () => this.refresh();

  constructor(store: Store, scanner: ProcessScanner, paths: AgentPaths['codex']) {
    this.store = store;
    this.scanner = scanner;
    this.paths = paths;
  }

  start(): void {
    if (!fs.existsSync(this.paths.sessions)) {
      console.log(`[codex] ${this.paths.sessions} not found, Codex adapter idle`);
      return;
    }

    const sessions = watch(this.paths.sessions, { alwaysStat: true });
    sessions
      .on('add', (p, stats) => {
        if (stats && Date.now() - stats.mtimeMs <= RECENT_MS) void this.onRollout(p);
      })
      // A change to an old file means the session was resumed.
      .on('change', (p) => void this.onRollout(p))
      .on('unlink', (p) => this.drop(p))
      .on('error', (err) => console.error('[codex] watcher error:', err));

    const index = watch(this.paths.index);
    index
      .on('add', () => void this.readNames())
      .on('change', () => void this.readNames())
      .on('error', (err) => console.error('[codex] watcher error:', err));

    this.watchers.push(sessions, index);
    this.scanner.on('scan', this.onScan);
  }

  async stop(): Promise<void> {
    this.scanner.off('scan', this.onScan);
    await Promise.all(this.watchers.map((w) => w.close()));
  }

  private async readNames(): Promise<void> {
    let text: string;
    try {
      text = await fsp.readFile(this.paths.index, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      try {
        const d = JSON.parse(line);
        // Later lines win: renames are appended.
        if (typeof d.id === 'string' && typeof d.thread_name === 'string') this.names.set(d.id, d.thread_name);
      } catch {
        // Blank or half-written line.
      }
    }
    for (const state of this.threads.values()) this.render(state);
  }

  private async onRollout(file: string): Promise<void> {
    if (!path.basename(file).startsWith('rollout-') || !file.endsWith('.jsonl')) return;
    const existing = this.threads.get(file);
    if (existing) return existing.tail.read();

    const state: ThreadState = {
      tail: new LineTail(file, (line) => this.onLine(state, line)),
      loaded: false,
      tokens: emptyTokens(),
    };
    this.threads.set(file, state);
    // Read the history quietly, then announce the result once.
    await state.tail.read();
    state.loaded = true;
    this.render(state);
  }

  private onLine(state: ThreadState, line: string): void {
    const parsed = parseRolloutLine(line);
    if (!parsed) return;
    // A resumed session repeats its metadata; the first one describes this thread.
    if (parsed.meta) state.meta ??= parsed.meta;
    if (parsed.model) state.model = parsed.model;
    if (parsed.tokens) state.tokens = parsed.tokens;
    if (parsed.contextTokens !== undefined) state.contextTokens = parsed.contextTokens;
    if (parsed.prompt) state.prompt ??= parsed.prompt;
    if (parsed.turnOpen !== undefined) state.turnOpen = parsed.turnOpen;
    if (parsed.time) state.lastEventAt = parsed.time;
    if (parsed.plan) state.plan = parsed.plan;

    for (const ev of parsed.events) {
      // "Turn finished" is shown in the feed but should not hide what the agent last did.
      if (ev.kind !== 'finished') state.lastAction = ev.summary;
      if (!state.meta) continue;
      const time = parsed.time ?? new Date().toISOString();
      this.store.addEvent({ agentId: `codex:${state.meta.id}`, time, ...ev }, { silent: !state.loaded });
    }
    if (state.loaded) this.render(state);
  }

  private refreshGoals(): void {
    // SQLite writes go to the -wal file first, so watch the times of both.
    const stamp = [this.paths.goals, `${this.paths.goals}-wal`]
      .map((f) => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0)
      .join();
    if (stamp === this.goalsStamp) return;
    const goals = readGoals(this.paths.goals);
    if (!goals) return; // busy or unreadable: try again on the next scan
    this.goals = goals;
    this.goalsStamp = stamp;
  }

  private refresh(): void {
    this.refreshGoals();
    for (const [file, state] of this.threads) {
      if (!state.loaded) continue;
      if (state.lastEventAt && Date.now() - Date.parse(state.lastEventAt) > RECENT_MS) {
        this.drop(file);
        continue;
      }
      // Backstop for missed file events (Windows can delay them while the writer holds the file open).
      void state.tail.read();
      this.render(state);
    }
  }

  private drop(file: string): void {
    const state = this.threads.get(file);
    if (!state) return;
    this.threads.delete(file);
    if (state.meta) this.store.remove(`codex:${state.meta.id}`);
  }

  private codexRunning(): boolean {
    if (!this.scanner.scanned) return true;
    return [...this.scanner.agents.values()].some((p) => agentSourceOf(p) === 'codex');
  }

  private render(state: ThreadState): void {
    const m = state.meta;
    if (!m) return;
    const title = m.subagent ? undefined : (this.names.get(m.id) ?? state.prompt);
    const agent: Agent = {
      id: `codex:${m.id}`,
      source: 'codex',
      status: codexStatus({
        alive: this.codexRunning() && !isClosedThread(this.paths.root, m),
        turnOpen: state.turnOpen,
        lastEventAt: state.lastEventAt,
      }),
      cwd: m.cwd,
      project: m.cwd ? projectName(m.cwd) : undefined,
      repo: m.cwd ? repoRoot(m.cwd) : undefined,
      role: m.subagent,
      model: state.model,
      title,
      parentId: m.parentId ? `codex:${m.parentId}` : undefined,
      startedAt: m.startedAt,
      lastEventAt: state.lastEventAt,
      lastAction: state.lastAction,
      tokens: { ...state.tokens },
      contextTokens: state.contextTokens,
      entrypoint: m.originator,
      goal: this.goals.get(m.id),
      hasPlan: state.plan ? true : undefined,
    };
    if (state.plan) this.store.setPlan(agent.id, { text: state.plan });
    this.store.upsert(agent);
  }
}
