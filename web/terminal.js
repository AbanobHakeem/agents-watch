// The live view of a terminal AgentWatch owns. Terminal and FitAddon come from the vendor scripts.

// Replies a terminal sends by itself when a program asks about it (cursor position and the like).
const AUTO_REPLY = /^\x1b(\[[?>]?[\d;]*[Rc]|\]\d+;[^\x07\x1b]*(\x07|\x1b\\))$/;

export function openTerminal(container, id, token) {
  const term = new window.Terminal({ fontSize: 12.5, scrollback: 3000, cursorBlink: true });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(container);

  const post = (action, body) =>
    fetch(`/api/terminals/${id}/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {});

  let pending = '';
  let sending = false;
  let replaying = true;
  let shared = false;
  term.onData(async (data) => {
    // Old output may repeat questions already answered; another attached window answers new ones.
    if (AUTO_REPLY.test(data) && (replaying || shared)) return;
    pending += data;
    if (sending) return; // one request at a time keeps keystrokes in order
    sending = true;
    while (pending) {
      const next = pending.slice(0, 16_000);
      pending = pending.slice(next.length);
      await post('input', { data: next });
    }
    sending = false;
  });
  term.onResize(({ cols, rows }) => void post('resize', { cols, rows }));

  const resize = new ResizeObserver(() => {
    if (container.clientWidth && container.clientHeight) fit.fit();
  });
  resize.observe(container);

  const source = new EventSource(`/api/terminals/${id}/stream?token=${encodeURIComponent(token)}`);
  source.addEventListener('replay', (e) => {
    const { data, answered, shared: others } = JSON.parse(e.data);
    shared = others;
    replaying = answered;
    term.reset();
    term.write(data, () => (replaying = false));
    fit.fit();
    void post('resize', { cols: term.cols, rows: term.rows });
  });
  source.addEventListener('data', (e) => term.write(JSON.parse(e.data)));
  source.addEventListener('exit', (e) => {
    term.write(`\r\n[exited with code ${JSON.parse(e.data).code}]\r\n`);
    source.close();
  });

  return {
    id,
    focus: () => term.focus(),
    close() {
      source.close();
      resize.disconnect();
      term.dispose();
    },
  };
}
