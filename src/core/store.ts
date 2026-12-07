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
  upsert(agent: Agent): void {
    const before = this.agents.get(agent.id);
    if (before && JSON.stringify(before) === JSON.stringify(agent)) return;
    this.agents.set(agent.id, agent);
    this.emit('agent', agent);
  }

  update(id: string, patch: Partial<Agent>): void {
    const current = this.agents.get(id);
    if (current) this.upsert({ ...current, ...patch });
  }

  remove(id: string): void {
    if (!this.agents.delete(id)) return;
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
