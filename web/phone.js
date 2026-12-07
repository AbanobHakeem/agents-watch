// The "Phone" dialog on the computer: show a pairing code, list paired phones, remove them.

const QUIET = 4; // the blank margin a QR code needs, in modules

function drawQr(svg, rows) {
  const size = rows.length + QUIET * 2;
  const shape = (tag, attributes) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  };
  let path = '';
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) if (row[x] === '1') path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
  });
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  // Black on white in both colour schemes, which every camera reads.
  svg.replaceChildren(shape('rect', { width: size, height: size, fill: '#fff' }), shape('path', { d: path, fill: '#000' }));
}

export function setUpPhoneDialog(token, post) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('phone-dialog');
  const error = $('phone-error');
  let timer;
  let known;

  async function refresh() {
    const res = await fetch('/api/phone', { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return;
    const phone = await res.json();
    $('phone-off').hidden = !!phone.url;
    $('phone-on').hidden = !phone.url;
    if (!phone.url) return;
    $('phone-fingerprint').textContent = phone.fingerprint;
    // A phone just paired: the code is used up.
    if (known !== undefined && phone.devices.length > known) $('phone-code').hidden = true;
    known = phone.devices.length;
    $('phone-devices').replaceChildren(
      ...phone.devices.map((d) => {
        const li = document.createElement('li');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.addEventListener('click', () => void post('/api/phone/revoke', { id: d.id }).then(refresh));
        li.append(`${d.name}, paired ${new Date(d.pairedAt).toLocaleDateString()} `, remove);
        return li;
      }),
    );
    if (!phone.devices.length) $('phone-devices').textContent = 'None yet.';
  }

  $('phone').hidden = false;
  $('phone').addEventListener('click', () => {
    error.textContent = '';
    $('phone-code').hidden = true;
    known = undefined;
    dialog.showModal();
    void refresh();
    timer = setInterval(refresh, 2000);
  });
  $('phone-pair').addEventListener('click', async () => {
    try {
      const { rows } = await post('/api/phone/pair');
      drawQr($('phone-qr'), rows);
      $('phone-code').hidden = false;
    } catch (err) {
      error.textContent = err.message;
    }
  });
  $('phone-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => clearInterval(timer));
}
