// Pure translation of Codex rollout files into the common shape.
// The format is internal to Codex: anything not understood is skipped, never thrown.

import type { Status, TokenTotals } from '../core/types.ts';
import type { ParsedEvent } from './claude-parse.ts';
import { baseName, oneLine, reply } from './text.ts';

export interface CodexMeta {
  id: string;
  cwd?: string;
  parentId?: string;
  /** e.g. "codex-tui" or "codex_vscode". */
  originator?: string;
  /** The Codex that started the session. */
  cliVersion?: string;
  /** Set for threads Codex spawned itself, e.g. "guardian". */
  subagent?: string;
  startedAt?: string;
}

export interface CodexLine {
  time?: string;
  meta?: CodexMeta;
  model?: string;
  /** Running totals for the whole session: replace, do not add. */
  tokens?: TokenTotals;
  contextTokens?: number;
  /** The first thing the user asked, used when the session has no name. */
  prompt?: string;
  /** true when a turn starts, false when it ends. */
  turnOpen?: boolean;
  /** The checklist Codex keeps with its update_plan tool. */
  plan?: string;
  events: ParsedEvent[];
}

const REQUEST_MARKER = '## My request for Codex:';

/** The VS Code extension wraps prompts in editor context; keep only what the user typed. */
export function userRequest(message: string): string {
  const at = message.lastIndexOf(REQUEST_MARKER);
  return (at === -1 ? message : message.slice(at + REQUEST_MARKER.length)).trim();
}

export function describeCodexCall(name: string, rawArgs: unknown): string {
  let args: any = {};
  if (typeof rawArgs === 'string') {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      // Not JSON: fall through to the tool name.
    }
  }
  const cmd = args?.cmd ?? args?.command;
  if (cmd) return oneLine(`Bash: ${Array.isArray(cmd) ? cmd.join(' ') : cmd}`);
  return oneLine(name);
}

/** update_plan arguments as a markdown checklist. */
export function planChecklist(rawArgs: unknown): string | undefined {
  try {
    const { plan, explanation } = JSON.parse(String(rawArgs));
    const steps = plan.map((s: any) => {
      const mark = s.status === 'completed' ? 'x' : s.status === 'in_progress' ? '~' : ' ';
      return `- [${mark}] ${s.step}`;
    });
    return [explanation, ...steps].filter(Boolean).join('\n');
  } catch {
    return undefined;
  }
}

export function describePatch(patch: string): string {
  const files = [...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)];
  const first = files[0];
  if (!first) return 'Edit files';
  const verb = { Add: 'Write', Update: 'Edit', Delete: 'Delete' }[first[1] as 'Add' | 'Update' | 'Delete'];
  const more = files.length > 1 ? ` (+${files.length - 1} more)` : '';
  return oneLine(`${verb} ${baseName(first[2]!.trim())}${more}`);
}

function toolOutput(output: unknown): ParsedEvent {
  const text = typeof output === 'string' ? output.slice(0, 500) : '';
  const code = text.match(/(?:Process exited with code|Exit code:)\s*(\d+)/)?.[1];
  if (code && code !== '0') return { kind: 'error', summary: `Command exited with code ${code}` };
  if (/^aborted by user/.test(text)) return { kind: 'error', summary: 'Tool aborted by you' };
  if (/^apply_patch verification failed/.test(text)) return { kind: 'error', summary: 'Edit failed' };
  return { kind: 'tool_result', summary: 'Tool finished' };
}

function metaOf(p: any): CodexMeta | undefined {
  if (typeof p.id !== 'string') return undefined;
  const sub = p.source?.subagent;
  return {
    id: p.id,
    cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
    parentId: typeof p.parent_thread_id === 'string' ? p.parent_thread_id : undefined,
    originator: typeof p.originator === 'string' ? p.originator : undefined,
    cliVersion: typeof p.cli_version === 'string' ? p.cli_version : undefined,
    subagent: sub ? String(typeof sub === 'string' ? sub : (sub.other ?? Object.keys(sub)[0])) : undefined,
    startedAt: typeof p.timestamp === 'string' ? p.timestamp : undefined,
  };
}

