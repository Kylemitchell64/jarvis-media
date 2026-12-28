/* Storage on a title in the Library: the drives it is on, and backing it up to
   another one after it was watched. Loaded when somebody opens it. */
(function () {
  'use strict';

  const GB = 1024 ** 3;
  const size = (bytes) => (bytes >= 10 * GB ? `${Math.floor(bytes / GB)} GB` : `${(bytes / GB).toFixed(1)} GB`);

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** What stands beside a drive's name. */
  function sideText(d) {
    if (d.problem === 'off') return d.how === 'network' ? 'Off' : 'Not connected';
    if (d.problem === 'busy') return 'Catching up, try again soon';
    if (d.problem === 'old') return `${size(d.freeBytes)} free · needs the newest Jarvis`;
    if (d.problem === 'here') return `${size(d.freeBytes)} free · already here`;
    if (d.problem === 'room') return `Not enough space: ${size(d.freeBytes)} free, needs ${size(d.needBytes)}`;
    return `${size(d.freeBytes)} free`;
  }

  /** The button: what it does depends on whether everything was watched already. */
  function actionText(data, d) {
    if (d.on) return 'Stop backing up';
    return data.watched === data.total ? 'You\'ve already watched this. Back it up?' : 'Back up after watching';
  }

  function noteText(data, d) {
    const show = data.kind === 'tv';
    if (d.on) {
      const has = show ? `${d.here} of ${data.total} episodes are on ${d.name}.` : d.here ? `It is on ${d.name}.` : '';
      let next = '';
      if (d.problem === 'off') next = 'It goes on when that drive is back.';
      else if (d.problem === 'busy') next = 'The drive is catching up. It goes on by itself.';
      else if (d.problem === 'old') next = `It goes on when ${d.name} has the newest Jarvis.`;
      else if (d.copying) next = `Copying "${d.copying}" now.`;
      else if (d.problem === 'room') next = 'There is no room for all of the rest.';
      else if (d.waiting) next = 'Waiting until nobody is watching.';
      else if (d.left) next = 'The next one starts within a minute.';
      else if (d.here < data.total) next = show ? 'The rest follows once you have watched it.' : 'It is copied once you have watched it.';
      return [has, next].filter(Boolean).join(' ');
    }
    const first = data.watched && data.watched < data.total ? `${data.watched} of ${data.total} episodes are watched and go first.` : '';
    const own = data.drives.some((x) => x.id === 'this' && x.here);
    const leaves = d.id === 'drive' && own ? 'To free up space, it then leaves the internal drive.' : '';
    return [first, 'Copies are made while nobody is watching.', leaves].filter(Boolean).join(' ');
  }

  /**
   * @param {HTMLElement} root @param {any} first what the server said
   * @param {(body: { to: string, on: boolean }) => Promise<any>} change
   * @returns {(data: any) => void} shows newer data
   */
  function open(root, first, change) {
    let data = first;
    const usable = (d) => d.on || !d.problem;
    let picked = (data.drives.find((d) => d.on) || data.drives.find(usable) || {}).id;
    let busy = false;
    let error = '';

    function draw() {
      const focused = root.contains(document.activeElement) ? document.activeElement.dataset.id : '';
      root.replaceChildren(el('div', 'panel-sub', data.title), el('div', 'st-head', 'Stored on'));
      for (const d of data.drives.filter((x) => x.here)) {
        const row = el('div', 'st-row');
        const count = data.kind === 'tv' ? `${d.here} of ${data.total} episodes` : '';
        row.append(el('span', '', d.name), el('span', '', [count, d.hereBytes ? size(d.hereBytes) : ''].filter(Boolean).join(' · ')));
        root.append(row);
      }
      root.append(el('div', 'st-head', 'Back up to'));
      for (const [how, title] of [['direct', 'Connected to this computer'], ['network', 'Over your network']]) {
        const drives = data.drives.filter((d) => d.how === how);
        if (!drives.length) continue;
        root.append(el('div', 'st-sub', title));
        for (const d of drives) {
          const b = el('button', d.problem === 'room' ? 'st-drive st-full' : 'st-drive');
          b.type = 'button';
          b.dataset.id = d.id;
          b.disabled = !usable(d);
          b.setAttribute('aria-pressed', String(d.id === picked));
          b.append(el('span', 'st-name', d.name), el('span', '', sideText(d)));
          b.addEventListener('click', () => { picked = d.id; error = ''; draw(); });
          root.append(b);
        }
      }
      const d = data.drives.find((x) => x.id === picked && usable(x));
      if (d) {
        const act = el('button', d.on ? 'btn btn-ghost st-act' : 'btn btn-accent st-act', actionText(data, d));
        act.type = 'button';
        act.dataset.id = '+';
        act.disabled = busy;
        act.addEventListener('click', async () => {
          busy = true;
          error = '';
          draw();
          try { data = await change({ to: d.id, on: !d.on }); } catch (err) { error = err.message; }
          busy = false;
          draw();
        });
        root.append(act, el('div', 'st-note', noteText(data, d)));
      } else {
        root.append(el('div', 'st-note', 'No drive can take it right now.'));
      }
      if (error) {
        const line = el('div', 'st-note', error);
        line.setAttribute('role', 'alert');
        root.append(line);
      }
      if (focused) [...root.querySelectorAll('button')].find((b) => b.dataset.id === focused)?.focus({ preventScroll: true });
    }
    draw();
    return (newer) => { if (!busy) { data = newer; draw(); } };
  }

  const REFRESH_MS = 10000;

  /** Ask the server and show it, and again while the panel is there. @param {HTMLElement} root @param {string} key */
  async function load(root, key) {
    const call = async (body) => {
      const res = await fetch(`/api/storage/${encodeURIComponent(key)}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'That did not work. Try again.');
      return data;
    };
    const show = open(root, await call(), call);
    const timer = setInterval(() => {
      if (root.isConnected) call().then(show, () => {});
      else clearInterval(timer);
    }, REFRESH_MS);
  }

  window.JarvisStorage = { load, open, sideText, actionText, noteText };
})();
