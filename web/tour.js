// The tour of the buttons: one at a time, with Next until it is done. The first time you open the page
// it walks the header; the first time you open an agent it walks that panel. "?" shows it again.

const MAIN_KEY = 'aw-tour';
const PANEL_KEY = 'aw-tour-panel';
const MARGIN = 12;
const RING = 6;

/** A step with no `target` is shown in the middle. One whose target is not on the page is left out. */
export const MAIN_STEPS = [
  { title: 'Welcome to AgentWatch', text: 'It shows the coding agents on this computer, whichever tool they come from. Here is what each button does.' },
  { target: '#layout [data-layout="world"], #layout [data-layout="watch"]', title: 'World and Watch', text: 'Your agents as robots in an office, or on a watch on an ice wall. Click a robot to open that agent.' },
  { target: '#layout [data-layout="cards"]', title: 'Cards', text: 'The same agents as a plain list.' },
  { target: '#layout [data-layout="chart"]', title: 'Chart', text: 'Your company of agents. Give them roles and drag one onto another to say who reports to whom. What they say to each other shows here too.' },
  { target: '#layout [data-layout="memory"]', title: 'Memory', text: 'What your agents know together. Add notes here, and read what they have saved.' },
  { target: '#new-agent', title: '+ New agent', text: 'Start Claude Code, Codex or a local model in a folder you choose. Agents you start in your own terminal show up by themselves.' },
  { target: '#group-by', title: 'Group by task', text: 'Group agents by the branch they work on, not only by project folder.' },
  { target: '#sounds', title: 'Sounds', text: 'Turn the office sound effects on or off.' },
  { target: '#notify', title: 'Notifications', text: 'Be told when an agent asks you something or finishes its turn.' },
  { target: '#themes', title: 'Themes', text: 'Four looks. Pick the one you like.' },
  { target: '#phone', title: 'Phone', text: 'Pair your phone to watch and answer your agents away from the desk.' },
  { title: 'When an agent needs you', text: 'A card appears at the top of the page with Approve and Deny. Nothing it asks for happens until you answer.' },
  { target: '#tour-open', title: 'That is it', text: 'Press ? to see this again. The first time you open an agent, you get a short look at its buttons too.' },
];

export const PANEL_STEPS = [
  { target: '#rename', title: 'Rename', text: 'Give this agent a name you will recognise.' },
  { target: '#org-line', title: 'Role and manager', text: 'Say what this agent is, such as CTO, and who it reports to. You can change both at any time.' },
  { target: '#tabs', title: 'Activity, Plan, Terminal', text: 'What it has been doing, its plan, or its live terminal.' },
  { target: '#continue', title: 'Continue here', text: 'Take this conversation into a terminal on this page, so you can type to it.' },
  { target: '#message', title: 'Message', text: 'Type to the agent. Enter sends; Shift+Enter makes a new line.' },
  { target: '#dictate', title: 'Speak', text: 'Say your message instead of typing it.' },
  { target: '#ask-open', title: 'Ask…', text: 'Have this agent ask a colleague something. The answer comes back to it.' },
  { target: '#interrupt', title: 'Interrupt', text: 'Press Escape in its terminal, to stop what it is doing right now.' },
  { target: '#read-aloud', title: 'Read replies', text: 'Hear its replies out loud.' },
  { target: '#stop', title: 'Stop', text: 'End the agent.' },
  { target: '#remove', title: 'Remove', text: 'Stop it if it is running and take it off this page for good.' },
  { target: '#detail-close', title: 'Close', text: 'Close the panel. The agent carries on.' },
];

export const stepsToShow = (steps, isShown) => steps.filter((s) => !s.target || isShown(s.target));

/** Under the target, or above it, and always on the screen. Without a target, in the middle. */
export function placeCard(target, card, view) {
  const inside = (value, size, room) => Math.round(Math.max(MARGIN, Math.min(value, room - size - MARGIN)));
  const middle = { left: inside((view.width - card.width) / 2, card.width, view.width), top: inside((view.height - card.height) / 2, card.height, view.height) };
  if (!target) return middle;
  const below = target.bottom + MARGIN;
  const above = target.top - MARGIN - card.height;
  const top = below + card.height <= view.height - MARGIN ? below : above >= MARGIN ? above : view.height - card.height - MARGIN;
  return { left: inside((target.left + target.right - card.width) / 2, card.width, view.width), top: inside(top, card.height, view.height) };
}

const shownElements = (selector) => [...document.querySelectorAll(selector)].filter((e) => e.getClientRects().length);

