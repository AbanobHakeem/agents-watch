// How many agents need you: asking a question or waiting for approval, and separately, how many
// finished their turn. The tray, the phone and push notifications all count the same way.

import type { Approvals } from './approvals.ts';
import type { Store } from './store.ts';

export interface Attention {
  needsYou: number;
  yourTurn: number;
}

export function attention(store: Store, approvals: Approvals): Attention {
  const waiting = new Set(approvals.list().map((r) => r.agentId));
  for (const a of store.list()) if (a.blocked) waiting.add(a.id);
  const yourTurn = store.list().filter((a) => a.status === 'waiting' && !waiting.has(a.id)).length;
  return { needsYou: waiting.size, yourTurn };
}
