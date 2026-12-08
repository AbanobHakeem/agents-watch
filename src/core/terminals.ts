// The agents AgentWatch started itself. Each runs in a terminal the service owns, which is
// what makes it possible to type a message into it, interrupt it or stop it.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import headless from '@xterm/headless';
import { findCodexPrompt, type CodexPrompt } from '../adapters/codex-prompt.ts';
import { projectName } from '../platform/paths.ts';
import { agentSourceOf } from '../platform/processes.ts';
import { spawnPty, type Pty, type PtyOptions } from '../platform/pty.ts';
import { repoRoot } from '../platform/repo.ts';
import type { Approvals } from './approvals.ts';
import { matchCodexProcesses, type ProcessTree } from './hierarchy.ts';
import type { Store } from './store.ts';
import { emptyTokens, type Source } from './types.ts';

const MAX_BUFFER = 200_000;
const KEEP_EXITED_MS = 10 * 60_000;
const SUBMIT_DELAY_MS = 150;
const KILL_AFTER_MS = 5_000;
const SCREEN_SETTLE_MS = 200;
/** How long after your last keystroke a colleague's message may be typed. */
const TYPING_PAUSE_MS = 30_000;

export interface Position {
  title: string;
  charter?: string;
}

export interface StartOptions {
  command: string;
  args?: string[];
  cwd: string;
  cols?: number;
  rows?: number;
  role?: string;
  parentId?: string;
  area?: string;
  /** The company role you hired it into, given to its session as soon as there is one. */
  position?: Position;
  /** It is being started for a company role, so it is given the company tools. */
  company?: boolean;
  /** The session this terminal continues, when it reopens one that already exists. */
  agentId?: string;
}

export interface TerminalEvents {
  data: [string];
  exit: [number];
  /** Codex's approval question appeared, changed or went away. */
  prompt: [CodexPrompt | undefined];
}

/** A message as it will be typed: no control characters, so it cannot press keys of its own. */
export function cleanMessage(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
}

export class Terminal extends EventEmitter<TerminalEvents> {
  readonly id = randomBytes(6).toString('hex');
  readonly startedAt = new Date().toISOString();
  buffer = '';
  exitCode?: number;
  /** The session this terminal turned out to be, once its tool has written one. */
  agentId?: string;
  /** When you last typed into it yourself, so a colleague's message is not typed into your sentence. */
  lastTyped = 0;
  /** Set when the program asks for pasted text to be marked as such. */
  bracketedPaste = false;
  private sending = Promise.resolve();
  readonly options: StartOptions;
  readonly source: Source;
  private proc: Pty;
  /** A rendered copy of the screen, kept only where a question has to be read off it. */
  private screen?: InstanceType<typeof headless.Terminal>;
  private screenTimer?: NodeJS.Timeout;
  prompt?: CodexPrompt;

  constructor(options: StartOptions, spawn: (o: PtyOptions) => Pty) {
    super();
    this.setMaxListeners(50);
    this.options = options;
    this.source = agentSourceOf({ name: path.basename(options.command) }) ?? 'unknown';
    this.proc = spawn({
      command: options.command,
      args: options.args ?? [],
      cwd: options.cwd,
      cols: options.cols ?? 100,
      rows: options.rows ?? 30,
    });
    if (this.source === 'codex') {
      this.screen = new headless.Terminal({
        cols: options.cols ?? 100,
        rows: options.rows ?? 30,
        allowProposedApi: true,
      });
    }
    this.proc.onData((data) => {
      const mode = data.lastIndexOf('\x1b[?2004');
      if (mode !== -1) this.bracketedPaste = data[mode + 7] === 'h';
      this.buffer += data;
      if (this.buffer.length > MAX_BUFFER) this.buffer = this.buffer.slice(-MAX_BUFFER);
      this.emit('data', data);
      this.screen?.write(data, () => {
        this.screenTimer ??= setTimeout(() => this.readScreen(), SCREEN_SETTLE_MS);
      });
    });
    this.proc.onExit((code) => {
      this.exitCode = code;
      clearTimeout(this.screenTimer);
      this.setPrompt(undefined);
      this.emit('exit', code);
    });
  }

  get pid(): number {
    return this.proc.pid;
  }

