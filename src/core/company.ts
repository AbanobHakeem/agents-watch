// The company: roles and who reports to whom, built by talking to agents (docs/COMPANY_PLAN.md).
//
// The chart is made of nodes. An agent that holds a role is that role's node; any other agent is
// its own node. Reporting lines join nodes, so lines drawn to a role stay with the role when its
// holder finishes or hands it over, and the role shows as vacant until someone takes it.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store.ts';

const MAX_TITLE = 40;
const MAX_CHARTER = 2000;
const MAX_LINKS = 2000;
const MAX_HISTORY = 20;

export interface Role {
  id: string;
  title: string;
  /** What the role is responsible for and how it should work. */
  charter?: string;
  /** The agent holding it. It may have finished since, which makes the role vacant (see heldNow). */
  holder?: string;
  /** Reopen the last holder's session when a message arrives for the empty role. Only you set it. */
  autoResume?: boolean;
  /** Its holder may start agents that report to it. Only you set it, and it goes with the holder. */
  mayHire?: boolean;
  history: Array<{ agent: string; from: string; to?: string }>;
}

/** `role:<id>` or `agent:<agent id>`. */
export type Node = string;

export interface CompanySnapshot {
  roles: Role[];
  /** Child node to the node it reports to. */
  reportsTo: Record<Node, Node>;
}

export class ChartError extends Error {}

export const roleNode = (id: string): Node => `role:${id}`;
export const agentNode = (id: string): Node => `agent:${id}`;

export function cleanTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
}

export class Company extends EventEmitter<{ change: [] }> {
  private store: Store;
  private file?: string;
  private roles = new Map<string, Role>();
  private reportsTo = new Map<Node, Node>();

  /** Without a file the chart lasts until the service stops. */
  constructor(store: Store, file?: string) {
    super();
    this.store = store;
    this.file = file;
    if (file) this.load(file);
  }

  snapshot(): CompanySnapshot {
    return { roles: [...this.roles.values()], reportsTo: Object.fromEntries(this.reportsTo) };
  }

  role(id: string): Role | undefined {
    return this.roles.get(id);
  }

  roleList(): Role[] {
    return [...this.roles.values()];
  }

  roleByTitle(title: string): Role | undefined {
    const wanted = cleanTitle(title).toLowerCase();
    return this.roleList().find((r) => r.title.toLowerCase() === wanted);
  }

  /** The role an agent holds, if any. */
  roleOf(agentId: string): Role | undefined {
    return this.roleList().find((r) => r.holder === agentId);
  }

  /** Is the holder still at work? A role whose holder finished or went away is vacant. */
  heldNow(role: Role): boolean {
    return !!role.holder && this.atWork(role.holder);
  }

  /**
   * An agent whose terminal of ours has ended is gone, even where its tool still lists the session
   * (Codex keeps it loaded in a background server after you close or stop it).
   */
  atWork(agentId: string): boolean {
    const agent = this.store.get(agentId);
    return !!agent && agent.status !== 'finished' && !agent.terminalExited;
  }

  nodeOf(agentId: string): Node {
    const role = this.roleOf(agentId);
    return role ? roleNode(role.id) : agentNode(agentId);
  }

  managerOf(node: Node): Node | undefined {
    return this.reportsTo.get(node);
  }

  reportsOf(node: Node): Node[] {
    return [...this.reportsTo].filter(([, parent]) => parent === node).map(([child]) => child);
  }

  /** The agent behind a node: the holder of a role, or the agent itself. */
  agentAt(node: Node): string | undefined {
    if (node.startsWith('agent:')) return node.slice('agent:'.length);
    return this.roles.get(node.slice('role:'.length))?.holder;
  }

  /** Is this a node the chart can hold? */
  exists(node: Node): boolean {
    if (node.startsWith('role:')) return this.roles.has(node.slice('role:'.length));
    return node.startsWith('agent:') && !!this.store.get(node.slice('agent:'.length));
  }

  /** Make `child` report to `parent`, or to nobody. Refuses a loop. */
  setManager(child: Node, parent: Node | undefined): void {
    if (!this.exists(child)) throw new ChartError('no such member of the chart');
    if (parent === undefined) {
      if (this.reportsTo.delete(child)) this.changed();
      return;
    }
    if (!this.exists(parent)) throw new ChartError('no such member of the chart to report to');
    if (parent === child) throw new ChartError('nobody can report to themselves');
    for (let up: Node | undefined = parent; up; up = this.reportsTo.get(up)) {
      if (up === child) throw new ChartError('that would make a loop: the other one already reports, directly or not, to this one');
    }
    if (this.reportsTo.get(child) === parent) return;
    this.reportsTo.set(child, parent);
    this.changed();
  }