/** One rectangle around everything the selector names. */
function rectOf(selector) {
  const rects = shownElements(selector).map((e) => e.getBoundingClientRect());
  if (!rects.length) return null;
  return {
    left: Math.min(...rects.map((r) => r.left)),
    top: Math.min(...rects.map((r) => r.top)),
    right: Math.max(...rects.map((r) => r.right)),
    bottom: Math.max(...rects.map((r) => r.bottom)),
  };
}

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
const button = (label, className, run) => {
  const b = make('button', className, label);
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
};

export function createTour() {
  // A modal dialog keeps the keyboard inside and the page under it still.
  const dialog = make('dialog', 'tour');
  const spot = make('div', 'tour-spot');
  const card = make('div', 'tour-card');
  const count = make('p', 'sub');
  const title = make('h2');
  const text = make('p');
  const skip = button('Skip', 'tour-skip', () => end());
  const back = button('Back', '', () => show(index - 1));
  const next = button('Next', 'tour-next', () => show(index + 1));
  const actions = make('div', 'tour-actions');
  actions.append(skip, back, next);
  title.id = 'tour-title';
  text.id = 'tour-text';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.setAttribute('aria-describedby', text.id);
  card.append(count, title, text, actions);
  dialog.append(spot, card);
  document.body.append(dialog);

  let steps = [];
  let index = 0;
  let seen = [];

  const place = () => {
    if (!dialog.open) return;
    const step = steps[index];
    const rect = step.target ? rectOf(step.target) : null;
    // With nothing to point at, the spot is a point in the middle: only the shading is left.
    const box = rect ?? { left: innerWidth / 2, right: innerWidth / 2, top: innerHeight / 2, bottom: innerHeight / 2 };
    const ring = rect ? RING : 0;
    spot.classList.toggle('pointing', !!rect);
    Object.assign(spot.style, {
      left: `${box.left - ring}px`,
      top: `${box.top - ring}px`,
      width: `${box.right - box.left + 2 * ring}px`,
      height: `${box.bottom - box.top + 2 * ring}px`,
    });
    const at = placeCard(rect, { width: card.offsetWidth, height: card.offsetHeight }, { width: innerWidth, height: innerHeight });
    Object.assign(card.style, { left: `${at.left}px`, top: `${at.top}px` });
  };

  function show(i) {
    if (i >= steps.length) return end();
    index = Math.max(0, i);
    const step = steps[index];
    count.textContent = `${index + 1} of ${steps.length}`;
    title.textContent = step.title;
    text.textContent = step.text;
    back.hidden = index === 0;
    const last = index === steps.length - 1;
    next.textContent = last ? 'Done' : 'Next';
    skip.hidden = last;
    if (step.target) shownElements(step.target)[0]?.scrollIntoView({ block: 'nearest' });
    place();
    next.focus();
  }

  function run(list, keys) {
    if (document.querySelector('dialog[open]')) return;
    steps = stepsToShow(list, (selector) => !!rectOf(selector));
    if (!steps.length) return;
    seen = keys;
    dialog.showModal();
    show(0);
  }

  // Skipping counts as seen: it must not come back on its own.
  const remember = () => {
    for (const key of seen) localStorage.setItem(key, 'done');
  };
  // At once, not on "close": the browser reports that late, after a quick click on an agent.
  function end() {
    remember();
    dialog.close();
  }
  dialog.addEventListener('close', remember); // Escape
  dialog.addEventListener('keydown', (e) => {
    // The page's own Escape closes the agent panel; here it only ends the tour.
    e.stopPropagation();
    if (e.key === 'ArrowRight') show(index + 1);
    else if (e.key === 'ArrowLeft') show(index - 1);
  });
  addEventListener('resize', place);
  addEventListener('scroll', place, true);

  const seenMain = () => localStorage.getItem(MAIN_KEY) === 'done';
  const panelOpen = () => !!rectOf('#detail');

  return {
    firstTime: !seenMain(),
    start() {
      if (!seenMain()) run(MAIN_STEPS, [MAIN_KEY]);
    },
    /** Call when an agent's panel has been opened. */
    panelOpened() {
      if (!seenMain() || localStorage.getItem(PANEL_KEY) === 'done') return;
      // Once it has slid into place.
      setTimeout(() => panelOpen() && run(PANEL_STEPS, [PANEL_KEY]), 600);
    },
    replay() {
      if (panelOpen()) return run([...MAIN_STEPS, ...PANEL_STEPS], [MAIN_KEY, PANEL_KEY]);
      localStorage.removeItem(PANEL_KEY);
      run(MAIN_STEPS, [MAIN_KEY]);
    },
  };
}
