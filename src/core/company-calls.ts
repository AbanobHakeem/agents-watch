// What the company tools do, and who is calling them.

import { agentNode, ChartError, roleNode, type Company, type Node } from './company.ts';
import type { CompanyToolName } from './company-tools.ts';
import { matchCodexProcesses, type ProcessTree } from './hierarchy.ts';
import type { Store } from './store.ts';
import type { Agent } from './types.ts';

const TOOL_LABEL: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  local: 'Local model',
  unknown: 'Unknown tool',
};
const STATUS_LABEL: Record<string, string> = {
  running: 'working',
  waiting: 'waiting for its user',
  idle: 'idle',
  finished: 'finished',
  unknown: 'status unknown',
};

export interface CallResult {
  text: string;
  isError?: boolean;
}

/** A subagent works for the agent that started it, not for the company. */
export function isSubagent(a: Agent): boolean {
  // An agent you started through AgentWatch can have a role and a parent too, but it has a terminal.
  return !!a.parentId && !!a.role && !a.terminalId;
}

/**
 * Which agent a process belongs to: the one whose process is it or its nearest ancestor.
 * The MCP program is started by the agent's own process, so its parent is the agent.
 */
export function identifyCaller(
  pid: number,
  tree: ProcessTree,
  store: Store,
  terminals: Array<{ pid: number; agentId?: string; id: string; exited: boolean }> = [],
  /** The Codex thread the call came from, which Codex states outright. */
  thread?: string,
): string | undefined {
  // Never fall back to the process when a thread is named: it could only be a guess at another one.
  if (thread) return store.get(`codex:${thread}`) ? `codex:${thread}` : undefined;
  const agents = store.list();
  const owners = matchCodexProcesses(agents, tree);
  for (const a of agents) if (a.pid && a.status !== 'finished' && !a.id.startsWith('term:')) owners.set(a.pid, a.id);
  // A terminal AgentWatch owns is its agent, even before the tool has written a session.
  for (const t of terminals) if (!t.exited && !owners.has(t.pid)) owners.set(t.pid, t.agentId ?? `term:${t.id}`);
  const seen = new Set<number>();
  for (let at: number | undefined = pid; at && !seen.has(at); at = tree.parents.get(at)) {
    seen.add(at);
    const id = owners.get(at);
    if (id && store.get(id)) return id;
  }
  return undefined;
}

/** Was this process started, however indirectly, by Antigravity? */
export function underAntigravity(pid: number, tree: ProcessTree & { agents: Map<number, unknown> }, sourceOf: (proc: any) => string | undefined): boolean {
  const seen = new Set<number>();
  for (let at: number | undefined = pid; at && !seen.has(at); at = tree.parents.get(at)) {
    seen.add(at);
    const proc = tree.agents.get(at);
    if (proc && sourceOf(proc) === 'antigravity') return true;
  }
  return false;
}

/** A short handle for an id: eight characters of a session's UUID, or the id itself. */
export function shortId(id: string): string {
  const uuid = id.match(/^[a-z]+:([0-9a-f]{8})-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{4}([0-9a-f]{8})$/i);
  if (!uuid) return id;
  // Version 7 ids (Codex) start with the time, which sessions started together share.
  return (uuid[2] === '7' ? uuid[3]! : uuid[1]!).toLowerCase();
}

/** Everyone in the company. */
function members(store: Store): Agent[] {
  return store.list().filter((a) => !isSubagent(a));
}