  /**
   * Give an agent a role, creating the role if it is new. An agent holds one role at a time, so a
   * role it held before becomes vacant. Taking a role someone else is still working in needs
   * `takeOver`. Returns the role.
   */
  takeRole(agentId: string, title: string, charter?: string, { takeOver = false } = {}): Role {
    if (!this.store.get(agentId)) throw new ChartError('no such agent');
    const clean = cleanTitle(title);
    if (!clean) throw new ChartError('a role needs a title');
    const description = charter?.trim().slice(0, MAX_CHARTER) || undefined;
    let role = this.roleByTitle(clean);
    if (role?.holder === agentId) {
      if (description && description !== role.charter) {
        role.charter = description;
        this.changed();
      }
      return role;
    }
    if (role && role.holder && this.heldNow(role) && !takeOver) {
      throw new ChartError(`${role.title} is held by another agent that is still working`);
    }

    const before = this.roleOf(agentId);
    if (before) this.vacate(before);
    const own = agentNode(agentId);

    if (!role) {
      role = { id: this.newRoleId(clean), title: clean, history: [] };
      this.roles.set(role.id, role);
    } else if (role.holder) {
      this.vacate(role);
    }
    if (description) role.charter = description;
    role.holder = agentId;
    role.history.push({ agent: agentId, from: new Date().toISOString() });
    if (role.history.length > MAX_HISTORY) role.history.splice(0, role.history.length - MAX_HISTORY);

    // The agent's own lines move to the role. Where the role already has a place, it keeps it.
    const node = roleNode(role.id);
    const manager = this.reportsTo.get(own);
    this.reportsTo.delete(own);
    if (manager && !this.reportsTo.has(node) && manager !== node) this.reportsTo.set(node, manager);
    for (const child of this.reportsOf(own)) {
      if (child === node) this.reportsTo.delete(child);
      else this.reportsTo.set(child, node);
    }
    this.breakLoops();
    this.changed();
    return role;
  }

  /** The agent stops holding its role. The role stays in the chart, vacant. */
  leaveRole(agentId: string): Role | undefined {
    const role = this.roleOf(agentId);
    if (!role) return undefined;
    this.vacate(role);
    this.changed();
    return role;
  }

  setAutoResume(id: string, on: boolean): boolean {
    const role = this.roles.get(id);
    if (!role) return false;
    if (!!role.autoResume === on) return true;
    if (on) role.autoResume = true;
    else delete role.autoResume;
    this.changed();
    return true;
  }

  /** Only for the agent in the role now: whoever takes it next must be allowed again. */
  setMayHire(id: string, on: boolean): boolean {
    const role = this.roles.get(id);
    if (!role?.holder) return false;
    if (!!role.mayHire === on) return true;
    if (on) role.mayHire = true;
    else delete role.mayHire;
    this.changed();
    return true;
  }

  /** A new role with nobody in it yet. */
  createRole(title: string, charter?: string): Role {
    const clean = cleanTitle(title);
    if (!clean) throw new ChartError('a role needs a title');
    if (this.roleByTitle(clean)) throw new ChartError('there is already a role of that name');
    const role: Role = { id: this.newRoleId(clean), title: clean, history: [] };
    const description = charter?.trim().slice(0, MAX_CHARTER);
    if (description) role.charter = description;
    this.roles.set(role.id, role);
    this.changed();
    return role;
  }

  /** Take a role out of the chart. Whoever reported to it reports to nobody. */
  deleteRole(id: string): boolean {
    const role = this.roles.get(id);
    if (!role) return false;
    const node = roleNode(id);
    this.reportsTo.delete(node);
    for (const child of this.reportsOf(node)) this.reportsTo.delete(child);
    this.roles.delete(id);
    this.changed();
    return true;
  }

  private vacate(role: Role): void {
    const last = role.history.at(-1);
    if (last && !last.to) last.to = new Date().toISOString();
    role.holder = undefined; // who held it last stays in the history
    delete role.mayHire;
  }

  private newRoleId(title: string): string {
    const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'role';
    let id = base;
    for (let n = 2; this.roles.has(id); n++) id = `${base}-${n}`;
    return id;
  }

  /** Lines moved by taking a role can, rarely, close a loop. Cut it where it closes. */
  private breakLoops(): void {
    for (const start of [...this.reportsTo.keys()]) {
      const seen = new Set<Node>();
      for (let at: Node | undefined = start; at; at = this.reportsTo.get(at)) {
        if (seen.has(at)) {
          this.reportsTo.delete(at);
          break;
        }
        seen.add(at);
      }
    }
  }

  private changed(): void {
    this.save();
    this.emit('change');
  }

  private load(file: string): void {
    let saved: Partial<CompanySnapshot> = {};
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return; // no file yet, or a damaged one: start afresh
    }
    for (const r of Array.isArray(saved.roles) ? saved.roles : []) {
      if (!r || typeof r.id !== 'string' || typeof r.title !== 'string' || !cleanTitle(r.title)) continue;
      this.roles.set(r.id, {
        id: r.id,
        title: cleanTitle(r.title),
        ...(typeof r.charter === 'string' && { charter: r.charter.slice(0, MAX_CHARTER) }),
        ...(typeof r.holder === 'string' && { holder: r.holder }),
        ...(r.autoResume === true && { autoResume: true }),
        ...(r.mayHire === true && { mayHire: true }),
        history: Array.isArray(r.history) ? r.history.filter((h) => h && typeof h.agent === 'string').slice(-MAX_HISTORY) : [],
      });
    }
    for (const [child, parent] of Object.entries(saved.reportsTo ?? {})) {
      if (typeof parent === 'string' && /^(role|agent):/.test(child) && /^(role|agent):/.test(parent)) {
        this.reportsTo.set(child, parent);
      }
    }
    this.breakLoops();
  }

  private save(): void {
    if (!this.file) return;
    // Lines of agents long gone are dropped first when there are too many.
    const links = [...this.reportsTo].slice(-MAX_LINKS);
    const data = { roles: this.roleList(), reportsTo: Object.fromEntries(links) };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}
