// Agents AgentWatch runs itself on a local model (docs/COMPANY_PLAN.md, "Ollama").
//
// Ollama is a model, not an agent, so the loop is here: ask the model, run the tool it wants, send
// back the result. It gets the company tools and a few file and command tools. Those follow the
// same rules as Claude: changing a file or running a command waits for your yes.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { reply as asReply, oneLine } from '../adapters/text.ts';
import { describeCall } from '../adapters/local-parse.ts';
import { repoRoot } from '../platform/repo.ts';
import { isWorkspaceTool, prepare, WORKSPACE_TOOLS, WorkspaceError, type Prepared, type Workspace } from '../platform/workspace.ts';
import type { Approvals, Decision } from './approvals.ts';
import { MARKER } from './bus.ts';
import type { CallResult } from './company-calls.ts';
import { COMPANY_INSTRUCTIONS, COMPANY_TOOLS } from './company-tools.ts';
import { describeRequest } from './hook-handler.ts';
import { evaluate, type Rule } from './rules.ts';
import type { Store } from './store.ts';
import { emptyTokens, type AgentEvent, type Status, type TokenTotals } from './types.ts';

const MAX_AGENTS = 8;
/** Times the model may be asked within one turn, so it cannot go round for ever. */
const MAX_STEPS = 16;
const MAX_QUEUED = 20;
const MAX_RESULT = 8000;
/** What a colleague gets when the model answers in words instead of with the reply tool. */
const MAX_ANSWER = 3900;
/** Ollama's own default is too small to hold the tools and a conversation. */
const CONTEXT = 8192;
/** Roughly how many characters make a token, on the careful side. */
const CHARS_PER_TOKEN = 3;

const TOOLS = [...COMPANY_TOOLS, ...WORKSPACE_TOOLS].map(({ name, description, inputSchema }) => ({
  type: 'function',
  function: { name, description, parameters: inputSchema },
}));

interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: Array<{ function: { name: string; arguments: unknown } }>;
  tool_name?: string;
}

interface Incoming {
  text: string;
  /** Typed by you, or asked by you on the page, rather than sent by a colleague. */
  yours: boolean;
}

interface Local {
  id: string;
  model: string;
  cwd: string;
  repo?: string;
  title?: string;
  startedAt: string;
  lastEventAt: string;
  lastAction?: string;
  tokens: TokenTotals;
  contextTokens?: number;
  messages: ChatMessage[];
  queue: Incoming[];
  busy: boolean;
  asking: boolean;
  stop?: AbortController;
}

export interface RunnerOptions {
  /** The model server. */
  url: string;
  store: Store;
  approvals: Approvals;
  rules: () => Rule[];
  /** One company tool, as that agent. */
  call: (name: string, args: Record<string, unknown>, agentId: string, gone: AbortSignal) => Promise<CallResult>;
  /** What the company has to tell this agent now: its role and the shared notes. */
  brief?: (agentId: string) => string;
  /** Send a colleague the agent's answer, when it did not use the reply tool. */
  answer?: (agentId: string, thread: string, text: string) => void;
  /** Where conversations are kept, so a restart does not lose them. */
  file?: string;
  forbidden?: string[];
  context?: number;
}

export class RunnerError extends Error {}

export class LocalAgents {
  private options: RunnerOptions;
  private agents = new Map<string, Local>();

  constructor(options: RunnerOptions) {
    this.options = options;
    if (options.file) this.load(options.file);
  }

