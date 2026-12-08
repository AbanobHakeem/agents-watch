// Claude Code adapter. Read-only: it watches Claude's files and never writes to them.
//   sessions/<pid>.json             one file per live session (its .key siblings are never read)
//   projects/<project>/<id>.jsonl   the session transcript, one event per line
//   projects/<project>/<id>/subagents/agent-*.jsonl (+ .meta.json)   one per subagent

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import { costOf } from '../core/pricing.ts';
import type { Store } from '../core/store.ts';
import { emptyTokens, type Agent, type TokenTotals } from '../core/types.ts';
import type { AgentPaths } from '../platform/paths.ts';
import { projectName } from '../platform/paths.ts';
import { repoRoot } from '../platform/repo.ts';
import type { ProcessScanner } from '../platform/processes.ts';
import {
  claudeStatus,
  parseSessionFile,
  parseSubagentMeta,
  parseTranscriptLine,
  subagentStatus,
  type ClaudeSessionFile,
  type ClaudeSubagentMeta,
} from './claude-parse.ts';
import { LineTail } from './tail.ts';

const FINISHED_KEEP_MS = 10 * 60_000;
const LOCATE_RETRY_MS = 5_000;
/** Subagents not written to for this long are left out, so old ones do not bury the live ones. */
const SUBAGENT_RECENT_MS = 30 * 60_000;

/** What is learned by reading one transcript, of a session or of a subagent. */
interface TranscriptState {
  agentId: string;
  tail?: LineTail;
  loaded: boolean;
  seenMessages: Set<string>;
  tokens: TokenTotals;
  contextTokens?: number;
  branch?: string;
  /** Estimated dollars, by the branch the work was done on ('' when unknown). */
  spent: Map<string, number>;
  unpriced?: boolean;
  title?: string;
  model?: string;
  startedAt?: string;
  lastEventAt?: string;
  lastAction?: string;
  /** Tool calls in this transcript that started a subagent. */
  spawns: Set<string>;
  plan?: { file?: string; text?: string };
}

interface SubagentState extends TranscriptState {
  meta?: ClaudeSubagentMeta;
}

interface SessionState extends TranscriptState {
  session: ClaudeSessionFile;
  transcript?: string;
  ended: boolean;
  /** Keyed by subagent file name without extension. */
  subagents: Map<string, SubagentState>;
  scanningSubagents?: boolean;
}

function emptyTranscript(agentId: string): TranscriptState {
  return { agentId, loaded: false, seenMessages: new Set(), tokens: emptyTokens(), spawns: new Set(), spent: new Map() };
}

function costSoFar(state: TranscriptState): Agent['cost'] {
  if (!state.spent.size) return undefined;
  const byBranch = Object.fromEntries([...state.spent].filter(([branch]) => branch));
  const usd = [...state.spent.values()].reduce((a, b) => a + b, 0);
  return { usd, byBranch, ...(state.unpriced && { partial: true }) };
}

export class ClaudeAdapter {
  private store: Store;
  private scanner: ProcessScanner;
  private paths: AgentPaths['claude'];
  /** Keyed by the session file path. */
  private sessions = new Map<string, SessionState>();
  private byTranscript = new Map<string, SessionState>();
  private watchers: FSWatcher[] = [];
  private transcriptWatcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private onScan = () => this.renderAll();

  /** Folders where AgentWatch runs Claude itself, for the work log: not agents of yours. */
  private ours: Set<string>;

  constructor(store: Store, scanner: ProcessScanner, paths: AgentPaths['claude'], ours: string[] = []) {
    this.ours = new Set(ours.map((folder) => path.resolve(folder)));
    this.store = store;
    this.scanner = scanner;
    this.paths = paths;
  }

