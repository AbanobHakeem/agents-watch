// Messages between agents (docs/COMPANY_PLAN.md, "The tools every agent gets" and "Guardrails").
//
// A message is addressed to a chart node, so one sent to a role reaches whoever holds the role when
// it is delivered. It is delivered by typing it into a terminal AgentWatch owns, once the agent's
// turn has ended, or else it waits until the agent reads its inbox.
//
// An agent that has been given a colleague's message is in a "colleague turn" until you say
// something to it again. In such a turn it may only message along the chain, and may not change
// the chart without your yes.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Approvals } from './approvals.ts';
import { ChartError, type Company, type Node } from './company.ts';
import type { Store } from './store.ts';
import type { AgentEvent } from './types.ts';

/** How a delivered message begins, which is how its arrival is told from your own words. */
export const MARKER = '[AgentWatch message';

export const HOP_LIMIT = 12;
export const COST_CEILING_USD = 2;
const MAX_TEXT = 4000;
const MAX_THREADS = 200;
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_LIMIT = 10;
/** After typing a message, wait this long before typing another: the agent takes a moment to start. */
const SETTLE_MS = 20_000;
const TICK_MS = 2_000;

export type MessageKind = 'ask' | 'tell' | 'reply';

export interface Message {
  id: string;
  kind: MessageKind;
  from: Node;
  fromAgent: string;
  to: Node;
  text: string;
  at: string;
  /** Waiting for you to let the conversation go on. */
  held?: boolean;
  delivered?: { agent: string; at: string; how: 'terminal' | 'inbox' | 'answer'; cost?: number };
}

export interface Thread {
  id: string;
  messages: Message[];
  /** How many messages it may have before you are asked. */
  limit: number;
  /** Estimated spend on it, and the ceiling before you are asked. */
  spent: number;
  ceiling: number;
}

export interface BusSnapshot {
  paused: boolean;
  threads: Thread[];
}

export interface BusOptions {
  file?: string;
  approvals?: Approvals;
  /** A way to type into this agent right now, if there is one. */
  typist?: (agentId: string) => ((text: string) => Promise<void>) | undefined;
  /** What shared memory has to say about a message, for its reader. */
  context?: (message: Message, reader: string) => string;
  /** How a node is called, for messages and cards. */
  label: (node: Node) => string;
  now?: () => number;
}

export class Bus extends EventEmitter<{ change: [] }> {
  private store: Store;
  private company: Company;
  private options: BusOptions;
  private threads = new Map<string, Thread>();
  /** Agents acting on a colleague's message, with since when. */
  private colleagueTurns = new Map<string, number>();
  private sent = new Map<string, number[]>();
  private settling = new Map<string, number>();
  /** Threads whose asker is waiting in the tool call for the answer. */
  private answering = new Map<string, { agent: string; done: (m: Message) => void }>();
  private timer?: NodeJS.Timeout;
  paused = false;

