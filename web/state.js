// What an agent is doing, in the terms the page shows it. No DOM here, so it can be tested.

/**
 * A question outranks anything unread, and unread outranks the plain status.
 * `unread` is { count, error } for what arrived since you last looked.
 */
export function stateOf(agent, unread) {
  if (agent.blocked) {
    const label = agent.blocked === 'approval' ? 'Needs your approval' : 'Has a question';
    return { name: 'asking', badge: 'ask', label };
  }
  const name = { running: 'working', waiting: 'turn', idle: 'idle', finished: 'done' }[agent.status] ?? 'unknown';
  const label = { working: 'Working', turn: 'Your turn', idle: 'Idle', done: 'Finished', unknown: 'Unknown' }[name];
  if (unread?.error) return { name, badge: 'error', label };
  if (unread?.count) return { name, badge: 'new', label };
  return { name, badge: { turn: 'turn', idle: 'idle', done: 'done' }[name], label };
}

/** What to call an agent: the name you gave it, else its title. */
export function nameOf(a) {
  return a?.name || a?.title || (a?.role ? `Subagent: ${a.role}` : 'Untitled');
}