  private async ask(pathname: string, body?: object): Promise<any> {
    const res = await fetch(this.options.url.replace(/\/$/, '') + pathname, {
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new RunnerError(`the model server answered ${res.status}`);
    return res.json();
  }

  /** Installed models that can use tools. Throws when Ollama does not answer. */
  async models(): Promise<string[]> {
    let installed: any;
    try {
      installed = await this.ask('/api/tags');
    } catch {
      throw new RunnerError('Ollama is not answering. Start it with: ollama serve');
    }
    const names: string[] = (installed.models ?? []).map((m: any) => String(m.name));
    const usable = await Promise.all(
      names.map(async (model) => {
        const shown = await this.ask('/api/show', { model }).catch(() => undefined);
        // Older servers do not say what a model can do: offer it and let it fail if it cannot.
        return !Array.isArray(shown?.capabilities) || shown.capabilities.includes('tools') ? model : '';
      }),
    );
    return usable.filter(Boolean);
  }

  /** Is this an agent run here and not stopped? */
  has(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  start(model: string, cwd: string): string {
    if (this.agents.size >= MAX_AGENTS) throw new RunnerError(`stop one first: ${MAX_AGENTS} local agents are running`);
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new RunnerError('there is no such folder');
    const now = new Date().toISOString();
    const local: Local = {
      id: `ollama:${randomUUID()}`,
      model,
      cwd: path.resolve(cwd),
      repo: repoRoot(cwd),
      startedAt: now,
      lastEventAt: now,
      tokens: emptyTokens(),
      messages: [],
      queue: [],
      busy: false,
      asking: false,
    };
    this.agents.set(local.id, local);
    this.render(local);
    this.save();
    return local.id;
  }

  /** Something you say. It is taken up when the turn in hand is over. */
  send(agentId: string, text: string): void {
    const local = this.agents.get(agentId);
    if (!local) throw new RunnerError('that agent has been stopped');
    if (local.queue.length >= MAX_QUEUED) throw new RunnerError('it has enough waiting already');
    local.queue.push({ text, yours: true });
    void this.work(local);
  }

  /** For the message bus: a way to hand this agent something now, only between turns. */
  typist(agentId: string): ((text: string) => Promise<void>) | undefined {
    const local = this.agents.get(agentId);
    if (!local || local.busy || local.queue.length) return undefined;
    return async (text) => {
      // A colleague's message is marked by the bus. What you asked on the page is not.
      local.queue.push({ text, yours: !text.startsWith(MARKER) });
      void this.work(local);
    };
  }

  /** Ends the turn in hand and drops what was waiting. */
  interrupt(agentId: string): void {
    const local = this.agents.get(agentId);
    if (!local) return;
    local.queue.length = 0;
    local.stop?.abort();
  }

  stop(agentId: string): void {
    const local = this.agents.get(agentId);
    if (!local) return;
    this.interrupt(agentId);
    this.agents.delete(agentId);
    this.render(local, 'finished');
    this.save();
  }

  stopAll(): void {
    this.save();
    for (const local of this.agents.values()) local.stop?.abort();
  }

  private async work(local: Local): Promise<void> {
    if (local.busy) return;
    local.busy = true;
    for (let next = local.queue.shift(); next && this.agents.has(local.id); next = local.queue.shift()) {
      local.stop = new AbortController();
      const { signal } = local.stop;
      try {
        await this.turn(local, next, signal);
      } catch (err) {
        this.note(local, { kind: 'error', summary: signal.aborted ? 'Interrupted' : oneLine((err as Error).message) });
      }
      local.asking = false;
      this.save();
    }
    local.busy = false;
    if (this.agents.has(local.id)) this.render(local);
  }

  private async turn(local: Local, incoming: Incoming, signal: AbortSignal): Promise<void> {
    local.messages.push({ role: 'user', content: incoming.text });
    local.title ??= oneLine(incoming.text, 80);
    this.note(local, { kind: 'user', summary: oneLine(incoming.text), ...(incoming.yours && { human: true }) });

    // A colleague's question must be answered, even by a model that forgets the reply tool.
    const asked =
      !incoming.yours && /\nAnswer with the agentwatch reply tool, thread "(t[0-9a-f]+)"\.$/.exec(incoming.text)?.[1];
    let replied = false;

    for (let step = 0; step < MAX_STEPS; step++) {
      const answer = await this.chat(local, signal);
      local.messages.push({ role: 'assistant', content: answer.content, ...(answer.calls.length && { tool_calls: answer.calls }) });
      if (answer.thinking.trim()) this.note(local, { kind: 'thinking', summary: oneLine(answer.thinking) });
      if (answer.content.trim()) this.note(local, asReply(answer.content));

      if (!answer.calls.length) {
        if (asked && !replied && answer.content.trim()) this.options.answer?.(local.id, asked, answer.content.trim().slice(0, MAX_ANSWER));
        return;
      }
      for (const call of answer.calls) {
        const name = String(call.function?.name ?? '');
        const args = argumentsOf(call.function?.arguments);
        this.note(local, { kind: 'tool_call', summary: describeCall(name, args) });
        const result = signal.aborted ? { text: 'Interrupted by your user.', isError: true } : await this.use(local, name, args, signal);
        if (name === 'reply' && !result.isError) replied = true;
        local.messages.push({ role: 'tool', tool_name: name, content: result.text.slice(0, MAX_RESULT) });
        this.note(local, result.isError ? { kind: 'error', summary: oneLine(result.text) } : { kind: 'tool_result', summary: 'Tool finished' });
      }
      signal.throwIfAborted();
    }
    this.note(local, { kind: 'error', summary: `Stopped after ${MAX_STEPS} steps: tell it to go on if it should` });
  }

  /** Forget the oldest turns, then old tool results, until the conversation fits the model. */
  private fit(local: Local, system: string): void {
    const budget = (this.options.context ?? CONTEXT) * CHARS_PER_TOKEN * 0.75 - system.length - JSON.stringify(TOOLS).length;
    const size = () => JSON.stringify(local.messages).length;
    while (size() > budget) {
      const next = local.messages.findIndex((m, i) => i > 0 && m.role === 'user');
      if (next === -1) break;
      local.messages.splice(0, next);
    }
    // Within one long turn, all but the last two results go.
    const results = local.messages.filter((m) => m.role === 'tool').slice(0, -2);
    for (const m of results) {
      if (size() <= budget) break;
      m.content = '(removed to save room: call the tool again if you need it)';
    }
  }

  private system(local: Local): string {
    return [
      `You are an agent running on a local model on your user's computer, in the project folder ${local.cwd}. Today is ${new Date().toISOString().slice(0, 10)}.`,
      'Use your tools to find things out; never guess what a file holds. Your file tools work only inside your project folder, and your user is asked before a file is changed or a command is run. If they say no, do not try another way round. Answer briefly.',
      COMPANY_INSTRUCTIONS,
      this.options.brief?.(local.id),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  private async chat(local: Local, signal: AbortSignal) {
    const system = this.system(local);
    this.fit(local, system);
    let res: Response;
    try {
      res = await fetch(`${this.options.url.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: local.model,
          messages: [{ role: 'system', content: system }, ...local.messages],
          tools: TOOLS,
          stream: true,
          options: { num_ctx: this.options.context ?? CONTEXT },
        }),
        signal,
      });
    } catch (err) {
      signal.throwIfAborted();
      throw new RunnerError(`Could not reach Ollama: ${(err as Error).message}`);
    }
    if (!res.ok || !res.body) {
      const why = await res.text().catch(() => '');
      throw new RunnerError(`Ollama answered ${res.status}: ${why.slice(0, 200)}`);
    }

    const answer = { content: '', thinking: '', calls: [] as NonNullable<ChatMessage['tool_calls']> };
    let rest = '';
    const take = (line: string) => {
      if (!line.trim()) return;
      const part = JSON.parse(line);
      if (part.error) throw new RunnerError(String(part.error));
      answer.content += part.message?.content ?? '';
      answer.thinking += part.message?.thinking ?? '';
      answer.calls.push(...(part.message?.tool_calls ?? []));
      if (part.done) {
        local.tokens.input += part.prompt_eval_count ?? 0;
        local.tokens.output += part.eval_count ?? 0;
        local.contextTokens = (part.prompt_eval_count ?? 0) + (part.eval_count ?? 0) || local.contextTokens;
      }
    };
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      const lines = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n');
      rest = lines.pop()!;
      lines.forEach(take);
    }
    take(rest);
    return answer;
  }

  private async use(local: Local, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallResult> {
    try {
      if (COMPANY_TOOLS.some((t) => t.name === name)) return await this.options.call(name, args, local.id, signal);
      if (!isWorkspaceTool(name)) return { isError: true, text: `There is no tool called ${name}.` };
      const rules = this.options.rules();
      const space: Workspace = {
        root: local.cwd,
        forbidden: this.options.forbidden,
        searchable: (file) => !['ask', 'deny'].includes(evaluate(rules, 'Read', { file_path: file }) ?? ''),
      };
      const call = await prepare(name, args, space);
      const ruled = evaluate(rules, call.tool, call.input);
      if (ruled === 'deny') return { isError: true, text: 'Your user does not allow that.' };
      // With no rule, reading is free, except for hidden files; everything else is asked.
      const free = ruled === 'allow' || (ruled === undefined && call.tool === 'Read' && !call.hidden);
      if (!free && (await this.approve(local, call, signal)) !== 'allow') {
        return { isError: true, text: signal.aborted ? 'Interrupted by your user.' : 'Your user said no.' };
      }
      return { text: await call.run(signal) };
    } catch (err) {
      if (err instanceof WorkspaceError) return { isError: true, text: `Not done: ${err.message}.` };
      const code = (err as NodeJS.ErrnoException).code;
      return { isError: true, text: code ? `Not done: ${code}.` : `Not done: ${(err as Error).message}` };
    }
  }

  private approve(local: Local, call: Prepared, signal: AbortSignal): Promise<Decision | undefined> {
    return new Promise((resolve) => {
      const shown = describeRequest(call.tool, call.input);
      const request = { agentId: local.id, canDeny: true, waits: true, ...shown, ...(call.detail && shown.canApprove && { detail: call.detail }) };
      const withdraw = () => this.options.approvals.withdraw(id);
      const id = this.options.approvals.add(request, (decision) => {
        signal.removeEventListener('abort', withdraw);
        local.asking = false;
        this.render(local);
        resolve(decision);
      });
      signal.addEventListener('abort', withdraw);
      local.asking = true;
      this.render(local);
    });
  }

  private note(local: Local, event: Omit<AgentEvent, 'agentId' | 'time'>): void {
    // A stopped agent writes nothing more.
    if (!this.agents.has(local.id)) return;
    local.lastEventAt = new Date().toISOString();
    local.lastAction = event.summary;
    this.render(local);
    this.options.store.addEvent({ agentId: local.id, time: local.lastEventAt, ...event });
  }

  private render(local: Local, status?: Status): void {
    this.options.store.upsert({
      id: local.id,
      source: 'local',
      hosted: true,
      status: status ?? (local.busy ? 'running' : 'waiting'),
      cwd: local.cwd,
      repo: local.repo,
      project: path.basename(local.repo ?? local.cwd),
      model: local.model,
      title: local.title,
      startedAt: local.startedAt,
      lastEventAt: local.lastEventAt,
      lastAction: local.lastAction,
      tokens: { ...local.tokens },
      contextTokens: local.contextTokens,
      blocked: local.asking ? 'approval' : undefined,
    });
  }

  private load(file: string): void {
    let saved: any;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return; // none yet, or damaged
    }
    for (const s of Array.isArray(saved) ? saved.slice(0, MAX_AGENTS) : []) {
      if (typeof s?.id !== 'string' || typeof s.model !== 'string' || typeof s.cwd !== 'string' || !Array.isArray(s.messages)) continue;
      const local: Local = { ...s, queue: [], busy: false, asking: false, tokens: { ...emptyTokens(), ...s.tokens } };
      this.agents.set(local.id, local);
      this.render(local);
      for (const m of local.messages) {
        const event =
          m.role === 'user' ? { kind: 'user' as const, summary: oneLine(m.content) } :
          m.role === 'assistant' && m.content.trim() ? asReply(m.content) : undefined;
        if (event) this.options.store.addEvent({ agentId: local.id, time: local.lastEventAt, ...event }, { silent: true });
      }
    }
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    const data = [...this.agents.values()].map(({ queue, busy, asking, stop, ...kept }) => kept);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
}

/** Ollama gives arguments as an object; some models send them as text. */
function argumentsOf(given: unknown): Record<string, unknown> {
  let value = given;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
