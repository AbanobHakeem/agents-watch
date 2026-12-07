// Answers Claude Code's two hooks. An empty answer always means "carry on as you normally would".

import type { Approvals } from './approvals.ts';
import { evaluate, type Rule } from './rules.ts';
import type { Store } from './store.ts';

const HOLD_MS = 9 * 60_000; // a little less than the hook's own timeout
const MAX_DETAIL = 20_000;
/** These are questions to you, not permissions: yes or no from a button would not answer them. */
const ASKS_ITSELF = ['AskUserQuestion', 'ExitPlanMode'];

export interface HookContext {
  approvals: Approvals;
  rules: () => Rule[];
  /** Is anyone looking at the page? If not, there is no point making Claude wait. */
  watching: () => boolean;
}

export function describeRequest(tool: string, input: Record<string, unknown>) {
  const command = typeof input.command === 'string' ? input.command : undefined;
  const target = input.file_path ?? input.notebook_path ?? input.url;
  const summary =
    tool === 'Bash' ? 'run a command' : typeof target === 'string' ? `use ${tool} on ${target}` : `use ${tool}`;
  const full = tool === 'Bash' && command !== undefined ? command : JSON.stringify(input, null, 2);
  const shown = full.length > MAX_DETAIL ? `${full.slice(0, MAX_DETAIL)}\n…[too long to show here]` : full;
  // Never offer to approve something that cannot be shown in full.
  return { summary, detail: shown, canApprove: full.length <= MAX_DETAIL && !full.includes('…[cut]') };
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
  if (typeof tool !== 'string' || typeof session !== 'string') return undefined;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const action = evaluate(ctx.rules(), tool, toolInput);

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
        (a) => !a.terminalId && (a.agentId === agent.id || a.agentId.startsWith(`${agent.id}:`)),
      );
    }
  });
}
