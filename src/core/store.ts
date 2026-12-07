import { EventEmitter } from 'node:events';
import type { Agent, AgentEvent } from './types.ts';

const MAX_EVENTS_PER_AGENT = 200;

export interface StoreEvents {
  agent: [Agent];
  removed: [string];
  event: [AgentEvent];
}

/** In-memory state. Rebuilt from the agents' own files on every start. */
export class Store extends EventEmitter<StoreEvents> {
  private agents = new Map<string, Agent>();
  private events = new Map<string, AgentEvent[]>();
  /** Parents inferred from outside the agent's own files, kept across adapter updates. */
  private links = new Map<string, string>();

  get(id: string): Agent | undefined {
    return this.agents.get(id);
  }

  list(): Agent[] {
    return [...this.agents.values()];
  }

  eventsFor(id: string): AgentEvent[] {
    return this.events.get(id) ?? [];
  }

  /** Create or update an agent. Only emits when something actually changed. */
  upsert(incoming: Agent): void {
    // A parent the tool recorded itself always wins over an inferred one.
    const parentId = incoming.parentId ?? this.links.get(incoming.id);
    const agent = parentId ? { ...incoming, parentId } : incoming;
    const before = this.agents.get(agent.id);
    if (before && JSON.stringify(before) === JSON.stringify(agent)) return;
    this.agents.set(agent.id, agent);
    this.emit('agent', agent);
  }

  update(id: string, patch: Partial<Agent>): void {
    const current = this.agents.get(id);
    if (current) this.upsert({ ...current, ...patch });
  }

  link(childId: string, parentId: string): void {
    const child = this.agents.get(childId);
    if (!child || child.parentId || childId === parentId) return;
    this.links.set(childId, parentId);
    this.upsert(child);
  }

  remove(id: string): void {
    if (!this.agents.delete(id)) return;
    this.links.delete(id);
    this.events.delete(id);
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
