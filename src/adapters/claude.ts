// Claude Code adapter. Read-only: it watches Claude's files and never writes to them.
//   sessions/<pid>.json             one file per live session (its .key siblings are never read)
//   projects/<project>/<id>.jsonl   the session transcript, one event per line

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { Store } from '../core/store.ts';
import { emptyTokens, type Agent, type TokenTotals } from '../core/types.ts';
import type { AgentPaths } from '../platform/paths.ts';
import { projectName } from '../platform/paths.ts';
import type { ProcessScanner } from '../platform/processes.ts';
import {
  claudeStatus,
  parseSessionFile,
  parseTranscriptLine,
  type ClaudeSessionFile,
} from './claude-parse.ts';
import { LineTail } from './tail.ts';

const FINISHED_KEEP_MS = 10 * 60_000;
const LOCATE_RETRY_MS = 5_000;

interface SessionState {
  agentId: string;
  session: ClaudeSessionFile;
  transcript?: string;
  tail?: LineTail;
  loaded: boolean;
  seenMessages: Set<string>;
  tokens: TokenTotals;
  contextTokens?: number;
  title?: string;
  model?: string;
  lastEventAt?: string;
  lastAction?: string;
  ended: boolean;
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

  constructor(store: Store, scanner: ProcessScanner, paths: AgentPaths['claude']) {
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
    this.scanner.on('scan', () => this.renderAll());
    this.timer = setInterval(() => this.locateMissingTranscripts(), LOCATE_RETRY_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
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
    if (!session) return;

    let state = this.sessions.get(file);
    if (!state || state.session.sessionId !== session.sessionId) {
      state = {
        agentId: `claude:${session.sessionId}`,
        session,
        loaded: false,
        seenMessages: new Set(),
        tokens: emptyTokens(),
        ended: false,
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
      if (state.transcript) {
        this.byTranscript.delete(state.transcript);
        this.transcriptWatcher?.unwatch(state.transcript);
      }
      this.store.remove(state.agentId);
    }, FINISHED_KEEP_MS).unref();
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
    state.tail = new LineTail(file, (line) => this.onTranscriptLine(state, line));
    this.byTranscript.set(file, state);
    this.transcriptWatcher?.add(file);
    // Read the history quietly, then announce the result once.
    await state.tail.read();
    state.loaded = true;
    this.render(state);
  }

  private onTranscriptLine(state: SessionState, line: string): void {
    const parsed = parseTranscriptLine(line);
    if (!parsed) return;
    if (parsed.title) state.title = parsed.title;
    if (parsed.model) state.model = parsed.model;
    if (parsed.messageId && parsed.usage && !state.seenMessages.has(parsed.messageId)) {
      state.seenMessages.add(parsed.messageId);
      const u = parsed.usage;
      state.tokens.input += u.input;
      state.tokens.output += u.output;
      state.tokens.cacheRead += u.cacheRead;
      state.tokens.cacheWrite += u.cacheWrite;
      state.contextTokens = u.input + u.cacheRead + u.cacheWrite;
    }
    for (const ev of parsed.events) {
      const time = parsed.time ?? new Date().toISOString();
      state.lastEventAt = time;
      state.lastAction = ev.summary;
      this.store.addEvent({ agentId: state.agentId, time, ...ev }, { silent: !state.loaded });
    }
    if (state.loaded) this.render(state);
  }

  private renderAll(): void {
    for (const state of this.sessions.values()) {
      // Backstop for missed file events (Windows can delay them while the writer holds the file open).
      if (state.loaded) void state.tail?.read();
      this.render(state);
    }
  }

  private render(state: SessionState): void {
    const s = state.session;
    const alive = !state.ended && this.scanner.isAlive(s.pid);
    const agent: Agent = {
      id: state.agentId,
      source: 'claude',
      status: claudeStatus({ alive, sessionStatus: s.status, lastEventAt: state.lastEventAt }),
      pid: s.pid,
      cwd: s.cwd,
      project: s.cwd ? projectName(s.cwd) : undefined,
      model: state.model,
      title: state.title ?? s.name,
      startedAt: s.startedAt ? new Date(s.startedAt).toISOString() : undefined,
      lastEventAt: state.lastEventAt,
      lastAction: state.lastAction,
      tokens: { ...state.tokens },
      contextTokens: state.contextTokens,
      entrypoint: s.entrypoint,
    };
    this.store.upsert(agent);
  }
}
