// Antigravity adapter. Read-only: it never writes to Antigravity's files.
// The IDE (~/.gemini/antigravity-ide):
//   brain/<id>/.system_generated/logs/transcript.jsonl   one step per line
//   brain/<id>/implementation_plan.md, task.md           the plan
//   conversations/<id>.db                                the project folder
// The standalone app (~/.gemini/antigravity):
//   conversation_summaries.db                            one row per conversation, no steps

import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../core/store.ts';
import { emptyTokens, type Agent } from '../core/types.ts';
import type { AgentPaths } from '../platform/paths.ts';
import { projectName } from '../platform/paths.ts';
import { repoRoot } from '../platform/repo.ts';
import { agentSourceOf, type ProcessScanner } from '../platform/processes.ts';
import { readSummaries, readWorkspace } from './antigravity-db.ts';
import { canonical, parseStep, parseSummary, type Summary } from './antigravity-parse.ts';
import { codexStatus as turnStatus } from './codex-parse.ts';
import { LineTail } from './tail.ts';

/** Conversations not written to for this long are history, not something to watch. */
const RECENT_MS = 24 * 60 * 60_000;
const PLAN_FILES = ['implementation_plan.md', 'task.md'];

interface Conversation {
  id: string;
  tail: LineTail;
  loaded: boolean;
  cwd?: string;
  prompt?: string;
  turnOpen?: boolean;
  asking?: boolean;
  startedAt?: string;
  lastEventAt?: string;
  lastAction?: string;
  /** Company tool calls it has made that AgentWatch has not received yet. */
  calls?: Array<{ tool: string; args: string; at: number; claimed?: boolean }>;
}

/** A call can wait this long, for example while you are asked to allow it. */
const CALL_MS = 10 * 60_000;

export class AntigravityAdapter {
  private store: Store;
  private scanner: ProcessScanner;
  private paths: AgentPaths['antigravity'];
  /** IDE conversations, by id. */
  private conversations = new Map<string, Conversation>();
  /** Standalone app conversations, by id. */
  private summaries = new Map<string, Summary>();
  private summariesStamp = '';
  private onScan = () => void this.refresh();

  constructor(store: Store, scanner: ProcessScanner, paths: AgentPaths['antigravity']) {
    this.store = store;
    this.scanner = scanner;
    this.paths = paths;
  }

  start(): void {
    if (!fs.existsSync(this.paths.brain) && !fs.existsSync(this.paths.summaries)) {
      console.log(`[antigravity] ${this.paths.brain} not found, Antigravity adapter idle until it appears`);
    }
    // Polled with the process scan: brain/ holds far too much media to watch as a whole.
    this.scanner.on('scan', this.onScan);
    void this.refresh();
  }

  stop(): void {
    this.scanner.off('scan', this.onScan);
  }

  async refresh(): Promise<void> {
    this.refreshSummaries();
    await this.refreshConversations();
  }

