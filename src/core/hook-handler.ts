// Answers Claude Code's hooks. An empty answer always means "carry on as you normally would".

import type { Approvals } from './approvals.ts';
import type { Bus } from './bus.ts';
import { roleNode, type Company } from './company.ts';
import { evaluate, isShell, type Rule } from './rules.ts';
import type { Store } from './store.ts';

const HOLD_MS = 9 * 60_000; // a little less than the hook's own timeout
const MAX_DETAIL = 20_000;
/** These are questions to you, not permissions: yes or no from a button would not answer them. */
const ASKS_ITSELF = ['AskUserQuestion'];
/** The first of the two human gates: no rule may pass it for you. */
const PLAN_TOOL = 'ExitPlanMode';
const MERGE_COMMAND = /(^|[;&|\n]\s*)gh\s+pr\s+merge\b/;

export interface HookContext {
  approvals: Approvals;
  rules: () => Rule[];
  /** Is anyone looking at the page? If not, there is no point making Claude wait. */
  watching: () => boolean;
  /** For the company's hooks: Stop, which waits for mail, and SessionStart. */
  bus?: Bus;
  company?: Company;
  staysOpen?: (pid: number) => Promise<boolean>;
}

/** Told again as a session starts, resumes or is compacted, so a role is not forgotten. */
function roleReminder(session: string, company: Company): object | undefined {
  const role = company.roleOf(`claude:${session}`);
  if (!role) return undefined;
  const manager = company.managerOf(roleNode(role.id));
  const boss = manager?.startsWith('role:') ? company.role(manager.slice('role:'.length))?.title : undefined;
  const text = [
    `AgentWatch: in your user's company of agents you hold the role "${role.title}".`,
    role.charter && `What the role is for: ${role.charter}`,
    boss && `You report to the ${boss}.`,
    'Call the agentwatch whoami tool for what the role knows.',
  ];
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text.filter(Boolean).join('\n') } };
}

export function describeRequest(tool: string, input: Record<string, unknown>) {
  const command = typeof input.command === 'string' ? input.command : undefined;
  const plan = tool === PLAN_TOOL && typeof input.plan === 'string' ? input.plan : undefined;
  const gate: 'plan' | 'merge' | undefined =
    tool === PLAN_TOOL ? 'plan' : isShell(tool) && command && MERGE_COMMAND.test(command) ? 'merge' : undefined;
  const target = input.file_path ?? input.notebook_path ?? input.url;
  const summary =
    gate === 'plan' ? 'start building. Plan ready, approve?' :
    gate === 'merge' ? 'merge a pull request. PR green and reviewed?' :
    isShell(tool) ? 'run a command' : typeof target === 'string' ? `use ${tool} on ${target}` : `use ${tool}`;
  const full = plan ?? (isShell(tool) && command !== undefined ? command : JSON.stringify(input, null, 2));
  const shown = full.length > MAX_DETAIL ? `${full.slice(0, MAX_DETAIL)}\n…[too long to show here]` : full;
  // Never offer to approve something that cannot be shown in full.
  // A plan that did not arrive cannot be read, so it cannot be approved here either.
  const complete = full.length <= MAX_DETAIL && !full.includes('…[cut]') && (gate !== 'plan' || !!plan?.trim());
  return { summary, detail: shown, canApprove: complete, ...(gate && { gate }) };
}

const decided = (behavior: 'allow' | 'deny') => ({
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: behavior === 'allow' ? { behavior } : { behavior, message: 'Denied in AgentWatch' },
  },
});

/** `gone` fires when Claude stops waiting for the hook. */
export async function handleHook(input: any, ctx: HookContext, gone: AbortSignal): Promise<object | undefined> {
  const { hook_event_name: event, tool_name: tool, session_id: session, agent_id: subagent } = input ?? {};
  // Antigravity's Stop hook: it may be told to go on, with something to read.
  if (event === 'AntigravityStop') {
    const { conversationId, error, terminationReason } = input;
    // Not after an error or after you stopped it: only when it finished of its own accord.
    if (typeof conversationId !== 'string' || error || /error|max|cancel|abort|interrupt/i.test(String(terminationReason ?? ''))) return undefined;
    const reason = ctx.bus?.turnEnded(`antigravity:${conversationId}`);
    return reason ? { decision: 'continue', reason } : undefined;
  }
  if (typeof session !== 'string') return undefined;
  if (event === 'SessionStart') return ctx.company && roleReminder(session, ctx.company);
  if (event === 'Stop') {
    // This hook runs in the background, and Claude is woken if it answers.
    if (subagent || !ctx.bus || !(await ctx.staysOpen?.(Number(input.aw_pid)))) return undefined;
    const wake = await ctx.bus.listen(`claude:${session}`, gone);
    return wake ? { wake } : undefined;
  }
  if (typeof tool !== 'string') return undefined;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const ruled = evaluate(ctx.rules(), tool, toolInput);
  const action = tool === PLAN_TOOL && ruled === 'allow' ? undefined : ruled;

  if (event === 'PreToolUse') {
    return action && {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: action,
        permissionDecisionReason: 'AgentWatch rule',
      },
    };
  }

  if (event !== 'PermissionRequest' || ASKS_ITSELF.includes(tool)) return undefined;
  if (action === 'allow' || action === 'deny') return decided(action);
  if (!ctx.watching() || gone.aborted) return undefined;

  return new Promise((resolve) => {
    const agentId = typeof subagent === 'string' ? `claude:${session}:agent-${subagent}` : `claude:${session}`;
    const id = ctx.approvals.add({ agentId, canDeny: true, ...describeRequest(tool, toolInput) }, (decision) => {
      clearTimeout(timer);
      gone.removeEventListener('abort', withdraw);
      resolve(decision && decided(decision));
    });
    const withdraw = () => ctx.approvals.withdraw(id);
    const timer = setTimeout(withdraw, HOLD_MS);
    gone.addEventListener('abort', withdraw);
  });
}

/** When a session stops waiting, its question was answered somewhere else: take the card away. */
export function withdrawAnswered(store: Store, approvals: Approvals): void {
  const blocked = new Set<string>();
  store.on('agent', (agent) => {
    if (agent.blocked) blocked.add(agent.id);
    else if (blocked.delete(agent.id)) {
      approvals.withdrawWhere(
        (a) => !a.terminalId && !a.company && !a.waits && (a.agentId === agent.id || a.agentId.startsWith(`${agent.id}:`)),
      );
    }
  });
}
