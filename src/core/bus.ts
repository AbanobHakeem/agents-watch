// Messages between agents (docs/COMPANY_PLAN.md, "The tools every agent gets" and "Guardrails").
//
// A message is addressed to a chart node, so one sent to a role reaches whoever holds the role when
// it is delivered. It is delivered by typing it into a terminal AgentWatch owns, once the agent's
// turn has ended. A Codex session open elsewhere is given it with `codex queue`. A Claude session
// that is listening (a hook) is told there is mail and reads it from its inbox. Both also between
// turns. Otherwise it waits until the agent looks.
//
// The same ways in carry an errand: something you ask one agent to do from the page, such as asking
// a colleague a question. That is your word, not a colleague's.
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
import { shortId } from './company-calls.ts';
import { ERRAND_PREFACE, errandText, MAIL_NOTICE } from './notices.ts';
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
/** After a message could not be queued, how long before trying that agent again. */
const RETRY_MS = 5 * 60_000;
/** The shortest time between two reopenings of the same session. */
const RESUME_EVERY_MS = 10 * 60_000;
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
  delivered?: { agent: string; at: string; how: 'terminal' | 'queue' | 'inbox' | 'answer'; cost?: number };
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
  /** What you asked from the page that its agent has not been given yet. */
  errands: Array<{ agent: string; to: Node }>;
  /** Agents with a hook waiting, which will be woken when their turn is over. */
  listening: string[];
  /** Antigravity conversations are told as a turn of theirs ends. */
  antigravity: boolean;
}

export interface BusOptions {
  file?: string;
  approvals?: Approvals;
  /** A way to type into this agent right now, if there is one. */
  typist?: (agentId: string) => ((text: string) => Promise<void>) | undefined;
  /** A way to queue a message for a session open somewhere else, if its tool has one. */
  queue?: (agentId: string) => ((text: string) => Promise<void>) | undefined;
  /** Is Antigravity's hook installed? It cannot be woken, only told as a turn ends. */
  antigravityHook?: () => boolean;
  /** Is this an agent AgentWatch runs itself? Its typist then hands it messages. */
  hosts?: (agentId: string) => boolean;
  /** Reopen a finished session, for a role you allowed to be woken by a message. False if it cannot. */
  resume?: (agentId: string) => boolean | void;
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
  /** When each session was last reopened for mail, so it is not reopened over and over. */
  private resumed = new Map<string, number>();
  /** Sessions waiting in a hook to be woken, by agent id. */
  private waitingHooks = new Map<string, (notice?: string) => void>();
  private errands = new Map<string, { to: Node; text: string }>();
  /** Messages whose recipient has been told once, so one it does not read cannot wake it again. */
  private told = new Set<string>();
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
    const errands = [...this.errands].map(([agent, { to }]) => ({ agent, to }));
    const antigravity = !!this.options.antigravityHook?.();
    return { paused: this.paused, threads: [...this.threads.values()], errands, listening: [...this.waitingHooks.keys()], antigravity };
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
    return id && this.company.atWork(id) ? id : undefined;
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

