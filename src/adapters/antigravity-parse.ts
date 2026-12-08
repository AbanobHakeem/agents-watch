// Antigravity's formats are internal and undocumented, so everything here is read
// defensively: an unrecognised line or value is skipped, never an error.

import { fileURLToPath } from 'node:url';
import { MCP_NAME } from '../platform/company-mcp.ts';
import type { ParsedEvent } from './claude-parse.ts';
import { baseName, oneLine, reply } from './text.ts';

export interface ParsedStep {
  time?: string;
  events: ParsedEvent[];
  /** What the user asked, without the metadata the IDE wraps around it. */
  prompt?: string;
  turnOpen?: boolean;
  /** It put a question to the user and is waiting for the answer. */
  asking?: boolean;
  /** The model answered: any call to a tool before this has been dealt with. */
  planned?: boolean;
  /** Its calls to AgentWatch's company tools, which is how a call is traced back to it. */
  calls?: Array<{ tool: string; args: string }>;
}

/** One writing of the same arguments, whatever order their keys are in. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

function companyCalls(calls: any[]): NonNullable<ParsedStep['calls']> {
  return calls
    .filter((c) => c.name === 'call_mcp_tool' && arg(c.args, 'ServerName') === MCP_NAME)
    .map((c) => {
      let given: unknown = c.args?.Arguments;
      if (typeof given === 'string') {
        try {
          given = JSON.parse(given);
        } catch {
          // Kept as text: it then only matches by the tool's name.
        }
      }
      return { tool: arg(c.args, 'ToolName'), args: canonical(given ?? {}) };
    });
}

/** Tool arguments are mostly JSON strings holding JSON: `"\"/a/b\""`. */
function arg(args: unknown, name: string): string {
  const value = (args as Record<string, unknown> | undefined)?.[name];
  if (typeof value !== 'string') return '';
  if (!value.startsWith('"')) return value;
  try {
    const decoded: unknown = JSON.parse(value);
    return typeof decoded === 'string' ? decoded : value;
  } catch {
    return value;
  }
}

const FILE_TOOLS: Record<string, [label: string, key: string]> = {
  view_file: ['Read', 'AbsolutePath'],
  replace_file_content: ['Edit', 'TargetFile'],
  multi_replace_file_content: ['Edit', 'TargetFile'],
  write_to_file: ['Write', 'TargetFile'],
  list_dir: ['List', 'DirectoryPath'],
};

function describeCall(name: string, args: unknown): string {
  const file = FILE_TOOLS[name];
  if (file) return `${file[0]} ${baseName(arg(args, file[1]))}`;
  if (name === 'run_command') return `Run: ${arg(args, 'CommandLine')}`;
  if (name === 'grep_search') return `Search: ${arg(args, 'Query')}`;
  if (name === 'search_web') return `Web search: ${arg(args, 'query')}`;
  if (name === 'read_url_content') return `Fetch ${arg(args, 'Url')}`;
  if (name === 'browser_subagent') return `Browser: ${arg(args, 'TaskName')}`;
  if (name === 'call_mcp_tool') return `${arg(args, 'ServerName')}: ${arg(args, 'ToolName')}`;
  const summary = arg(args, 'toolSummary') || arg(args, 'toolAction');
  return summary ? `${name}: ${summary}` : name;
}

