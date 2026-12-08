// Conversations between agents, shown under the chart. All text goes through textContent only.
// undelivered and newestFirst have no DOM, so they can be tested.

const SHOWN_THREADS = 20;
const SHOWN_MESSAGES = 8;

/** Why a message has not arrived, in words for you. '' once it has. */
export function undelivered(message, { paused, recipient, canType, atTurnEnd }) {
  if (message.delivered) return '';
  if (message.held) return 'Held: waiting for your answer above';
  if (paused) return 'Waiting: messages are paused';
  if (!recipient) return 'Waiting: nobody is working there';
  if (canType) return 'Waiting for its turn to end';
  if (atTurnEnd) return 'In its inbox: it is told when its next turn ends';
  return 'In its inbox: tell it to check its inbox';
}

/** Threads with the newest activity first. */
export function newestFirst(threads) {
  const last = (t) => t.messages.at(-1)?.at ?? '';
  return [...threads].filter((t) => t.messages.length).sort((a, b) => last(b).localeCompare(last(a)));
}

/**
 * Draw the section at the end of `container`.
 * `ui` gives: name(nodeKey), recipient(nodeKey) -> agent or undefined, time(iso), onOpen(agentId), and
 * onPause(paused), left out where pausing is not offered.
 */
export function renderThreads(container, { paused, threads, listening = [], antigravity = false }, ui) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) {
      node.textContent = text;
      node.dir = 'auto';
    }
    return node;
  };
  const section = el('section', 'threads');
  const head = el('div', 'threads-head');
  head.append(el('h2', 'group-head', 'Conversations'));
  if (ui.onPause) {
    const pause = el('button', 'pill', paused ? 'Resume messages' : 'Pause messages');
    pause.type = 'button';
    pause.setAttribute('aria-pressed', String(paused));
    pause.title = 'Holds every message between agents. You can still talk to each agent yourself.';
    pause.addEventListener('click', () => ui.onPause(!paused));
    head.append(pause);
  }
  section.append(head);

  const shown = newestFirst(threads).slice(0, SHOWN_THREADS);
  if (!shown.length) {
    section.append(el('p', 'sub org-hint', 'No messages yet. Open an agent you can type to and say, for example, "ask the CTO whether…".'));
  }
  for (const thread of shown) {
    const card = el('article', 'thread');
    const first = thread.messages[0];
    const facts = [`${thread.messages.length} of ${thread.limit} messages`];
    if (thread.spent >= 0.01) facts.push(`about $${thread.spent.toFixed(2)}`);
    const title = el('h3', '', `${ui.name(first.from)} and ${ui.name(first.to)}`);
    title.append(el('span', 'count', facts.join(' · ')));
    card.append(title);
    // To step in, open either side and say what you think: it counts as your word.
    const sides = [first.from, first.to].map((key) => ({ key, agent: ui.recipient(key) })).filter((s) => s.agent);
    if (sides.length) {
      const open = el('div', 'memory-actions');
      for (const { key, agent } of sides) {
        const b = el('button', 'pill', `Open ${ui.name(key)}`);
        b.type = 'button';
        b.addEventListener('click', () => ui.onOpen(agent.id));
        open.append(b);
      }
      card.append(open);
    }
    if (thread.messages.length > SHOWN_MESSAGES) {
      card.append(el('p', 'sub', `${thread.messages.length - SHOWN_MESSAGES} earlier messages not shown`));
    }
    for (const m of thread.messages.slice(-SHOWN_MESSAGES)) {
      const row = el('div', 'message-row');
      row.append(el('span', 'sub', `${ui.name(m.from)} → ${ui.name(m.to)} · ${ui.time(m.at)}`), el('p', 'message-text', m.text));
      const recipient = ui.recipient(m.to);
      // Typed into our terminal, woken by its hook, or queued by Codex.
      const reached = recipient && ((recipient.terminalId && !recipient.terminalExited) || listening.includes(recipient.id) || recipient.source === 'codex' || recipient.hosted);
      const why = undelivered(m, { paused, recipient, canType: !!reached, atTurnEnd: antigravity && recipient?.source === 'antigravity' });
      if (why) row.append(el('span', 'sub waiting-note', why));
      card.append(row);
    }
    section.append(card);
  }
  container.append(section);
}
