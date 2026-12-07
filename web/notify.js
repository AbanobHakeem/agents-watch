// What is worth interrupting you for. No DOM here, so it can be tested.

/** Reasons to notify when an agent changes from `before` to `after`. */
export function agentsToAnnounce(before, after) {
  // The first sight of an agent is old news, and subagents report to their parent, not to you.
  if (!before || after.id.includes(':agent-')) return [];
  if (after.blocked && !before.blocked) return ['An agent is asking you a question'];
  if (before.status === 'running' && after.status === 'waiting' && !after.blocked) return ['An agent finished its turn'];
  return [];
}