function userRequest(content: string): string {
  return (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
}

/** One line of brain/<id>/.system_generated/logs/transcript.jsonl. */
export function parseStep(line: string): ParsedStep | undefined {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!d || typeof d.type !== 'string') return undefined;
  const out: ParsedStep = { events: [] };
  if (typeof d.created_at === 'string' && Number.isFinite(Date.parse(d.created_at))) out.time = d.created_at;
  const content = typeof d.content === 'string' ? d.content : '';

  if (d.type === 'USER_INPUT') {
    const request = userRequest(content);
    out.turnOpen = true;
    if (request) {
      out.prompt = oneLine(request, 100);
      // Only what you typed comes wrapped this way.
      out.events.push({ kind: 'user', summary: oneLine(request), ...(content.includes('<USER_REQUEST>') && { human: true }) });
    }
  } else if (d.type === 'PLANNER_RESPONSE') {
    const calls: any[] = Array.isArray(d.tool_calls) ? d.tool_calls.filter((c: any) => typeof c?.name === 'string') : [];
    if (typeof d.thinking === 'string' && d.thinking.trim()) out.events.push({ kind: 'thinking', summary: oneLine(d.thinking) });
    if (content.trim()) out.events.push(reply(content));
    for (const call of calls) out.events.push({ kind: 'tool_call', summary: oneLine(describeCall(call.name, call.args)) });
    out.planned = true;
    const mine = companyCalls(calls);
    if (mine.length) out.calls = mine;
    // A reply with nothing left to do ends the turn, and so does a question for the user.
    out.asking = calls.some((c) => c.name === 'ask_question');
    out.turnOpen = calls.length > 0 && !out.asking;
    if (calls.length === 0 && d.status === 'DONE') out.events.push({ kind: 'finished', summary: 'Turn finished' });
    else if (calls.length === 0) out.turnOpen = true; // still being written
  } else if (d.type === 'ERROR_MESSAGE') {
    const text = typeof d.error === 'string' ? d.error : content;
    out.events.push({ kind: 'error', summary: oneLine(text || 'Error') });
  } else if (d.source === 'MODEL') {
    // The result of a tool. Only failures are worth a line of their own.
    out.turnOpen = true;
    if (typeof d.exit_code === 'number' && d.exit_code !== 0) {
      out.events.push({ kind: 'tool_result', summary: `Command failed (exit ${d.exit_code})` });
    }
  }
  return out;
}

export function localPath(uri: unknown): string | undefined {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined; // a remote host, or not a path on this system
  }
}

/**
 * The project folder, from the protobuf blob in conversations/<id>.db. There is no published
 * schema, so this takes the first `file://` string, whose length is written just before it.
 */
export function workspaceFromBlob(blob: Uint8Array): string | undefined {
  const bytes = Buffer.from(blob);
  const at = bytes.indexOf('file://');
  if (at < 1) return undefined;
  const last = bytes[at - 1]!;
  const before = bytes[at - 2] ?? 0;
  // Lengths over 127 take two bytes, the first with its high bit set.
  const length = before >= 0x80 ? (before & 0x7f) | (last << 7) : last;
  if (at + length > bytes.length) return undefined;
  return localPath(bytes.toString('utf8', at, at + length));
}

export interface Summary {
  id: string;
  title?: string;
  cwd?: string;
  parentId?: string;
  role?: string;
  lastEventAt: string;
  turnOpen?: boolean;
  killed: boolean;
}

/** One row of the standalone app's conversation_summaries table. */
export function parseSummary(row: Record<string, unknown>): Summary | undefined {
  const text = (key: string) => (typeof row[key] === 'string' && row[key] ? (row[key] as string) : undefined);
  const id = text('conversation_id');
  // "2026-09-02 14:08:29.216948665+00:00": more precise than Date.parse accepts.
  const time = Date.parse((text('last_modified_time') ?? '').replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'));
  if (!id || !Number.isFinite(time)) return undefined;

  let uris: unknown;
  try {
    uris = JSON.parse(text('workspace_uris') ?? '[]');
  } catch {
    uris = [];
  }
  const parentId = text('parent_conversation_id');
  const status = text('status') ?? '';
  const title = text('title') ?? text('preview');
  return {
    id,
    title: title ? oneLine(title, 100) : undefined,
    cwd: Array.isArray(uris) ? localPath(uris[0]) : undefined,
    parentId,
    role: parentId ? text('agent_name') : undefined,
    lastEventAt: new Date(time).toISOString(),
    turnOpen: row.not_fully_idle || status.endsWith('_RUNNING') ? true : status.endsWith('_IDLE') ? false : undefined,
    killed: !!row.killed,
  };
}
