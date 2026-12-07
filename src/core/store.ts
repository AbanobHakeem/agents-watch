import { EventEmitter } from 'node:events';
import { tierWarning } from './roles.ts';
import type { Agent, AgentEvent } from './types.ts';

const MAX_EVENTS_PER_AGENT = 200;
const DISMISS_GRACE_MS = 60_000;

/** Where an agent's plan is: a file the tool keeps up to date, or the text itself. */
export interface Plan {
  file?: string;
  text?: string;
}

export type Notes = Partial<Pick<Agent, 'parentId' | 'role' | 'terminalId' | 'terminalExited' | 'stage' | 'area' | 'branch'>>;

export interface StoreEvents {
  agent: [Agent];
  removed: [string];
  event: [AgentEvent];
  models: [string[]];
}

/** In-memory state. Rebuilt from the agents' own files on every start. */
export class Store extends EventEmitter<StoreEvents> {
  private agents = new Map<string, Agent>();
  private events = new Map<string, AgentEvent[]>();
  private plans = new Map<string, Plan>();
  /** Models a local model server has loaded. */
  models: string[] = [];
  /** What we know from outside the agent's own files, kept across adapter updates. */
  private notes = new Map<string, Notes>();
  /** Names you gave agents. Kept when an agent goes, in case it comes back. */
  private names = new Map<string, string>();
  /** Agents you removed, with when. They come back only if they do something well after that. */
  private dismissed = new Map<string, string>();

  get(id: string): Agent | undefined {
    return this.agents.get(id);
  }

  list(): Agent[] {
    return [...this.agents.values()];
  }

  eventsFor(id: string): AgentEvent[] {
    return this.events.get(id) ?? [];
  }

  setModels(models: string[]): void {
    if (models.join('\n') === this.models.join('\n')) return;
    this.models = models;
    this.emit('models', models);
  }

  planFor(id: string): Plan | undefined {
    return this.plans.get(id);
  }

  setPlan(id: string, plan: Plan): void {
    this.plans.set(id, plan);
  }

  /** Create or update an agent. Only emits when something actually changed. */
  upsert(incoming: Agent): void {
    if (this.stillDismissed(incoming)) return;
    const agent = this.withNotes(incoming);
    const warning = tierWarning(agent.role, agent.model);
    if (warning) agent.tierWarning = warning;
    else delete agent.tierWarning;
    const before = this.agents.get(agent.id);
    if (before && JSON.stringify(before) === JSON.stringify(agent)) return;
    this.agents.set(agent.id, agent);
    this.emit('agent', agent);
  }

  /** Give an agent a name, or take it away with an empty one. */
  setName(id: string, name: string | undefined): void {
    const clean = name?.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (clean) this.names.set(id, clean);
    else this.names.delete(id);
    const agent = this.agents.get(id);
    if (agent) this.upsert(agent);
  }

  private stillDismissed(agent: Agent): boolean {
    const at = this.dismissed.get(agent.id);
    if (!at) return false;
    // Stopping an agent can make it write a last line, so only clearly later activity counts.
    const active = agent.lastEventAt && Date.parse(agent.lastEventAt) > Date.parse(at) + DISMISS_GRACE_MS;
    if (active) {
      this.dismissed.delete(agent.id);
      return false;
    }
    return true;
  }

  /** Hide an agent from now on, as if it had gone. */
  dismiss(id: string, at = new Date().toISOString()): void {
    this.dismissed.set(id, at);
    this.remove(id);
  }

  /** Hide an agent and everything it started. Returns the ids hidden. */
  dismissWithChildren(id: string): string[] {
    const ids = [id];
    for (let i = 0; i < ids.length; i++) {
      for (const a of this.agents.values()) if (a.parentId === ids[i] && !ids.includes(a.id)) ids.push(a.id);
    }
    for (const each of ids) this.dismiss(each);
    return ids;
  }

  allDismissed(): Record<string, string> {
    return Object.fromEntries(this.dismissed);
  }

  allNames(): Record<string, string> {
    return Object.fromEntries(this.names);
  }

  private withNotes(agent: Agent): Agent {
    const named: Agent = { ...agent };
    const name = this.names.get(agent.id);
    if (name) named.name = name;
    else delete named.name;
    return this.withOtherNotes(named);
  }

  private withOtherNotes(agent: Agent): Agent {
    const notes = this.notes.get(agent.id);
    if (!notes) return agent;
    const merged: Agent = { ...agent };
    // A parent or role the tool recorded itself always wins.
    merged.parentId ??= notes.parentId;
    merged.role ??= notes.role;
    merged.area ??= notes.area;
    merged.branch ??= notes.branch;
    merged.stage = notes.stage ?? agent.stage;
    merged.terminalId = notes.terminalId ?? agent.terminalId;
    merged.terminalExited = notes.terminalExited ?? agent.terminalExited;
    return merged;
  }

  annotate(id: string, notes: Notes): void {
    const agent = this.agents.get(id);
    if (!agent) return;
    const next = { ...this.notes.get(id), ...notes };
    this.notes.set(id, next);
    const base = { ...agent };
    // Clearing a note must also clear it on the agent.
    if ('terminalId' in notes && !notes.terminalId) delete base.terminalId;
    if ('terminalExited' in notes && !notes.terminalExited) delete base.terminalExited;
    this.upsert(base);
  }

  update(id: string, patch: Partial<Agent>): void {
    const current = this.agents.get(id);
    if (current) this.upsert({ ...current, ...patch });
  }

  link(childId: string, parentId: string): void {
    const child = this.agents.get(childId);
    if (!child || child.parentId || childId === parentId) return;
    this.annotate(childId, { parentId });
  }

  remove(id: string): void {
    if (!this.agents.delete(id)) return;
    this.notes.delete(id);
    this.events.delete(id);
    this.plans.delete(id);
    this.emit('removed', id);
  }

  addEvent(event: AgentEvent, { silent = false } = {}): void {
    let list = this.events.get(event.agentId);
    if (!list) this.events.set(event.agentId, (list = []));
    list.push(event);
    if (list.length > MAX_EVENTS_PER_AGENT) list.splice(0, list.length - MAX_EVENTS_PER_AGENT);
    if (!silent) this.emit('event', event);
  }
}