  start(): void {
    if (!fs.existsSync(this.paths.sessions)) {
      console.log(`[claude] ${this.paths.sessions} not found, Claude Code adapter idle`);
      return;
    }
    const isSessionFile = (p: string) => path.extname(p) === '.json';

    const sessionWatcher = watch(this.paths.sessions, {
      depth: 0,
      ignored: (p, stats) => !!stats?.isFile() && !isSessionFile(p),
    });
    sessionWatcher
      .on('add', (p) => void this.onSessionFile(p))
      .on('change', (p) => void this.onSessionFile(p))
      .on('unlink', (p) => this.onSessionGone(p))
      .on('error', (err) => console.error('[claude] watcher error:', err));
    this.watchers.push(sessionWatcher);

    this.transcriptWatcher = watch([], { ignoreInitial: true });
    this.transcriptWatcher.on('change', (p) => void this.byTranscript.get(p)?.tail?.read());
    this.watchers.push(this.transcriptWatcher);

    // Liveness and "idle after a while" both change without any file changing.
    this.scanner.on('scan', this.onScan);
    this.timer = setInterval(() => this.locateMissingTranscripts(), LOCATE_RETRY_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.scanner.off('scan', this.onScan);
    await Promise.all(this.watchers.map((w) => w.close()));
  }

  private async onSessionFile(file: string): Promise<void> {
    if (!file.endsWith('.json')) return;
    let text: string;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch {
      return;
    }
    const session = parseSessionFile(text);
    if (!session || (session.cwd && this.ours.has(path.resolve(session.cwd)))) return;

    let state = this.sessions.get(file);
    if (!state || state.session.sessionId !== session.sessionId) {
      // The same process moved to another session (for example /clear): drop the old one.
      if (state) this.forget(state);
      state = {
        ...emptyTranscript(`claude:${session.sessionId}`),
        session,
        ended: false,
        subagents: new Map(),
      };
      this.sessions.set(file, state);
      this.render(state);
      await this.attachTranscript(state);
    } else {
      state.session = session;
      this.render(state);
    }
  }

  private onSessionGone(file: string): void {
    const state = this.sessions.get(file);
    if (!state) return;
    state.ended = true;
    this.render(state);
    setTimeout(() => {
      if (this.sessions.get(file) !== state) return;
      this.sessions.delete(file);
      this.forget(state);
    }, FINISHED_KEEP_MS).unref();
  }

  private forget(state: SessionState): void {
    if (state.transcript) {
      this.byTranscript.delete(state.transcript);
      this.transcriptWatcher?.unwatch(state.transcript);
    }
    for (const child of state.subagents.values()) this.store.remove(child.agentId);
    this.store.remove(state.agentId);
  }

  private locateMissingTranscripts(): void {
    for (const state of this.sessions.values()) {
      if (!state.transcript && !state.ended) void this.attachTranscript(state);
    }
  }

  /** Find the transcript under projects/. The folder name is derived from cwd, but how
   *  is a Claude Code detail, so try the usual encoding first and then look everywhere. */
  private async findTranscript(session: ClaudeSessionFile): Promise<string | undefined> {
    const fileName = `${session.sessionId}.jsonl`;
    if (session.cwd) {
      const guess = path.join(this.paths.projects, session.cwd.replace(/[^a-zA-Z0-9]/g, '-'), fileName);
      if (fs.existsSync(guess)) return guess;
    }
    let dirs: string[];
    try {
      dirs = await fsp.readdir(this.paths.projects);
    } catch {
      return undefined;
    }
    for (const dir of dirs) {
      const candidate = path.join(this.paths.projects, dir, fileName);
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  }

  private async attachTranscript(state: SessionState): Promise<void> {
    const file = await this.findTranscript(state.session);
    if (!file || state.transcript) return;
    state.transcript = file;
    state.tail = new LineTail(file, (line) => this.onTranscriptLine(state, line, () => this.render(state)));
    this.byTranscript.set(file, state);
    this.transcriptWatcher?.add(file);
    // Read the history quietly, then announce the result once.
    await state.tail.read();
    state.loaded = true;
    this.render(state);
    await this.refreshSubagents(state);
  }

  private onTranscriptLine(state: TranscriptState, line: string, render: () => void): void {
    const parsed = parseTranscriptLine(line);
    if (!parsed) return;
    if (parsed.title) state.title = parsed.title;
    if (parsed.model) state.model = parsed.model;
    if (parsed.branch) state.branch = parsed.branch;
    state.startedAt ??= parsed.time;
    for (const id of parsed.spawns ?? []) state.spawns.add(id);
    if (parsed.plan) this.notePlan(state, parsed.plan);
    if (parsed.messageId && parsed.usage && !state.seenMessages.has(parsed.messageId)) {
      state.seenMessages.add(parsed.messageId);
      const u = parsed.usage;
      state.tokens.input += u.input;
      state.tokens.output += u.output;
      state.tokens.cacheRead += u.cacheRead;
      state.tokens.cacheWrite += u.cacheWrite;
      state.contextTokens = u.input + u.cacheRead + u.cacheWrite;
      const usd = costOf(parsed.model, { ...u, write1h: parsed.write1h, fast: parsed.fast });
      const branch = state.branch ?? '';
      if (usd !== undefined) state.spent.set(branch, (state.spent.get(branch) ?? 0) + usd);
      // Lines Claude Code writes itself carry no model and cost nothing.
      else if (u.input + u.output + u.cacheRead + u.cacheWrite > 0) state.unpriced = true;
    }
    for (const ev of parsed.events) {
      const time = parsed.time ?? new Date().toISOString();
      state.lastEventAt = time;
      state.lastAction = ev.summary;
      this.store.addEvent({ agentId: state.agentId, time, ...ev }, { silent: !state.loaded });
    }
    if (state.loaded) render();
  }

  /** Transcripts are not trusted to name any file: only ones in the plans folder are kept. */
  private notePlan(state: TranscriptState, plan: { file?: string; text?: string }): void {
    const file = plan.file && path.resolve(plan.file);
    const inPlans = !!file && path.dirname(file) === path.resolve(this.paths.plans) && file.endsWith('.md');
    // A write elsewhere is just a markdown file; a presented plan without a file still counts.
    if (!inPlans && (plan.file || !plan.text)) return;
    state.plan = { file: inPlans ? file : undefined, text: plan.text ?? state.plan?.text };
  }

  /** Pick up new subagents, read what they wrote, and drop the ones that went quiet. */
  private async refreshSubagents(session: SessionState): Promise<void> {
    if (!session.transcript || session.scanningSubagents) return;
    session.scanningSubagents = true;
    try {
      const dir = path.join(session.transcript.slice(0, -'.jsonl'.length), 'subagents');
      let names: string[];
      try {
        names = await fsp.readdir(dir);
      } catch {
        return; // Most sessions never start one.
      }
      for (const file of names) {
        if (!file.startsWith('agent-') || !file.endsWith('.jsonl')) continue;
        const name = file.slice(0, -'.jsonl'.length);
        const full = path.join(dir, file);
        let mtime: number;
        try {
          mtime = (await fsp.stat(full)).mtimeMs;
        } catch {
          continue;
        }
        let child = session.subagents.get(name);
        if (Date.now() - mtime > SUBAGENT_RECENT_MS) {
          if (child) {
            session.subagents.delete(name);
            this.store.remove(child.agentId);
          }
          continue;
        }
        if (!child) {
          const created: SubagentState = emptyTranscript(`${session.agentId}:${name}`);
          created.tail = new LineTail(full, (line) =>
            this.onTranscriptLine(created, line, () => this.renderSubagent(session, created)),
          );
          session.subagents.set(name, (child = created));
        }
        // The meta file changes once, when the subagent finishes.
        if (!child.meta?.finished) {
          try {
            child.meta = parseSubagentMeta(await fsp.readFile(path.join(dir, `${name}.meta.json`), 'utf8')) ?? child.meta;
          } catch {
            // Not written yet.
          }
        }
        await child.tail!.read();
        child.loaded = true;
        this.renderSubagent(session, child);
      }
    } finally {
      session.scanningSubagents = false;
    }
  }

  private renderAll(): void {
    for (const state of this.sessions.values()) {
      // Backstop for missed file events (Windows can delay them while the writer holds the file open).
      if (state.loaded) void state.tail?.read();
      this.render(state);
      if (state.loaded) void this.refreshSubagents(state);
    }
  }

  private isAlive(state: SessionState): boolean {
    return !state.ended && this.scanner.isAlive(state.session.pid);
  }

  private render(state: SessionState): void {
    const s = state.session;
    if (state.plan) this.store.setPlan(state.agentId, state.plan);
    this.store.upsert({
      ...this.common(state, s.cwd),
      status: claudeStatus({ alive: this.isAlive(state), sessionStatus: s.status, lastEventAt: state.lastEventAt }),
      pid: s.pid,
      title: state.title ?? s.name,
      startedAt: s.startedAt ? new Date(s.startedAt).toISOString() : undefined,
      entrypoint: s.entrypoint,
      hasPlan: state.plan ? true : undefined,
      blocked: s.status === 'waiting' ? String(s.waitingFor ?? 'your answer') : undefined,
    });
  }

  private renderSubagent(session: SessionState, child: SubagentState): void {
    const meta = child.meta;
    // A subagent started by another subagent hangs under that one.
    const spawner =
      meta?.toolUseId && [...session.subagents.values()].find((other) => other.spawns.has(meta.toolUseId!));
    this.store.upsert({
      ...this.common(child, session.session.cwd),
      status: subagentStatus({
        parentAlive: this.isAlive(session),
        finished: meta?.finished,
        lastEventAt: child.lastEventAt,
      }),
      parentId: spawner ? spawner.agentId : session.agentId,
      role: meta?.agentType,
      title: meta?.description,
      startedAt: child.startedAt,
    });
  }

  private common(state: TranscriptState, cwd: string | undefined): Omit<Agent, 'status'> {
    return {
      id: state.agentId,
      source: 'claude',
      cwd,
      project: cwd ? projectName(cwd) : undefined,
      repo: cwd ? repoRoot(cwd) : undefined,
      model: state.model,
      lastEventAt: state.lastEventAt,
      lastAction: state.lastAction,
      tokens: { ...state.tokens },
      contextTokens: state.contextTokens,
      branch: state.branch,
      cost: costSoFar(state),
    };
  }
}
