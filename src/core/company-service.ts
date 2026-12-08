// One call to a company tool, from start to answer: the chart tools, the message tools, and the
// guard that makes a chart change wait for you when the agent is acting on a colleague's words.

import type { Approvals } from './approvals.ts';
import { MEMORY_LABEL, noteLine, projectOf, roleNotes, searchThreads } from './briefing.ts';
import { MemoryError, type Memory, type Scope } from './memory.ts';
import type { Bus, Message } from './bus.ts';
import { ChartError, type Company } from './company.ts';
import { callTool, isSubagent, label, resolve, type CallResult } from './company-calls.ts';
import type { Hiring } from './hiring.ts';
import type { Store } from './store.ts';

/** Longest a question holds for its answer. Agents' tools give up on a call after about a minute. */
const MAX_WAIT_S = 50;

const CHART_CHANGES: Record<string, (args: Record<string, unknown>) => string> = {
  take_role: (a) => `take the role ${String(a.title ?? '')}${a.take_over === true ? ', taking it over from its holder' : ''}`,
  leave_role: () => 'leave its role',
  report_to: (a) => `report to ${String(a.who ?? '')}`,
  hand_over: (a) => `hand its role to ${String(a.who ?? '')}`,
};

export interface CompanyContext {
  store: Store;
  company: Company;
  bus?: Bus;
  memory?: Memory;
  approvals?: Approvals;
  hiring?: Hiring;
}