/** Find who `query` means. Throws, listing the candidates, when it is unclear. */
export function resolve(query: string, store: Store, company: Company): Node {
  const q = query.trim().replace(/^["“']|["”']$/g, '');
  const lower = q.toLowerCase();
  if (!q) throw new ChartError('say who');
  const role = company.roleByTitle(q) ?? company.role(lower);
  if (role) return roleNode(role.id);
  const all = members(store);
  const exact = all.find((a) => a.id.toLowerCase() === lower);
  if (exact) return company.nodeOf(exact.id);
  const found = all.filter(
    (a) =>
      (lower.length >= 4 && shortId(a.id).startsWith(lower)) ||
      a.name?.toLowerCase() === lower ||
      a.title?.toLowerCase() === lower,
  );
  if (found.length === 1) return company.nodeOf(found[0]!.id);
  if (found.length > 1) {
    throw new ChartError(`"${q}" fits more than one agent: ${found.map((a) => describeAgent(a)).join('; ')}. Use an id.`);
  }
  throw new ChartError(`nobody called "${q}". Call colleagues to see who there is, and use an id from it.`);
}

function describeAgent(a: Agent): string {
  const name = a.name || a.title;
  return [shortId(a.id), name && `"${name}"`, TOOL_LABEL[a.source] ?? a.source, a.project].filter(Boolean).join(' · ');
}

/** How a node is called in answers. */
export function label(node: Node, store: Store, company: Company): string {
  if (node.startsWith('role:')) {
    const role = company.role(node.slice('role:'.length));
    if (!role) return 'a role that no longer exists';
    const holder = role.holder && company.heldNow(role) ? store.get(role.holder) : undefined;
    return holder ? `${role.title} (${describeAgent(holder)})` : `${role.title} (vacant)`;
  }
  const agent = store.get(node.slice('agent:'.length));
  return agent ? describeAgent(agent) : 'an agent that is no longer listed';
}

function whoami(me: Agent, store: Store, company: Company): string {
  const node = company.nodeOf(me.id);
  const role = company.roleOf(me.id);
  const manager = company.managerOf(node);
  const reports = company.reportsOf(node);
  return [
    `You are ${describeAgent(me)}. Your id: ${shortId(me.id)}.`,
    role ? `Your role: ${role.title}.${role.charter ? ` What it is for: ${role.charter}` : ''}` : 'You have no role.',
    `You report to: ${manager ? label(manager, store, company) : 'nobody'}.`,
    `Reporting to you: ${reports.length ? reports.map((r) => label(r, store, company)).join('; ') : 'nobody'}.`,
  ].join('\n');
}

function colleagues(me: Agent, store: Store, company: Company): string {
  const lines: string[] = [];
  const managerText = (node: Node) => {
    const m = company.managerOf(node);
    return m ? `reports to ${label(m, store, company)}` : 'reports to nobody';
  };
  for (const a of members(store)) {
    const role = company.roleOf(a.id);
    const parts = [
      shortId(a.id),
      role ? `role ${role.title}` : 'no role',
      (a.name || a.title) && `"${a.name || a.title}"`,
      TOOL_LABEL[a.source] ?? a.source,
      a.project && `folder ${a.project}`,
      STATUS_LABEL[a.status] ?? a.status,
      managerText(company.nodeOf(a.id)),
    ];
    lines.push(`- ${parts.filter(Boolean).join(' · ')}${a.id === me.id ? ' (you)' : ''}`);
  }
  for (const role of company.roleList()) {
    if (company.heldNow(role)) continue;
    lines.push(`- role ${role.title} · vacant · ${managerText(roleNode(role.id))}`);
  }
  return lines.join('\n') || 'Nobody else yet.';
}

export function callTool(
  name: string,
  args: Record<string, unknown>,
  callerId: string | undefined,
  store: Store,
  company: Company,
): CallResult {
  const me = callerId ? store.get(callerId) : undefined;
  if (!me) {
    return {
      isError: true,
      text: 'AgentWatch could not tell which agent you are. It finds you from your process, so this works for Claude Code and Codex sessions it can see, and conversations in the Antigravity IDE.',
    };
  }
  const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
  if (isSubagent(me) && name !== 'whoami' && name !== 'colleagues') {
    return { isError: true, text: 'You are a subagent. Roles and reporting lines belong to the agent that started you.' };
  }
  try {
    switch (name as CompanyToolName) {
      case 'whoami':
        return { text: whoami(me, store, company) };
      case 'colleagues':
        return { text: colleagues(me, store, company) };
      case 'take_role': {
        const role = company.takeRole(me.id, text('title'), text('charter') || undefined, { takeOver: args.take_over === true });
        return { text: `You are now ${role.title}.\n\n${whoami(me, store, company)}` };
      }
      case 'leave_role': {
        const role = company.leaveRole(me.id);
        return { text: role ? `You no longer hold ${role.title}. It is vacant now.` : 'You had no role.' };
      }
      case 'report_to': {
        const target = text('who').trim();
        const node = company.nodeOf(me.id);
        if (/^(none|nobody|no one|-)$/i.test(target)) {
          company.setManager(node, undefined);
          return { text: 'You report to nobody now.' };
        }
        const manager = resolve(target, store, company);
        company.setManager(node, manager);
        return { text: `You report to ${label(manager, store, company)} now.` };
      }
      case 'hand_over': {
        const role = company.roleOf(me.id);
        if (!role) return { isError: true, text: 'You hold no role to hand over.' };
        const target = resolve(text('who'), store, company);
        const to = company.agentAt(target);
        if (!to || target.startsWith('role:') || to === me.id) {
          return { isError: true, text: 'Hand it to an agent, by its id from colleagues.' };
        }
        company.takeRole(to, role.title, undefined, { takeOver: true });
        return { text: `${role.title} is now held by ${label(agentNode(to), store, company)}. You have no role.` };
      }
      default:
        return { isError: true, text: `AgentWatch has no tool called ${name}.` };
    }
  } catch (err) {
    if (err instanceof ChartError) return { isError: true, text: err.message };
    throw err;
  }
}