  constructor(store: Store, company: Company, options: BusOptions) {
    super();
    this.store = store;
    this.company = company;
    this.options = options;
    if (options.file) this.load(options.file);
    store.on('event', (e) => this.onEvent(e));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  start(): void {
    this.timer = setInterval(() => void this.deliver(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  snapshot(): BusSnapshot {
    return { paused: this.paused, threads: [...this.threads.values()] };
  }

  thread(id: string): Thread | undefined {
    return this.threads.get(id);
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.changed();
    if (!paused) void this.deliver();
  }

  /** Is this agent acting on what a colleague said, rather than on what you said? */
  inColleagueTurn(agentId: string): boolean {
    return this.colleagueTurns.has(agentId);
  }

  private onEvent(e: AgentEvent): void {
    const since = this.colleagueTurns.get(e.agentId);
    if (since === undefined || e.kind !== 'user' || !e.human || e.summary.includes(MARKER)) return;
    // A line written before the message arrived, read late, says nothing about the turn now.
    if (Date.parse(e.time) <= since) return;
    this.colleagueTurns.delete(e.agentId);
    this.save();
  }

  /** The node an address means now: an agent that has since taken a role is that role. */
  private current(node: Node): Node {
    return node.startsWith('agent:') ? this.company.nodeOf(node.slice('agent:'.length)) : node;
  }

  /** The agent a node would reach now, if one is at work there. */
  recipientOf(node: Node): string | undefined {
    const id = this.company.agentAt(this.current(node));
    const agent = id ? this.store.get(id) : undefined;
    return agent && agent.status !== 'finished' ? id : undefined;
  }

  /** Along the chain: your manager, your reports, and whoever shares your manager. */
  private alongTheChain(from: Node, to: Node): boolean {
    const mine = this.company.managerOf(from);
    return mine === to || this.company.managerOf(to) === from || (mine !== undefined && this.company.managerOf(to) === mine);
  }

  /** The other end of a thread, for an agent that is part of it. */
  private otherParty(thread: Thread, agentId: string): Node | undefined {
    const me = this.company.nodeOf(agentId);
    for (const m of [...thread.messages].reverse()) {
      if (m.delivered?.agent === agentId || this.current(m.to) === me) return this.current(m.from);
      if (m.fromAgent === agentId || this.current(m.from) === me) return this.current(m.to);
    }
    return undefined;
  }

  send(fromAgent: string, kind: 'ask' | 'tell', to: Node, text: string): { thread: Thread; message: Message } {
    const from = this.company.nodeOf(fromAgent);
    const target = this.current(to);
    if (target === from) throw new ChartError('that is you');
    if (this.inColleagueTurn(fromAgent) && !this.alongTheChain(from, target)) {
      throw new ChartError(
        'You are answering a colleague, so you may only message your manager, your reports and your peers, or reply in the thread. If your user wants this, they can tell you.',
      );
    }
    const thread: Thread = { id: this.newId('t', this.threads), messages: [], limit: HOP_LIMIT, spent: 0, ceiling: COST_CEILING_USD };
    const message = this.add(thread, fromAgent, kind, target, text);
    this.threads.set(thread.id, thread);
    this.trim();
    this.finish(thread, message);
    return { thread, message };
  }

  reply(fromAgent: string, threadId: string, text: string): { thread: Thread; message: Message } {
    const thread = this.threads.get(threadId.trim().replace(/^"|"$/g, ''));
    const to = thread && this.otherParty(thread, fromAgent);
    if (!thread || !to) throw new ChartError('no thread of yours has that id');
    const message = this.add(thread, fromAgent, 'reply', to, text);
    this.finish(thread, message);
    return { thread, message };
  }

  private add(thread: Thread, fromAgent: string, kind: MessageKind, to: Node, text: string): Message {
    const clean = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
    if (!clean) throw new ChartError('the message is empty');
    if (clean.length > MAX_TEXT) throw new ChartError(`keep messages under ${MAX_TEXT} characters`);
    const recent = (this.sent.get(fromAgent) ?? []).filter((t) => this.now() - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_LIMIT) {
      throw new ChartError(`you have sent ${RATE_LIMIT} messages in ten minutes. Wait, or tell your user.`);
    }
    this.sent.set(fromAgent, [...recent, this.now()]);

    // What answering the last message here has cost the sender so far.
    const cost = this.store.get(fromAgent)?.cost?.usd;
    const got = [...thread.messages].reverse().find((m) => m.delivered?.agent === fromAgent);
    if (cost !== undefined && got?.delivered?.cost !== undefined) thread.spent += Math.max(0, cost - got.delivered.cost);

    return {
      id: randomBytes(4).toString('hex'),
      kind,
      from: this.company.nodeOf(fromAgent),
      fromAgent,
      to,
      text: clean,
      at: new Date(this.now()).toISOString(),
    };
  }

  /** Record a message, hold it if the conversation has run long, and pass it on. */
  private finish(thread: Thread, message: Message): void {
    const tooMany = thread.messages.length >= thread.limit;
    const tooDear = thread.spent >= thread.ceiling;
    thread.messages.push(message);
    if (tooMany || tooDear) {
      message.held = true;
      this.askToContinue(thread, message, tooMany);
    }
    this.changed();
    if (message.held) return;
    const waiting = this.answering.get(thread.id);
    if (waiting && message.kind === 'reply' && !this.paused && this.recipientOf(message.to) === waiting.agent) {
      this.answering.delete(thread.id);
      this.markDelivered(message, waiting.agent, 'answer');
      waiting.done(message);
      return;
    }
    void this.deliver();
  }

  private askToContinue(thread: Thread, message: Message, tooMany: boolean): void {
    const why = tooMany ? `${thread.messages.length - 1} messages` : `about $${thread.spent.toFixed(2)}`;
    this.options.approvals?.add(
      {
        agentId: message.fromAgent,
        company: true,
        summary: `go on with a conversation that has reached ${why}`,
        detail: thread.messages
          .slice(-4)
          .map((m) => `${this.options.label(m.from)} → ${this.options.label(m.to)}: ${m.text}`)
          .join('\n\n'),
        canApprove: true,
        canDeny: true,
      },
      (decision) => {
        if (decision === 'allow') {
          thread.limit = thread.messages.length + HOP_LIMIT;
          thread.ceiling = thread.spent + COST_CEILING_USD;
          delete message.held;
          this.changed();
          void this.deliver();
        } else if (decision === 'deny') {
          thread.messages = thread.messages.filter((m) => m !== message);
          this.changed();
        }
      },
    );
  }

  /** Waits for the answer to a question, so a quick one comes back from the same tool call. */
  waitForReply(threadId: string, agentId: string, ms: number, gone?: AbortSignal): Promise<Message | undefined> {
    return new Promise((resolve) => {
      const finish = (m?: Message) => {
        clearTimeout(timer);
        gone?.removeEventListener('abort', stop);
        if (this.answering.get(threadId)?.done === finish) this.answering.delete(threadId);
        resolve(m);
      };
      const stop = () => finish();
      const timer = setTimeout(stop, ms);
      gone?.addEventListener('abort', stop);
      this.answering.set(threadId, { agent: agentId, done: finish });
    });
  }

  /** Messages this agent has not been given yet, oldest first. */
  pendingFor(agentId: string): Array<{ thread: Thread; message: Message }> {
    const found: Array<{ thread: Thread; message: Message }> = [];
    for (const thread of this.threads.values()) {
      for (const message of thread.messages) {
        if (!message.delivered && !message.held && this.recipientOf(message.to) === agentId) found.push({ thread, message });
      }
    }
    return found.sort((a, b) => a.message.at.localeCompare(b.message.at));
  }

  /** The agent reads its inbox. Nothing is handed out while the company is paused. */
  readInbox(agentId: string): Array<{ thread: Thread; message: Message }> {
    if (this.paused) return [];
    const pending = this.pendingFor(agentId);
    for (const { message } of pending) this.markDelivered(message, agentId, 'inbox');
    if (pending.length) this.changed();
    return pending;
  }

  private markDelivered(message: Message, agent: string, how: NonNullable<Message['delivered']>['how']): void {
    const cost = this.store.get(agent)?.cost?.usd;
    message.delivered = { agent, at: new Date(this.now()).toISOString(), how, ...(cost !== undefined && { cost }) };
    this.colleagueTurns.set(agent, this.now());
    this.save();
  }

  /** What an agent is shown: who it is from, that it is not you, and enough of the thread to follow. */
  brief(thread: Thread, message: Message, reader?: string): string {
    const short = (t: string) => (t.length > 300 ? `${t.slice(0, 299)}…` : t);
    const earlier = thread.messages.slice(0, thread.messages.indexOf(message)).slice(-4);
    const kind = { ask: 'They ask', tell: 'They tell you', reply: 'They answer' }[message.kind];
    return [
      `${MARKER}, thread ${thread.id}] This is from a colleague, not from your user: ${this.options.label(message.from)}.`,
      earlier.length ? `Earlier in this thread:\n${earlier.map((m) => `- ${this.options.label(m.from)}: ${short(m.text)}`).join('\n')}` : '',
      `${kind}: ${message.text}`,
      reader ? (this.options.context?.(message, reader) ?? '') : '',
      message.kind === 'ask'
        ? `Answer with the agentwatch reply tool, thread "${thread.id}".`
        : `Use the agentwatch reply tool, thread "${thread.id}", only if something needs saying back.`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** Type waiting messages into the agents that can take one now. */
  async deliver(): Promise<void> {
    if (this.paused || !this.options.typist) return;
    const due: Array<[(text: string) => Promise<void>, string]> = [];
    const taken = new Set<string>();
    for (const thread of this.threads.values()) {
      for (const message of thread.messages) {
        if (message.delivered || message.held) continue;
        const agent = this.recipientOf(message.to);
        if (!agent || taken.has(agent) || (this.settling.get(agent) ?? 0) > this.now()) continue;
        const type = this.options.typist(agent);
        if (!type) continue;
        taken.add(agent);
        this.settling.set(agent, this.now() + SETTLE_MS);
        // Marked first, so it cannot be typed twice.
        this.markDelivered(message, agent, 'terminal');
        due.push([type, this.brief(thread, message, agent)]);
      }
    }
    if (!due.length) return;
    this.changed();
    await Promise.all(due.map(([type, text]) => type(text)));
  }

  private newId(prefix: string, taken: Map<string, unknown>): string {
    let id: string;
    do id = `${prefix}${randomBytes(3).toString('hex')}`;
    while (taken.has(id));
    return id;
  }

  private trim(): void {
    for (const id of this.threads.keys()) {
      if (this.threads.size <= MAX_THREADS) break;
      this.threads.delete(id);
    }
  }

  private changed(): void {
    this.save();
    this.emit('change');
  }

  private load(file: string): void {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.paused = saved.paused === true;
      for (const t of Array.isArray(saved.threads) ? saved.threads : []) {
        if (typeof t?.id !== 'string' || !Array.isArray(t.messages)) continue;
        // The card asking about a held message did not survive the restart, so the message is dropped.
        const messages = t.messages.filter((m: Message) => m && typeof m.text === 'string' && typeof m.to === 'string' && !m.held);
        this.threads.set(t.id, { ...t, messages, limit: t.limit || HOP_LIMIT, spent: t.spent || 0, ceiling: t.ceiling || COST_CEILING_USD });
      }
      for (const [id, since] of Object.entries(saved.colleagueTurns ?? {})) {
        if (typeof since === 'number') this.colleagueTurns.set(id, since);
      }
    } catch {
      // No file yet, or a damaged one: start afresh.
    }
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    const data = { ...this.snapshot(), colleagueTurns: Object.fromEntries(this.colleagueTurns) };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
}
