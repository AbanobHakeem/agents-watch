// One call to a company tool, from start to answer: the chart tools, the message tools, and the
// guard that makes a chart change wait for you when the agent is acting on a colleague's words.

import type { Approvals } from './approvals.ts';
import type { Bus, Message } from './bus.ts';
import { ChartError, type Company } from './company.ts';
import { callTool, isSubagent, label, resolve, type CallResult } from './company-calls.ts';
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
  approvals?: Approvals;
}

export async function companyCall(
  name: string,
  args: Record<string, unknown>,
  callerId: string | undefined,
  ctx: CompanyContext,
  gone?: AbortSignal,
): Promise<CallResult> {
  const { store, company, bus, approvals } = ctx;
  const me = callerId ? store.get(callerId) : undefined;
  // The chart tools explain an unknown caller themselves.
  if (!me) return callTool(name, args, callerId, store, company);

  const answer = await run();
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
    if (!['ask', 'tell', 'reply', 'inbox'].includes(name)) return callTool(name, args, me!.id, store, company);

    if (!bus) return { isError: true, text: 'This AgentWatch cannot pass messages.' };
    if (isSubagent(me!)) return { isError: true, text: 'You are a subagent. Report to the agent that started you instead.' };
    const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
    try {
      if (name === 'inbox') {
        if (bus.paused) return { text: 'Your user has paused messages between agents.' };
        const pending = bus.readInbox(me!.id);
        if (!pending.length) return { text: 'No messages waiting.' };
        return { text: pending.map(({ thread, message }) => bus.brief(thread, message)).join('\n\n---\n\n') };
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
      const coming = !!message.delivered || (!bus.paused && !message.held && !!recipient?.terminalId && !recipient.terminalExited);
      if (seconds && coming) {
        const reply = await bus.waitForReply(thread.id, me!.id, seconds * 1000, gone);
        if (reply) return { text: bus.brief(thread, reply) };
        return { text: `No answer yet (thread ${thread.id}). It will reach you as a message when it comes.` };
      }
      return { text: sent(thread.id, message) };
    } catch (err) {
      if (err instanceof ChartError) return { isError: true, text: err.message };
      throw err;
    }
  }

  function sent(thread: string, message: Message): string {
    const to = label(message.to, store, company);
    if (message.held) return `Held (thread ${thread}): this conversation has run long, so your user has been asked whether it should go on.`;
    if (message.delivered) return `Sent to ${to} (thread ${thread}).`;
    if (bus!.paused) return `Queued for ${to} (thread ${thread}). Your user has paused messages between agents.`;
    const recipient = bus!.recipientOf(message.to);
    if (!recipient) return `Queued for ${to} (thread ${thread}). Nobody is working there now; it waits until someone is.`;
    return `Queued for ${to} (thread ${thread}). It will be delivered when that agent's turn ends, or when it reads its inbox. If AgentWatch did not start it, your user may need to tell it to check its inbox.`;
  }
}