  private async refreshConversations(): Promise<void> {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.paths.brain);
    } catch {
      // Not installed.
    }
    const recent = new Set<string>();
    const reads: Promise<void>[] = [];
    for (const id of names) {
      const file = path.join(this.paths.brain, id, '.system_generated', 'logs', 'transcript.jsonl');
      const stats = fs.statSync(file, { throwIfNoEntry: false });
      if (!stats || Date.now() - stats.mtimeMs > RECENT_MS) continue;
      recent.add(id);
      reads.push(this.follow(id, file));
    }
    for (const id of this.conversations.keys()) {
      if (recent.has(id)) continue;
      this.conversations.delete(id);
      this.store.remove(`antigravity:${id}`);
    }
    await Promise.all(reads);
  }

  private async follow(id: string, file: string): Promise<void> {
    let found = this.conversations.get(id);
    if (!found) {
      const state: Conversation = { id, loaded: false, tail: new LineTail(file, (line) => this.onLine(state, line)) };
      this.conversations.set(id, (found = state));
    }
    // The first read takes in the history quietly; the result is announced once.
    await found.tail.read();
    found.loaded = true;
    if (this.conversations.get(id) === found) this.render(found);
  }

  private onLine(state: Conversation, line: string): void {
    const step = parseStep(line);
    if (!step) return;
    if (step.prompt) state.prompt ??= step.prompt;
    if (step.planned) {
      const at = step.time ? Date.parse(step.time) : Date.now();
      state.calls = step.calls?.map((c) => ({ ...c, at }));
    }
    if (step.turnOpen !== undefined) {
      state.turnOpen = step.turnOpen;
      state.asking = step.asking;
    }
    if (step.time) {
      state.startedAt ??= step.time;
      // Steps are not always written in order.
      if (!state.lastEventAt || Date.parse(step.time) > Date.parse(state.lastEventAt)) state.lastEventAt = step.time;
    }
    for (const ev of step.events) {
      if (ev.kind !== 'finished') state.lastAction = ev.summary;
      const time = step.time ?? new Date().toISOString();
      this.store.addEvent({ agentId: `antigravity:${state.id}`, time, ...ev }, { silent: !state.loaded });
    }
  }

  /**
   * Which conversation made this call to the company tools. Antigravity does not say, but it
   * writes each call into the conversation's transcript, with its arguments.
   */
  async callerOf(tool: string, args: unknown, now = Date.now()): Promise<string | undefined> {
    await this.refreshConversations();
    const wanted = canonical(args ?? {});
    const open = [...this.conversations.values()].flatMap((c) =>
      (c.calls ?? []).filter((call) => call.tool === tool && !call.claimed && now - call.at < CALL_MS).map((call) => ({ id: c.id, call })),
    );
    const exact = open.filter((o) => o.call.args === wanted);
    // Written differently, it counts only if there is no one else it could be.
    const found = exact.length ? exact.sort((a, b) => a.call.at - b.call.at)[0] : open.length === 1 ? open[0] : undefined;
    if (!found) return undefined;
    found.call.claimed = true;
    return `antigravity:${found.id}`;
  }

  private refreshSummaries(): void {
    const file = this.paths.summaries;
    // SQLite writes go to the -wal file first, so watch the times of both.
    const stamp = [file, `${file}-wal`].map((f) => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0).join();
    if (stamp !== this.summariesStamp) {
      const rows = readSummaries(file);
      if (rows) {
        const next = new Map(rows.flatMap((row) => parseSummary(row) ?? []).map((s) => [s.id, s]));
        for (const id of this.summaries.keys()) if (!next.has(id)) this.store.remove(`antigravity:${id}`);
        this.summaries = next;
        this.summariesStamp = stamp;
      }
    }
    for (const s of this.summaries.values()) this.renderSummary(s);
  }

  private running(): boolean {
    if (!this.scanner.scanned) return true;
    return [...this.scanner.agents.values()].some((p) => agentSourceOf(p) === 'antigravity');
  }

  private agent(id: string, cwd: string | undefined): Agent {
    return {
      id: `antigravity:${id}`,
      source: 'antigravity',
      status: 'unknown',
      cwd,
      project: cwd ? projectName(cwd) : undefined,
      repo: cwd ? repoRoot(cwd) : undefined,
      tokens: emptyTokens(), // Antigravity does not record them in a readable form.
    };
  }

  private render(state: Conversation): void {
    state.cwd ??= readWorkspace(path.join(this.paths.conversations, `${state.id}.db`));
    const plan = PLAN_FILES.map((name) => path.join(this.paths.brain, state.id, name)).find((f) => fs.existsSync(f));
    if (plan) this.store.setPlan(`antigravity:${state.id}`, { file: plan });
    const status = turnStatus({ alive: this.running(), turnOpen: state.turnOpen, lastEventAt: state.lastEventAt });
    this.store.upsert({
      ...this.agent(state.id, state.cwd),
      status,
      blocked: state.asking && status !== 'finished' ? 'your answer' : undefined,
      title: state.prompt,
      startedAt: state.startedAt,
      lastEventAt: state.lastEventAt,
      lastAction: state.lastAction,
      entrypoint: 'antigravity-ide',
      hasPlan: plan ? true : undefined,
    });
  }

  private renderSummary(s: Summary): void {
    if (Date.now() - Date.parse(s.lastEventAt) > RECENT_MS) {
      this.store.remove(`antigravity:${s.id}`);
      return;
    }
    this.store.upsert({
      ...this.agent(s.id, s.cwd),
      status: turnStatus({ alive: !s.killed && this.running(), turnOpen: s.turnOpen, lastEventAt: s.lastEventAt }),
      title: s.title,
      role: s.role,
      parentId: s.parentId ? `antigravity:${s.parentId}` : undefined,
      lastEventAt: s.lastEventAt,
      entrypoint: 'antigravity',
    });
  }
}