export function parseRolloutLine(line: string): CodexLine | undefined {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!d || typeof d !== 'object') return undefined;

  const out: CodexLine = { events: [] };
  if (typeof d.timestamp === 'string') out.time = d.timestamp;
  const p = d.payload ?? {};

  if (d.type === 'session_meta') out.meta = metaOf(p);
  else if (d.type === 'turn_context') {
    if (typeof p.model === 'string') out.model = p.model;
  } else if (d.type === 'event_msg') eventMessage(p, out);
  else if (d.type === 'response_item') responseItem(p, out);
  return out;
}

// What the user and the agent said is taken from event_msg: the matching response_item
// messages also carry injected instructions that would only be noise in the feed.
function userSaid(message: unknown, out: CodexLine): void {
  const text = typeof message === 'string' ? userRequest(message) : '';
  if (!text) return;
  out.prompt = oneLine(text);
  out.events.push({ kind: 'user', summary: out.prompt, human: true });
}

function agentSaid(message: unknown, out: CodexLine): void {
  if (typeof message === 'string' && message.trim()) out.events.push(reply(message));
}

const itemText = (item: any): string =>
  Array.isArray(item.content) ? item.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : '';

function eventMessage(p: any, out: CodexLine): void {
  switch (p.type) {
    case 'user_message':
      userSaid(p.message, out);
      break;
    case 'agent_message':
      agentSaid(p.message, out);
      break;
    // Newer versions of Codex record the same two as finished items instead.
    case 'item_completed':
      if (p.item?.type === 'UserMessage') userSaid(itemText(p.item), out);
      else if (p.item?.type === 'AgentMessage') agentSaid(itemText(p.item), out);
      break;
    case 'task_started':
      out.turnOpen = true;
      break;
    case 'task_complete':
      out.turnOpen = false;
      out.events.push({ kind: 'finished', summary: 'Turn finished' });
      break;
    case 'turn_aborted':
      out.turnOpen = false;
      out.events.push({ kind: 'error', summary: 'Turn aborted' });
      break;
    case 'token_count': {
      const total = p.info?.total_token_usage;
      if (!total) break;
      const cached = total.cached_input_tokens ?? 0;
      out.tokens = {
        input: Math.max(0, (total.input_tokens ?? 0) - cached),
        output: total.output_tokens ?? 0,
        cacheRead: cached,
        cacheWrite: 0,
      };
      out.contextTokens = p.info.last_token_usage?.input_tokens;
      break;
    }
  }
}

function responseItem(p: any, out: CodexLine): void {
  switch (p.type) {
    case 'reasoning':
      out.events.push({ kind: 'thinking', summary: 'Thinking' });
      break;
    case 'function_call':
      if (p.name === 'update_plan') {
        out.plan = planChecklist(p.arguments);
        out.events.push({ kind: 'tool_call', summary: 'Updated its plan' });
      } else if (typeof p.name === 'string') {
        out.events.push({ kind: 'tool_call', summary: describeCodexCall(p.name, p.arguments) });
      }
      break;
    case 'custom_tool_call':
      if (typeof p.name === 'string') {
        const summary = p.name === 'apply_patch' ? describePatch(String(p.input ?? '')) : oneLine(p.name);
        out.events.push({ kind: 'tool_call', summary });
      }
      break;
    case 'web_search_call':
      out.events.push({ kind: 'tool_call', summary: oneLine(`WebSearch ${p.action?.query ?? ''}`) });
      break;
    case 'function_call_output':
    case 'custom_tool_call_output':
      out.events.push(toolOutput(p.output));
      break;
  }
}

const WAITING_WINDOW_MS = 10 * 60_000;
const STALLED_WINDOW_MS = 30 * 60_000;

/**
 * Codex records no per-session process id, so "alive" only means some Codex process is
 * running. The turn markers and the time of the last write do the rest.
 */
export function codexStatus(opts: {
  alive: boolean;
  turnOpen?: boolean;
  lastEventAt?: string;
  now?: number;
}): Status {
  if (!opts.alive) return 'finished';
  const last = opts.lastEventAt ? Date.parse(opts.lastEventAt) : NaN;
  const quiet = Number.isFinite(last) ? (opts.now ?? Date.now()) - last : Infinity;
  if (opts.turnOpen) return quiet > STALLED_WINDOW_MS ? 'idle' : 'running';
  if (opts.turnOpen === false) return quiet > WAITING_WINDOW_MS ? 'idle' : 'waiting';
  return 'unknown';
}
