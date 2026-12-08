// Requests waiting for your answer, whichever agent they come from.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

export type Decision = 'allow' | 'deny';

export interface Approval {
  id: string;
  agentId: string;
  /** Set when the question is on screen in a terminal AgentWatch owns. */
  terminalId?: string;
  summary: string;
  /** About the company, not about a tool: it waits for you even while no page is open. */
  company?: boolean;
  /** Nothing else can answer it, so it too waits while no page is open. */
  waits?: boolean;
  /** One of the two human gates in the operating plan. */
  gate?: 'plan' | 'merge';
  /** Everything being approved, shown in full. */
  detail: string;
  canApprove: boolean;
  canDeny: boolean;
  time: string;
}

export type NewApproval = Omit<Approval, 'id' | 'time'>;

export class Approvals extends EventEmitter<{ change: [] }> {
  private open = new Map<string, { approval: Approval; settle: (d: Decision | undefined) => void }>();

  list(): Approval[] {
    return [...this.open.values()].map((o) => o.approval);
  }

  has(agentId: string): boolean {
    return this.list().some((a) => a.agentId === agentId);
  }

  /** `settle` is called once: with your decision, or undefined if the request was withdrawn. */
  add(request: NewApproval, settle: (d: Decision | undefined) => void): string {
    const id = randomBytes(8).toString('hex');
    this.open.set(id, { approval: { ...request, id, time: new Date().toISOString() }, settle });
    this.emit('change');
    return id;
  }

  decide(id: string, decision: Decision): boolean {
    const entry = this.open.get(id);
    if (!entry) return false;
    if (decision === 'allow' ? !entry.approval.canApprove : !entry.approval.canDeny) return false;
    this.close(id, decision);
    return true;
  }

  /** Answered somewhere else, timed out, or nobody is watching. */
  withdraw(id: string): void {
    this.close(id, undefined);
  }

  withdrawWhere(test: (a: Approval) => boolean): void {
    for (const a of this.list()) if (test(a)) this.withdraw(a.id);
  }

  private close(id: string, decision: Decision | undefined): void {
    const entry = this.open.get(id);
    if (!entry) return;
    this.open.delete(id);
    entry.settle(decision);
    this.emit('change');
  }
}
