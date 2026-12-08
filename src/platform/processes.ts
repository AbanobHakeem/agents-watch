// Cross-platform process list. No /proc, no ps: systeminformation handles each system.

import { EventEmitter } from 'node:events';
import si from 'systeminformation';
import type { Source } from '../core/types.ts';

export interface ProcessInfo {
  pid: number;
  parentPid: number;
  name: string;
  command: string;
  path: string;
  started: string;
}

const KNOWN_AGENTS: Array<[RegExp, Source]> = [
  [/^claude$/, 'claude'],
  [/^codex$/, 'codex'],
  [/^antigravity([ -]ide)?$/, 'antigravity'],
  [/^cursor-agent$/, 'cursor'],
  [/^(ollama|llama-server)$/, 'local'],
];

/** Claude Code installed through npm can show up as plain Node running its package. */
const CLAUDE_PACKAGE = /@anthropic-ai[\\/]claude-code[\\/]/;

/** Which agent tool a process belongs to, if any. Works for "codex" and "codex.exe" alike. */
export function agentSourceOf(proc: Pick<ProcessInfo, 'name'> & { command?: string }): Source | undefined {
  const name = proc.name.toLowerCase().replace(/\.exe$/, '');
  if (name === 'node' && CLAUDE_PACKAGE.test(proc.command ?? '')) return 'claude';
  return KNOWN_AGENTS.find(([pattern]) => pattern.test(name))?.[1];
}

export async function listProcesses(): Promise<ProcessInfo[]> {
  const { list } = await si.processes();
  return list.map((p) => ({
    pid: p.pid,
    parentPid: p.parentPid,
    name: p.name,
    command: p.command,
    path: p.path,
    started: p.started,
  }));
}

/** A `claude -p` run ends with its answer, so it must not be given anything that keeps it waiting. */
export function isOneShot(command: string): boolean {
  return /\s(-p|--print)(\s|$)/.test(command) && !/--input-format[ =]stream-json/.test(command);
}

/** Is this the process of a session that stays open between turns? An unknown one is not. */
export async function staysOpen(pid: number): Promise<boolean> {
  const { list } = await si.processes();
  const found = list.find((p) => p.pid === pid);
  return !!found && !isOneShot(`${found.command} ${found.params}`);
}

/** Start time in milliseconds. The library reports local time as "YYYY-MM-DD HH:MM:SS". */
export function startedMs(proc: Pick<ProcessInfo, 'started'>): number {
  return Date.parse(proc.started.replace(' ', 'T'));
}

export interface ScannerEvents {
  scan: [Map<number, ProcessInfo>];
}

/** Reads the process list on an interval and reports the agent processes it finds. */
export class ProcessScanner extends EventEmitter<ScannerEvents> {
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Agent processes from the latest scan, by PID. */
  agents = new Map<number, ProcessInfo>();
  /** Every PID from the latest scan, so adapters can check liveness. */
  alive = new Set<number>();
  /** Parent PID of every process, for walking the process tree. */
  parents = new Map<number, number>();
  scanned = false;

  private intervalMs: number;

  constructor(intervalMs = 2000) {
    super();
    this.intervalMs = intervalMs;
  }

  start(): void {
    void this.scan();
    this.timer = setInterval(() => void this.scan(), this.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  isAlive(pid: number): boolean {
    // Before the first scan finishes, assume alive rather than flashing "finished".
    return !this.scanned || this.alive.has(pid);
  }

  async scan(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const all = await listProcesses();
      this.alive = new Set(all.map((p) => p.pid));
      this.parents = new Map(all.map((p) => [p.pid, p.parentPid]));
      this.agents = new Map(all.filter((p) => agentSourceOf(p)).map((p) => [p.pid, p]));
      this.scanned = true;
      this.emit('scan', this.agents);
    } catch (err) {
      console.error('[scanner] process scan failed:', (err as Error).message);
    } finally {
      this.running = false;
    }
  }
}
