// The shared memory view: what the company knows, with your corrections. The form and the search
// box are built once and kept, so updates arriving while you type do not wipe them.
// All text goes through textContent only. filterEntries has no DOM, so it can be tested.

/** Entries containing every word typed in the search box. */
export function filterEntries(entries, search) {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    const all = [e.text, e.author, e.project ?? 'company', ...(e.tags ?? [])].join(' ').toLowerCase();
    return words.every((w) => all.includes(w));
  });
}

const folderName = (path) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) {
    node.textContent = text;
    node.dir = 'auto';
  }
  return node;
}

function button(label, className, onClick) {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/**
 * `ui` gives: projects() -> folders of known agents, and, where changes are allowed,
 * add(text, project), edit(id, patch), remove(id) and exportAll(). Each returns a promise.
 */
export function createMemoryView(container, ui) {
  let entries = [];
  let editing;
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  const tried = async (action) => {
    error.textContent = '';
    try {
      await action();
      return true;
    } catch (err) {
      error.textContent = err.message;
      return false;
    }
  };

  const head = el('div', 'threads-head');
  head.append(el('h2', 'group-head', 'Shared memory'));
  if (ui.exportAll) head.append(button('Export', 'pill', () => void tried(ui.exportAll)));
  const search = el('input', 'memory-search');
  search.type = 'search';
  search.placeholder = 'Search';
  search.setAttribute('aria-label', 'Search the memory');
  const list = el('div', 'memory-list');
  container.append(head, el('p', 'sub org-hint', 'Facts and decisions your agents share. Agents are given the pinned and newest ones as they start.'));

  if (ui.add) {
    const form = el('form', 'memory-add');
    const text = el('textarea');
    text.rows = 2;
    text.maxLength = 1000;
    text.placeholder = 'Add something every agent should know';
    text.setAttribute('aria-label', 'New memory');
    const scope = el('select');
    scope.setAttribute('aria-label', 'Who it is for');
    // Filled as it opens, so it lists the projects there are then.
    const fill = () => {
      const chosen = scope.value;
      const projects = ui.projects();
      scope.replaceChildren(new Option('Whole company', ''), ...projects.map((p) => new Option(`Project: ${folderName(p)}`, p)));
      scope.value = projects.includes(chosen) ? chosen : '';
    };
    scope.addEventListener('pointerdown', fill);
    scope.addEventListener('focus', fill);
    scope.append(new Option('Whole company', ''));
    const submit = el('button', 'pill', 'Add');
    submit.type = 'submit';
    form.append(text, scope, submit);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!text.value.trim()) return;
      if (await tried(() => ui.add(text.value, scope.value))) text.value = '';
    });
    container.append(form);
  }
  container.append(error, search, list);

  function card(e) {
    const item = el('article', 'thread');
    if (editing === e.id) {
      const box = el('textarea');
      box.rows = 3;
      box.maxLength = 1000;
      box.value = e.text;
      box.setAttribute('aria-label', 'Edit this memory');
      const done = () => {
        editing = undefined;
        draw();
      };
      item.append(
        box,
        button('Save', 'pill', async () => void ((await tried(() => ui.edit(e.id, { text: box.value }))) && done())),
        button('Cancel', 'pill', done),
      );
      return item;
    }
    const where = e.scope === 'company' ? 'Whole company' : `Project: ${folderName(e.project ?? '')}`;
    const meta = el('span', 'sub', [e.pinned && 'Pinned', where, e.author, new Date(e.updated).toLocaleDateString(), ...(e.tags ?? []).map((t) => `#${t}`)].filter(Boolean).join(' · '));
    if (e.project) meta.title = e.project;
    item.append(el('p', 'message-text', e.text), meta);
    if (!ui.edit) return item;
    const actions = el('div', 'memory-actions');
    // Two clicks to forget, so nothing goes by accident.
    const forget = button('Forget', 'pill quiet-danger', () => {
      if (forget.dataset.armed) return void tried(() => ui.remove(e.id));
      forget.dataset.armed = '1';
      forget.textContent = 'Sure?';
      setTimeout(() => {
        delete forget.dataset.armed;
        forget.textContent = 'Forget';
      }, 3000);
    });
    actions.append(
      button(e.pinned ? 'Unpin' : 'Pin', 'pill', () => void tried(() => ui.edit(e.id, { pinned: !e.pinned }))),
      button('Edit', 'pill', () => {
        editing = e.id;
        draw();
      }),
      forget,
    );
    item.append(actions);
    return item;
  }

  function draw() {
    const shown = filterEntries(entries, search.value);
    const empty = entries.length ? 'Nothing matches.' : 'Nothing yet. Tell an agent "remember that…", or add it here.';
    list.replaceChildren(...(shown.length ? shown.map(card) : [el('p', 'sub org-hint', empty)]));
  }
  search.addEventListener('input', draw);
  draw();

  return {
    update(next) {
      entries = next;
      // Redrawing would throw away what is being typed in an open edit.
      if (editing && entries.some((e) => e.id === editing)) return;
      editing = undefined;
      draw();
    },
  };
}