  get exited(): boolean {
    return this.exitCode !== undefined;
  }

  write(data: string): void {
    if (!this.exited) this.proc.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return;
    const clamp = (n: number) => Math.min(500, Math.max(2, Math.floor(n)));
    this.proc.resize(clamp(cols), clamp(rows));
    this.screen?.resize(clamp(cols), clamp(rows));
  }

  private visibleLines(): string[] {
    const buffer = this.screen!.buffer.active;
    return Array.from({ length: this.screen!.rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '');
  }

  private readScreen(): void {
    this.screenTimer = undefined;
    if (!this.exited) this.setPrompt(findCodexPrompt(this.visibleLines()));
  }

  private setPrompt(next: CodexPrompt | undefined): void {
    if (JSON.stringify(next) === JSON.stringify(this.prompt)) return;
    this.prompt = next;
    this.emit('prompt', next);
  }

  /** Press the key for an answer, only if that very question is still on the screen. */
  answer(question: CodexPrompt, allow: boolean): void {
    if (!this.screen || JSON.stringify(findCodexPrompt(this.visibleLines())) !== JSON.stringify(question)) return;
    this.write(allow ? 'y' : '\x1b');
  }

  /** Type a message and press Enter. Control characters are removed so text cannot act as keys. */
  send(text: string): Promise<void> {
    const clean = cleanMessage(text);
    if (!clean) return Promise.resolve();
    this.sending = this.sending.then(async () => {
      this.write(this.bracketedPaste ? `\x1b[200~${clean}\x1b[201~` : clean.replace(/\n/g, ' '));
      // Terminal programs treat Enter that arrives with the text as part of a paste.
      await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
      this.write('\r');
    });
    return this.sending;
  }

  /** Escape: stops the current turn in Claude Code and Codex without closing them. */
  interrupt(): void {
    this.write('\x1b');
  }

  stop(): void {
    if (this.exited) return;
    this.proc.kill();
    setTimeout(() => !this.exited && this.proc.kill(true), KILL_AFTER_MS).unref();
  }
}

export class Terminals {
  private all = new Map<string, Terminal>();
  private store: Store;
  private spawn: (o: PtyOptions) => Pty;
  private approvals?: Approvals;
  /** Called once when the session of an agent you hired turns up. */
  onHired?: (agentId: string, position: Position) => void;

  constructor(store: Store, spawn: (o: PtyOptions) => Pty = spawnPty, approvals?: Approvals) {
    this.store = store;
    this.spawn = spawn;
    this.approvals = approvals;
  }

  get(id: string): Terminal | undefined {
    return this.all.get(id);
  }

  list(): Terminal[] {
    return [...this.all.values()];
  }

  /** Command-line settings that give an agent the company tools. */
  companyArgs?: (command: string) => string[];

  start(options: StartOptions): Terminal {
    if (!path.isAbsolute(options.cwd) || !fs.statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`not a folder: ${options.cwd}`);
    }
    const tools = options.position || options.company ? (this.companyArgs?.(options.command) ?? []) : [];
    const terminal = new Terminal(tools.length ? { ...options, args: [...tools, ...(options.args ?? [])] } : options, this.spawn);
    this.all.set(terminal.id, terminal);
    if (options.agentId && this.store.get(options.agentId)) {
      // Reopening a session: it keeps its row, which now has a terminal.
      terminal.agentId = options.agentId;
      this.store.annotate(options.agentId, { terminalId: terminal.id, terminalExited: undefined });
    } else {
      this.showPlaceholder(terminal);
    }
    terminal.on('exit', (code) => this.onExit(terminal, code));
    terminal.on('prompt', (prompt) => this.onPrompt(terminal, prompt));
    return terminal;
  }