  /**
   * Waits until there is something for this agent and its turn is over, and resolves with what to
   * tell it. Resolves with nothing when it should stop waiting: its session ended, or a later call
   * for the same agent took its place.
   */
  listen(agentId: string, gone?: AbortSignal): Promise<string | undefined> {
    this.waitingHooks.get(agentId)?.();
    if (gone?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const answer = (notice?: string) => {
        gone?.removeEventListener('abort', stop);
        if (this.waitingHooks.get(agentId) === answer) this.waitingHooks.delete(agentId);
        resolve(notice);
      };
      const stop = () => answer();
      gone?.addEventListener('abort', stop);
      const known = this.waitingHooks.has(agentId);
      this.waitingHooks.set(agentId, answer);
      if (!known) this.emit('change');
      void this.deliver();
    });
  }

  /** Can something you ask on the page be given to this agent, now or when its turn ends? */
  reachable(agentId: string): boolean {
    if (!this.company.atWork(agentId)) return false;
    const atTurnEnd = agentId.startsWith('antigravity:') && !!this.options.antigravityHook?.();
    return this.feeds(agentId) || this.waitingHooks.has(agentId) || atTurnEnd || !!this.options.queue?.(agentId);
  }

  /** Have this agent ask a colleague something, in its own words. A newer request replaces one not yet given. */
  askThrough(agentId: string, to: Node, question: string): void {
    const target = this.current(to);
    if (!this.company.exists(target)) throw new ChartError('no such colleague');
    if (target === this.company.nodeOf(agentId)) throw new ChartError('that is the agent itself');
    if (this.paused) throw new ChartError('messages between agents are paused: resume them first');
    if (!this.reachable(agentId)) {
      throw new ChartError(
        agentId.startsWith('antigravity:')
          ? 'AgentWatch cannot reach Antigravity yet: run aw company install once.'
          : 'AgentWatch cannot reach this agent from here. Press Continue here, or tell it yourself.',
      );
    }
    const who = target.startsWith('role:') ? target.slice('role:'.length) : shortId(target.slice('agent:'.length));
    this.errands.set(agentId, { to: target, text: errandText(who, question) });
    this.changed();
    void this.deliver();
  }

  dropErrand(agentId: string): void {
    if (this.errands.delete(agentId)) this.changed();
  }

  /** The errand is on its way. It is your word, so the agent is no longer answering a colleague. */
  private handOver(agentId: string): void {
    this.errands.delete(agentId);
    this.colleagueTurns.delete(agentId);
    this.changed();
  }

  /** Will this agent hear of this message without anyone's help, or has it just been told? */
  willHear(message: Message, agentId: string): boolean {
    if (this.waitingHooks.has(agentId) || this.told.has(`${message.id} ${agentId}`) || this.options.hosts?.(agentId)) return true;
    return !this.ownsTerminal(agentId) && !!this.options.queue?.(agentId);
  }

  /** Is an empty role's last holder being brought back for the mail waiting there? */
  isResuming(to: Node): boolean {
    const node = this.current(to);
    const holder = node.startsWith('role:') ? this.company.role(node.slice('role:'.length))?.holder : undefined;
    return !!holder && !this.paused && (this.resumed.get(holder) ?? 0) > this.now();
  }

  /** Mail for an empty role: bring its last holder back, if you allowed that for the role. */
  private rouse(to: Node): void {
    const node = this.current(to);
    const role = node.startsWith('role:') ? this.company.role(node.slice('role:'.length)) : undefined;
    const holder = role?.autoResume ? role.holder : undefined;
    if (!holder || !this.store.get(holder) || this.company.atWork(holder)) return;
    if ((this.resumed.get(holder) ?? 0) > this.now()) return;
    this.resumed.set(holder, this.now() + RESUME_EVERY_MS);
    if (this.options.resume?.(holder) === false) this.resumed.delete(holder);
  }

  private ownsTerminal(agentId: string): boolean {
    const agent = this.store.get(agentId);
    return !!agent?.terminalId && !agent.terminalExited;
  }

  /** Can AgentWatch put text in front of this agent itself? */
  private feeds(agentId: string): boolean {
    return this.ownsTerminal(agentId) || !!this.options.hosts?.(agentId);
  }

  private betweenTurns(agentId: string): boolean {
    const agent = this.store.get(agentId);
    return !!agent && !agent.blocked && (agent.status === 'waiting' || agent.status === 'idle');
  }

  private tellListeners(): void {
    for (const [agentId, answer] of this.waitingHooks) {
      if (this.store.get(agentId)?.status === 'finished') answer();
      // Between turns only, so a colleague never cuts into a task you gave. A session with a
      // terminal of ours has its mail typed in instead.
      if (this.paused || !this.betweenTurns(agentId) || this.ownsTerminal(agentId)) continue;
      const errand = this.errands.get(agentId);
      if (errand) {
        this.handOver(agentId);
        answer(ERRAND_PREFACE + errand.text);
        continue;
      }
      const notice = this.mailNotice(agentId);
      if (notice) answer(notice);
    }
  }

  /**
   * A turn has ended in a tool whose hook can only answer then and there: what to tell the agent,
   * if anything. Each message is told of once, so an unread one cannot keep the agent going.
   */
  turnEnded(agentId: string): string | undefined {
    if (this.paused) return undefined;
    const errand = this.errands.get(agentId);
    if (errand) {
      this.handOver(agentId);
      return ERRAND_PREFACE + errand.text;
    }
    return this.mailNotice(agentId);
  }

  private mailNotice(agentId: string): string | undefined {
    const fresh = this.pendingFor(agentId).filter(({ message }) => !this.told.has(`${message.id} ${agentId}`));
    for (const { message } of fresh) this.told.add(`${message.id} ${agentId}`);
    return fresh.length ? MAIL_NOTICE : undefined;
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

  /** Give waiting messages to the agents that can take one now, and tell those listening. */
  async deliver(): Promise<void> {
    this.tellListeners();
    if (this.paused) return;
    const due: Array<() => Promise<void>> = [];
    const taken = new Set<string>();
    for (const [agent, errand] of this.errands) {
      if (!this.company.atWork(agent)) {
        this.dropErrand(agent);
        continue;
      }
      if ((this.settling.get(agent) ?? 0) > this.now()) continue;
      const send = this.options.typist?.(agent) ?? (!this.ownsTerminal(agent) && this.betweenTurns(agent) ? this.options.queue?.(agent) : undefined);
      if (!send) continue;
      taken.add(agent);
      this.settling.set(agent, this.now() + SETTLE_MS);
      this.handOver(agent);
      due.push(() =>
        send(errand.text).catch(() => {
          // Not given: it waits for a later try, unless you have asked something else since.
          if (!this.errands.has(agent)) this.errands.set(agent, errand);
          this.settling.set(agent, this.now() + RETRY_MS);
          this.changed();
        }),
      );
    }
    for (const thread of this.threads.values()) {
      for (const message of thread.messages) {
        if (message.delivered || message.held) continue;
        const agent = this.recipientOf(message.to);
        if (!agent) this.rouse(message.to);
        if (!agent || taken.has(agent) || (this.settling.get(agent) ?? 0) > this.now()) continue;
        const owned = this.ownsTerminal(agent);
        const type = this.options.typist?.(agent);
        const send = type ?? (!owned && this.betweenTurns(agent) ? this.options.queue?.(agent) : undefined);
        if (!send) continue;
        taken.add(agent);
        this.settling.set(agent, this.now() + SETTLE_MS);
        // Marked first, so it cannot be given twice.
        const wasAnswering = this.inColleagueTurn(agent);
        this.markDelivered(message, agent, type ? 'terminal' : 'queue');
        const text = this.brief(thread, message, agent);
        due.push(() =>
          send(text).catch(() => {
            // It never arrived: it waits again, in the inbox or for a later try.
            delete message.delivered;
            if (!wasAnswering) this.colleagueTurns.delete(agent);
            this.settling.set(agent, this.now() + RETRY_MS);
            this.changed();
          }),
        );
      }
    }
    if (!due.length) return;
    this.changed();
    await Promise.all(due.map((send) => send()));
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
    const { paused, threads } = this.snapshot();
    const data = { paused, threads, colleagueTurns: Object.fromEntries(this.colleagueTurns) };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
}
