// What goes between an agent and a local model, in the two common formats:
// OpenAI-compatible (/v1/chat/completions) and Ollama's own (/api/chat).

import type { ParsedEvent } from './claude-parse.ts';
import { oneLine } from './text.ts';

export interface ChatRequest {
  model: string;
  messages: Array<{ role?: string; content?: unknown }>;
}

export function parseChatRequest(body: string): ChatRequest | undefined {
  try {
    const d = JSON.parse(body);
    if (Array.isArray(d?.messages)) return { model: String(d.model ?? ''), messages: d.messages };
  } catch {
    // Not a chat request.
  }
  return undefined;
}

/** Content is plain text, or a list of parts of which some are text. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join(' ');
}

/**
 * The messages not recorded yet. A request repeats the whole conversation; `seen` is how
 * many of its messages are already known. Replies are recorded from the model's answer.
 */
export function newMessages(request: ChatRequest, seen: number): ParsedEvent[] {
  const { messages } = request;
  // First sight of a long conversation, or one whose history was shortened: only the latest turn.
  const from = seen > 0 && seen <= messages.length ? seen : messages.findLastIndex((m) => m.role === 'assistant') + 1;
  const events: ParsedEvent[] = [];
  for (const m of messages.slice(from)) {
    if (m.role === 'user' && textOf(m.content).trim()) events.push({ kind: 'user', summary: oneLine(textOf(m.content)) });
    else if (m.role === 'tool') events.push({ kind: 'tool_result', summary: 'Tool finished' });
  }
  return events;
}

export function describeCall(name: string, args: unknown): string {
  let a: any = args;
  if (typeof a === 'string') {
    try {
      a = JSON.parse(a);
    } catch {
      return oneLine(name);
    }
  }
  const target = a?.command ?? a?.cmd ?? a?.file_path ?? a?.path ?? a?.query ?? a?.url;
  if (target === undefined) return oneLine(name);
  return oneLine(`${name}: ${Array.isArray(target) ? target.join(' ') : target}`);
}

const MAX_TEXT = 4_000; // only a one-line summary is kept
const MAX_LINE = 4_000_000;

/** Collects an answer, whether it arrives whole, as server-sent events or as JSON lines. */
export class Reply {
  text = '';
  calls: Array<{ name: string; args: string | object }> = [];
  input = 0;
  output = 0;
  private partial = '';

  feed(chunk: string): void {
    const lines = (this.partial + chunk).split('\n');
    this.partial = lines.pop() ?? '';
    if (this.partial.length > MAX_LINE) this.partial = '';
    for (const line of lines) this.line(line);
  }

  end(): ParsedEvent[] {
    this.line(this.partial);
    this.partial = '';
    const events: ParsedEvent[] = [];
    if (this.text.trim()) events.push({ kind: 'assistant', summary: oneLine(this.text) });
    for (const c of this.calls) {
      if (c?.name) events.push({ kind: 'tool_call', summary: describeCall(c.name, c.args) });
    }
    return events;
  }

  private line(line: string): void {
    const json = line.replace(/^data:\s*/, '').trim();
    if (!json.startsWith('{')) return;
    let d: any;
    try {
      d = JSON.parse(json);
    } catch {
      return;
    }
    const choice = d.choices?.[0];
    const message = choice?.delta ?? choice?.message ?? d.message;
    if (typeof message?.content === 'string' && this.text.length < MAX_TEXT) this.text += message.content;
    for (const [i, call] of (message?.tool_calls ?? []).entries()) {
      const fn = call?.function ?? {};
      // Streamed OpenAI calls arrive in pieces with an index; Ollama sends each one whole.
      if (typeof call.index !== 'number') {
        this.calls.push({ name: fn.name, args: fn.arguments ?? {} });
        continue;
      }
      const slot = (this.calls[call.index ?? i] ??= { name: '', args: '' });
      slot.name ||= fn.name ?? '';
      if (typeof fn.arguments === 'string') slot.args = String(slot.args) + fn.arguments;
    }
    this.input = d.usage?.prompt_tokens ?? d.prompt_eval_count ?? this.input;
    this.output = d.usage?.completion_tokens ?? d.eval_count ?? this.output;
  }
}
