// Pure translation of Claude Code's files into the common shape.
// These formats are internal to Claude Code and change between versions:
// anything not understood is skipped, never thrown.

import { wokenFor } from '../core/notices.ts';
import type { EventKind, Status, TokenTotals } from '../core/types.ts';
import { baseName, oneLine, reply } from './text.ts';

/** ~/.claude/sessions/<pid>.json, one per running session. */
export interface ClaudeSessionFile {
  pid: number;
  sessionId: string;
  cwd?: string;
  startedAt?: number;
  name?: string;
  status?: string;
  /** Present while status is "waiting": what Claude is asking for. */
  waitingFor?: string;
  kind?: string;
  entrypoint?: string;
  updatedAt?: number;
}

export function parseSessionFile(text: string): ClaudeSessionFile | undefined {
  try {
    const d = JSON.parse(text);
    if (typeof d?.pid !== 'number' || typeof d?.sessionId !== 'string') return undefined;
    return d as ClaudeSessionFile;
  } catch {
    return undefined;
  }
}

export interface ParsedEvent {
  kind: EventKind;
  summary: string;
  human?: boolean;
}

export interface ParsedLine {
  time?: string;
  title?: string;
  model?: string;
  /** Usage is repeated on every line of a split assistant message; dedupe by this id. */
  messageId?: string;
  usage?: TokenTotals;
  /** Cache writes kept for an hour, and fast mode: both change the price. */
  write1h?: number;
  fast?: boolean;
  branch?: string;
  events: ParsedEvent[];
  /** Ids of the calls on this line that started a subagent. */
  spawns?: string[];
  /** A plan written or presented on this line. */
  plan?: { file?: string; text?: string };
}

/** subagents/agent-<id>.meta.json, written next to each subagent transcript. */
export interface ClaudeSubagentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  finished?: boolean;
}

export function parseSubagentMeta(text: string): ClaudeSubagentMeta | undefined {
  try {
    const d = JSON.parse(text);
    return d && typeof d === 'object' ? (d as ClaudeSubagentMeta) : undefined;
  } catch {
    return undefined;
  }
}

/** "Bash: npm test", "Edit User.php", "Grep invoice" and so on. */
export function describeToolCall(name: string, input: Record<string, unknown> = {}): string {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return oneLine(`${name}: ${str('command')}`);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return oneLine(`${name} ${baseName(input.file_path ?? input.notebook_path)}`);
    case 'Grep':
    case 'Glob':
      return oneLine(`${name} ${str('pattern')}`);
    case 'WebFetch':
      return oneLine(`WebFetch ${str('url')}`);
    case 'WebSearch':
      return oneLine(`WebSearch ${str('query')}`);
    case 'Agent':
    case 'Task':
      return oneLine(`Subagent: ${str('description') || str('subagent_type')}`);
    default:
      return oneLine(name);
  }
}

function usageOf(u: Record<string, unknown> | undefined): TokenTotals | undefined {
  if (!u) return undefined;
  const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
  return {
    input: n('input_tokens'),
    output: n('output_tokens'),
    cacheRead: n('cache_read_input_tokens'),
    cacheWrite: n('cache_creation_input_tokens'),
  };
}

type Block = { type?: string; [k: string]: unknown };

