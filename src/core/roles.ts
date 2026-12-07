// The roles and model tiers from docs/OPERATING_PLAN.md.

export type RoleKind = 'planner' | 'coder' | 'test-writer' | 'reviewer' | 'chore';
export type Stage = 'spec' | 'plan' | 'implement' | 'test' | 'review' | 'merge' | 'merged';

export const STAGES: Stage[] = ['spec', 'plan', 'implement', 'test', 'review', 'merge', 'merged'];

/** Role names are whatever you called your subagents, so match on the words in them. */
const KINDS: Array<[RegExp, RoleKind]> = [
  [/review/, 'reviewer'],
  [/test/, 'test-writer'],
  [/plan|architect/, 'planner'],
  [/implement|coder|developer/, 'coder'],
  [/chore|triage|changelog/, 'chore'],
];

export function roleKind(role: string | undefined): RoleKind | undefined {
  const name = role?.toLowerCase();
  return name ? KINDS.find(([pattern]) => pattern.test(name))?.[1] : undefined;
}

const TIERS: Array<[RegExp, number]> = [
  [/haiku/, 1],
  [/sonnet/, 2],
  [/opus|fable/, 3],
];
const TIER_NAME = ['', 'small', 'mid', 'top'];
const PLANNED: Record<RoleKind, number> = { planner: 3, coder: 2, 'test-writer': 2, reviewer: 3, chore: 1 };

/** Says so when a role runs on a dearer model than planned. A cheaper one is never a warning. */
export function tierWarning(role: string | undefined, model: string | undefined): string | undefined {
  const kind = roleKind(role);
  const tier = model && TIERS.find(([pattern]) => pattern.test(model))?.[1];
  if (!kind || !tier || tier <= PLANNED[kind]) return undefined;
  return `${TIER_NAME[tier]}-tier model; a ${kind} is planned on the ${TIER_NAME[PLANNED[kind]]} tier`;
}

/** The stage an agent in this role is working on. A finished review leaves the merge to you. */
export function stageOf(role: string | undefined, finished: boolean): Stage | undefined {
  switch (roleKind(role)) {
    case 'planner':
      return 'plan';
    case 'coder':
      return 'implement';
    case 'test-writer':
      return 'test';
    case 'reviewer':
      return finished ? 'merge' : 'review';
    default:
      return undefined;
  }
}