  /** Match terminals to the sessions their tools have written, using the process tree. */
  adopt(tree: ProcessTree): void {
    const waiting = new Map<number, Terminal>();
    for (const t of this.all.values()) {
      if (t.exited) continue;
      // A tool can switch to a new session in the same process (for example /clear).
      if (t.agentId && !this.store.get(t.agentId)) {
        t.agentId = undefined;
        this.showPlaceholder(t);
      }
      if (!t.agentId) waiting.set(t.pid, t);
    }
    if (!waiting.size) return;

    const agents = this.store.list();
    const owners = matchCodexProcesses(agents, tree);
    for (const a of agents) {
      if (a.pid && !a.id.startsWith('term:') && a.status !== 'finished') owners.set(a.pid, a.id);
    }

    // Nearest first, so an agent started from inside our agent is not mistaken for it.
    const found = new Map<Terminal, { id: string; distance: number }>();
    for (const [pid, id] of owners) {
      const seen = new Set<number>();
      for (let at: number | undefined = pid, distance = 0; at && !seen.has(at); at = tree.parents.get(at), distance++) {
        seen.add(at);
        const t = waiting.get(at);
        if (!t) continue;
        if (this.store.get(id)?.source === t.source && distance < (found.get(t)?.distance ?? Infinity)) {
          found.set(t, { id, distance });
        }
        break;
      }
    }

    for (const [t, { id }] of found) {
      t.agentId = id;
      const { role, parentId, area } = t.options;
      this.store.annotate(id, { terminalId: t.id, ...(role && { role }), ...(parentId && { parentId }), ...(area && { area }) });
      this.store.remove(`term:${t.id}`);
      const { position } = t.options;
      if (position) {
        // Once only: if you then tell it to be something else, that stands.
        delete t.options.position;
        this.onHired?.(id, position);
      }
    }
  }

  /**
   * A way to type a colleague's message into this agent now: only between its turns, never into a
   * question it is asking, and not while you are typing there yourself.
   */
  typist(agentId: string, approvals: Approvals): ((text: string) => Promise<void>) | undefined {
    const agent = this.store.get(agentId);
    const t = agent?.terminalId ? this.all.get(agent.terminalId) : undefined;
    if (!agent || !t || t.exited || t.prompt || agent.blocked || approvals.has(agentId)) return undefined;
    // A placeholder row has no session yet, so there is no prompt to type into for certain.
    if (agentId.startsWith('term:') && (agent.source === 'claude' || agent.source === 'codex')) return undefined;
    if (agent.status !== 'waiting' && agent.status !== 'idle') return undefined;
    if (Date.now() - t.lastTyped < TYPING_PAUSE_MS) return undefined;
    return (text) => t.send(text);
  }

  stopAll(): void {
    for (const t of this.all.values()) t.stop();
  }

  private onPrompt(t: Terminal, prompt: CodexPrompt | undefined): void {
    this.approvals?.withdrawWhere((a) => a.terminalId === t.id);
    if (!prompt) return;
    const { question, detail, canApprove, canDeny } = prompt;
    this.approvals?.add(
      {
        agentId: t.agentId ?? `term:${t.id}`,
        terminalId: t.id,
        summary: question.replace(/^Would you like to /, '').replace(/\?$/, ''),
        detail,
        canApprove,
        canDeny,
      },
      (decision) => decision && t.answer(prompt, decision === 'allow'),
    );
  }

  private showPlaceholder(t: Terminal): void {
    const { cwd, role, parentId, area, command } = t.options;
    const hasAdapter = t.source === 'claude' || t.source === 'codex';
    this.store.upsert({
      id: `term:${t.id}`,
      source: t.source,
      status: t.exited ? 'finished' : 'unknown',
      pid: t.pid,
      cwd,
      project: projectName(cwd),
      repo: repoRoot(cwd),
      role,
      parentId,
      area,
      title: hasAdapter ? 'New session: continue in its terminal' : path.basename(command),
      startedAt: t.startedAt,
      lastEventAt: t.startedAt,
      lastAction: t.exited ? `Exited with code ${t.exitCode}` : undefined,
      tokens: emptyTokens(),
      terminalId: t.id,
      terminalExited: t.exited || undefined,
    });
  }

  private onExit(t: Terminal, code: number): void {
    if (t.agentId) this.store.annotate(t.agentId, { terminalExited: true });
    else this.showPlaceholder(t);
    setTimeout(() => {
      this.all.delete(t.id);
      this.store.remove(`term:${t.id}`);
      if (t.agentId) this.store.annotate(t.agentId, { terminalId: undefined, terminalExited: undefined });
    }, KEEP_EXITED_MS).unref();
  }
}