export function parseTranscriptLine(line: string): ParsedLine | undefined {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!d || typeof d !== 'object') return undefined;

  const out: ParsedLine = { events: [] };
  if (typeof d.timestamp === 'string') out.time = d.timestamp;
  if (typeof d.gitBranch === 'string' && d.gitBranch) out.branch = d.gitBranch;

  if (d.type === 'ai-title' && typeof d.aiTitle === 'string') {
    out.title = d.aiTitle;
    return out;
  }

  if (d.type === 'user' && !d.isMeta) {
    const content = d.message?.content;
    const human = d.origin?.kind === 'human' ? { human: true } : {};
    const woken = d.origin?.kind === 'task-notification' && typeof content === 'string' ? wokenFor(content) : undefined;
    if (woken !== undefined) {
      out.events.push(woken ? { kind: 'user', summary: oneLine(`From the page, ask a colleague: ${woken}`) } : { kind: 'tool_call', summary: 'Woken by AgentWatch: a colleague wrote' });
    } else if (typeof content === 'string') {
      if (content.trim()) out.events.push({ kind: 'user', summary: oneLine(content), ...human });
    } else if (Array.isArray(content)) {
      for (const b of content as Block[]) {
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          out.events.push({ kind: 'user', summary: oneLine(b.text), ...human });
        } else if (b.type === 'tool_result') {
          out.events.push(
            b.is_error
              ? { kind: 'error', summary: 'Tool failed' }
              : { kind: 'tool_result', summary: 'Tool finished' },
          );
        }
      }
    }
    return out;
  }

  if (d.type === 'assistant') {
    const m = d.message ?? {};
    if (typeof m.model === 'string' && !m.model.startsWith('<')) out.model = m.model;
    if (typeof m.id === 'string') out.messageId = m.id;
    out.usage = usageOf(m.usage);
    const hour = m.usage?.cache_creation?.ephemeral_1h_input_tokens;
    if (typeof hour === 'number' && hour > 0) out.write1h = hour;
    if (m.usage?.speed === 'fast') out.fast = true;
    for (const b of (Array.isArray(m.content) ? m.content : []) as Block[]) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.events.push(reply(b.text));
      } else if (b.type === 'thinking') {
        out.events.push({ kind: 'thinking', summary: 'Thinking' });
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        if ((b.name === 'Agent' || b.name === 'Task') && typeof b.id === 'string') (out.spawns ??= []).push(b.id);
        const i = (b.input ?? {}) as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
        if (b.name === 'ExitPlanMode') out.plan = { file: str(i.planFilePath), text: str(i.plan) };
        else if (b.name === 'Write' || b.name === 'Edit') {
          // Only a candidate: the adapter keeps it if the file is inside Claude's plans folder.
          const file = str(i.file_path);
          if (file?.endsWith('.md')) out.plan = { file, text: b.name === 'Write' ? str(i.content) : undefined };
        }
        out.events.push({
          kind: 'tool_call',
          summary: describeToolCall(b.name, (b.input ?? {}) as Record<string, unknown>),
        });
      }
    }
    return out;
  }

  return out;
}

const WAITING_WINDOW_MS = 10 * 60_000;

/**
 * Status from the two signals in PLAN.md: is the process alive, and what happened last.
 * Claude Code writes "busy" or "idle" into its session file; "idle" means its turn ended.
 */
export function claudeStatus(opts: {
  alive: boolean;
  sessionStatus?: string;
  lastEventAt?: string;
  now?: number;
}): Status {
  if (!opts.alive) return 'finished';
  if (opts.sessionStatus === 'busy') return 'running';
  // Blocked on a question or a permission prompt.
  if (opts.sessionStatus === 'waiting') return 'waiting';
  if (opts.sessionStatus === 'idle') {
    const last = opts.lastEventAt ? Date.parse(opts.lastEventAt) : NaN;
    const now = opts.now ?? Date.now();
    return Number.isFinite(last) && now - last > WAITING_WINDOW_MS ? 'idle' : 'waiting';
  }
  return 'unknown';
}

const STALLED_WINDOW_MS = 30 * 60_000;

/** A subagent has no process of its own: it lives and dies with its session. */
export function subagentStatus(opts: {
  parentAlive: boolean;
  finished?: boolean;
  lastEventAt?: string;
  now?: number;
}): Status {
  if (opts.finished || !opts.parentAlive) return 'finished';
  const last = opts.lastEventAt ? Date.parse(opts.lastEventAt) : NaN;
  return Number.isFinite(last) && (opts.now ?? Date.now()) - last > STALLED_WINDOW_MS ? 'idle' : 'running';
}