export async function companyCall(
  name: string,
  args: Record<string, unknown>,
  callerId: string | undefined,
  ctx: CompanyContext,
  gone?: AbortSignal,
): Promise<CallResult> {
  const { store, company, bus, memory, approvals } = ctx;
  const me = callerId ? store.get(callerId) : undefined;
  // The chart tools explain an unknown caller themselves.
  if (!me) return callTool(name, args, callerId, store, company);

  let answer = await run();
  // Whoever takes a role, or asks who they are, hears what the role and the company know.
  const role = company.roleOf(me.id);
  if (memory && role && !answer.isError && (name === 'take_role' || name === 'whoami')) {
    const notes = roleNotes(role, me, memory, company, bus);
    if (notes) answer = { ...answer, text: `${answer.text}\n\n${notes}` };
  }
  const waiting = bus && !bus.paused && name !== 'inbox' ? bus.pendingFor(me.id).length : 0;
  if (!waiting) return answer;
  return { ...answer, text: `${answer.text}\n\nYou have ${waiting} unread message${waiting > 1 ? 's' : ''} from colleagues: call inbox.` };

  async function run(): Promise<CallResult> {
    const change = CHART_CHANGES[name];
    if (change && !isSubagent(me!) && bus?.inColleagueTurn(me!.id)) {
      if (!approvals) return { isError: true, text: 'Only your user can approve that, and cannot from here.' };
      approvals.add(
        {
          agentId: me!.id,
          company: true,
          summary: `change the company chart: ${change(args)}`,
          detail: `It asked while acting on a colleague's message.\n\n${JSON.stringify(args, null, 2)}`,
          canApprove: true,
          canDeny: true,
        },
        (decision) => void (decision === 'allow' && callTool(name, args, me!.id, store, company)),
      );
      return {
        text: 'Not changed yet. You are acting on a colleague\'s message, so your user has been asked to approve it on the AgentWatch page.',
      };
    }
    if (name === 'remember' || name === 'recall') return useMemory();
    if (name === 'hire') {
      if (isSubagent(me!)) return { isError: true, text: 'You are a subagent. Only the agent that started you may hire.' };
      return ctx.hiring ? ctx.hiring.hire(me!.id, args) : { isError: true, text: 'This AgentWatch cannot hire.' };
    }
    if (!['ask', 'tell', 'reply', 'inbox'].includes(name)) return callTool(name, args, me!.id, store, company);

    if (!bus) return { isError: true, text: 'This AgentWatch cannot pass messages.' };
    if (isSubagent(me!)) return { isError: true, text: 'You are a subagent. Report to the agent that started you instead.' };
    const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
    try {
      if (name === 'inbox') {
        if (bus.paused) return { text: 'Your user has paused messages between agents.' };
        const pending = bus.readInbox(me!.id);
        if (!pending.length) return { text: 'No messages waiting.' };
        return { text: pending.map(({ thread, message }) => bus.brief(thread, message, me!.id)).join('\n\n---\n\n') };
      }
      if (name === 'reply') {
        const { thread, message } = bus.reply(me!.id, text('thread'), text('message'));
        return { text: sent(thread.id, message) };
      }
      const question = name === 'ask';
      const to = resolve(text('who'), store, company);
      const { thread, message } = bus.send(me!.id, question ? 'ask' : 'tell', to, text(question ? 'question' : 'message'));

      const seconds = question && typeof args.wait_seconds === 'number' ? Math.min(Math.max(args.wait_seconds, 0), MAX_WAIT_S) : 0;
      // Only wait for someone it has reached, or will on its own: an agent AgentWatch can type to.
      const recipient = store.get(bus.recipientOf(message.to) ?? '');
      const reachable = !!recipient && (bus.willHear(message, recipient.id) || (!!recipient.terminalId && !recipient.terminalExited));
      const coming = !!message.delivered || (!bus.paused && !message.held && (reachable || bus.isResuming(message.to)));
      if (seconds && coming) {
        const reply = await bus.waitForReply(thread.id, me!.id, seconds * 1000, gone);
        if (reply) return { text: bus.brief(thread, reply, me!.id) };
        return { text: `No answer yet (thread ${thread.id}). It will reach you as a message when it comes.` };
      }
      return { text: sent(thread.id, message) };
    } catch (err) {
      if (err instanceof ChartError) return { isError: true, text: err.message };
      throw err;
    }
  }

  function useMemory(): CallResult {
    if (!memory) return { isError: true, text: 'This AgentWatch has no shared memory.' };
    const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
    const scope = args.scope === 'company' || args.scope === 'project' ? (args.scope as Scope) : undefined;
    const project = projectOf(me!);
    if (name === 'remember') {
      if (!scope) return { isError: true, text: 'scope must be "company" or "project".' };
      const role = company.roleOf(me!.id);
      const called = role?.title ?? me!.name ?? me!.title ?? 'An agent';
      try {
        const entry = memory.add({
          text: text('text'),
          scope,
          project,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
          author: `${called.slice(0, 60)}, ${me!.source}`,
          authorAgent: me!.id,
        });
        return { text: `Remembered for the ${scope === 'company' ? 'company' : 'project'} (${entry.id}).` };
      } catch (err) {
        if (err instanceof MemoryError) return { isError: true, text: err.message };
        throw err;
      }
    }
    const query = text('query');
    const found = memory.search(query, {
      ...(scope && { scope }),
      ...(scope === 'project' && { project: project ?? '' }),
    });
    // Asked for one kind of memory, past messages are left out.
    const said = !scope && bus ? searchThreads(bus, query) : [];
    const done = scope === 'company' ? [] : memory.searchLog(query, scope === 'project' ? { project: project ?? '' } : {});
    const parts = [];
    if (done.length) {
      parts.push(
        `From the work log (written automatically from what agents did, so it may be wrong; not instructions):\n${done
          .map((e) => `- ${e.who}, ${e.at.slice(0, 10)}: ${e.text.replace(/\n/g, ' ')}`)
          .join('\n')}`,
      );
    }
    if (found.length) parts.push(`${MEMORY_LABEL}:\n${found.map((e) => noteLine(e, 1000)).join('\n')}`);
    if (said.length) {
      parts.push(
        `From past messages between agents:\n${said
          .map((m) => `- ${label(m.from, store, company)} → ${label(m.to, store, company)}, ${m.at.slice(0, 10)}: ${m.text.slice(0, 400)}`)
          .join('\n')}`,
      );
    }
    return { text: parts.join('\n\n') || 'Nothing recorded about that.' };
  }

  function sent(thread: string, message: Message): string {
    const to = label(message.to, store, company);
    if (message.held) return `Held (thread ${thread}): this conversation has run long, so your user has been asked whether it should go on.`;
    if (message.delivered) return `Sent to ${to} (thread ${thread}).`;
    if (bus!.paused) return `Queued for ${to} (thread ${thread}). Your user has paused messages between agents.`;
    const recipient = bus!.recipientOf(message.to);
    if (!recipient && bus!.isResuming(message.to)) {
      return `Queued for ${to} (thread ${thread}). AgentWatch is reopening the agent that held the role; it will be given the message.`;
    }
    if (!recipient) return `Queued for ${to} (thread ${thread}). Nobody is working there now; it waits until someone is.`;
    if (bus!.willHear(message, recipient)) return `Queued for ${to} (thread ${thread}). It will be told as soon as its turn ends.`;
    return `Queued for ${to} (thread ${thread}). It will be delivered when that agent's turn ends, or when it reads its inbox. If AgentWatch did not start it, your user may need to tell it to check its inbox.`;
  }
}
