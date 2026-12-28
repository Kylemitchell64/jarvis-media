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
    if (d.problem === 'old') return `${size(d.freeBytes)} free · needs the newest Jarvis`;
    if (d.problem === 'here') return `${size(d.freeBytes)} free · already here`;
    if (d.problem === 'room') {
      if (d.full) return `Full: ${size(d.freeBytes)} free`;
      const left = d.freeBytes - (d.promisedBytes || 0) - d.needBytes;
      return left > 0 ? `Too full: would leave ${size(left)}` : `Not enough space: ${size(d.freeBytes)} free`;
    }
    return `${size(d.freeBytes)} free`;
  }

  /** What the button says when the picked drive cannot take this title, and why. */
  function blocked(d) {
    if (d.problem === 'here') {
      return d.onlyCopy ? ['Already on the backup drive', 'There is no second copy. Pick another drive to make one.'] : ['Already backed up', ''];
    }
    if (d.problem === 'room') {
      const others = d.promisedBytes ? ` ${size(d.promisedBytes)} is promised to other backups and downloads.` : '';
      return [d.full ? 'Backup drive is full' : 'Not enough space for this',
        `${size(d.freeBytes)} is free, this needs ${size(d.needBytes)}, and ${size(d.keepBytes)} stays free.${others} Pick another drive, or free up space.`];
    }
    if (d.problem === 'old') return ['This drive can\'t take it yet', 'That computer needs the newest Jarvis first.'];
    return ['Backup drive is not connected', d.how === 'network' ? 'Turn that computer on, or pick another drive.' : 'Plug it in, or pick another drive.'];
  }

  function noteText(data, d) {
    const show = data.kind === 'tv';
    if (d.on) {
      const has = show ? `${d.here} of ${data.total} episodes are on ${d.name}.` : d.here ? `It is on ${d.name}.` : '';
      let next = '';
      if (d.problem === 'off') next = 'It goes on when that drive is back.';
      else if (d.problem === 'old') next = `It goes on when ${d.name} has the newest Jarvis.`;
      else if (d.copying) next = `Copying "${d.copying}" now.`;
      else if (d.full) next = 'The drive is full. It goes on when there is room.';
      else if (d.busy) next = 'The drive is catching up. It goes on by itself.';
      else if (d.sourceOff) next = `Waiting for ${d.sourceOff}, which has the rest and is off.`;
      else if (d.failed) next = `The last copy failed (${d.failed}). It is tried again within an hour.`;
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
   * @param {(to: string) => Promise<any>} useDrive makes it the backup drive
   * @returns {(data: any) => void} shows newer data
   */
  function open(root, first, change, useDrive) {
    let data = first;
    /** Picked for this title only; otherwise it is the backup drive. */
    let other = (data.drives.find((d) => d.on) || {}).id || '';
    let choosing = false;
    let busy = false;
    let error = '';
    // While the backup drive is being chosen, it does not matter that this title is there already.
    const usable = (d) => d.on || !d.problem || (choosing && d.problem === 'here');

    async function run(work) {
      busy = true;
      error = '';
      draw();
      try { data = await work(); } catch (err) { error = err.message; }
      busy = false;
      draw();
    }
    const makeMain = (id) => run(async () => {
      const newer = await useDrive(id);
      choosing = false;
      other = '';
      return newer;
    });

    function button(id, className, text, small, onClick) {
      const b = el('button', className);
      b.type = 'button';
      b.dataset.id = id;
      b.append(el('span', 'st-name', text), el('span', 'st-side', small));
      b.addEventListener('click', onClick);
      return b;
    }

    function draw() {
      const focused = root.contains(document.activeElement) ? document.activeElement.dataset.id : '';
      const picked = data.drives.find((d) => d.id === (other || data.backupDrive));
      root.replaceChildren(el('div', 'panel-sub', data.title), el('div', 'st-head', 'Stored on'));
      for (const d of data.drives.filter((x) => x.here)) {
        const row = el('div', 'st-row');
        const count = data.kind === 'tv' ? `${d.here} of ${data.total} episodes` : '';
        row.append(el('span', '', d.name), el('span', '', [count, d.hereBytes ? size(d.hereBytes) : ''].filter(Boolean).join(' · ')));
        root.append(row);
      }
      root.append(el('div', 'st-head', choosing ? 'Choose a dedicated backup drive' : 'Back up to'));
      for (const [how, title] of [['direct', 'Connected to this computer'], ['network', 'Over your network']]) {
        // Another computer that has the title is where it is, not a place to back it up to,
        // unless it was picked for that. Any can be chosen as the backup drive for all titles.
        const drives = data.drives.filter((d) => d.how === how
          && (how === 'direct' || choosing || !d.here || d.on || d === picked));
        if (!drives.length) continue;
        root.append(el('div', 'st-sub', title));
        for (const d of drives) {
          const b = button(d.id, d.problem === 'room' ? 'st-drive st-full' : 'st-drive', d.name, sideText(d), () => {
            if (choosing) { makeMain(d.id); return; }
            other = d.id === data.backupDrive ? '' : d.id;
            error = '';
            draw();
          });
          if (d.id === data.backupDrive) b.firstChild.after(el('span', 'st-tag', 'Backup drive'));
          b.disabled = busy || !usable(d);
          b.setAttribute('aria-pressed', String(!choosing && d === picked));
          root.append(b);
        }
      }

      if (!choosing) {
        const watched = data.watched === data.total;
        const stopped = picked && !usable(picked) ? blocked(picked) : null;
        const text = stopped ? stopped[0] : picked?.on ? 'Stop backing up' : watched ? 'You\'ve already watched this. Back it up?' : 'Back up after watching';
        const act = button('+', picked?.on ? 'btn btn-ghost st-act' : 'btn btn-accent st-act', text, picked ? picked.name : 'Choose a dedicated backup drive', () => {
          if (picked) { run(() => change({ to: picked.id, on: !picked.on })); return; }
          choosing = true;
          draw();
          [...root.querySelectorAll('.st-drive')].find((b) => !b.disabled)?.focus({ preventScroll: true });
        });
        act.disabled = busy || Boolean(stopped);
        root.append(act);
        const note = stopped ? stopped[1] : picked ? noteText(data, picked) : '';
        if (note) root.append(el('div', 'st-note', note));
        if (picked && !stopped && picked.id !== data.backupDrive) {
          const main = el('button', 'st-link', 'Make this the backup drive');
          main.type = 'button';
          main.dataset.id = '*';
          main.disabled = busy;
          main.addEventListener('click', () => makeMain(picked.id));
          root.append(main);
        }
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
    const call = async (body, what = key) => {
      const res = await fetch(`/api/storage/${encodeURIComponent(what)}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'That did not work. Try again.');
      return data;
    };
    const show = open(root, await call(), (body) => call(body), async (to) => {
      await call({ to }, 'backup-drive');
      return call();
    });
    const timer = setInterval(() => {
      if (root.isConnected) call().then(show, () => {});
      else clearInterval(timer);
    }, REFRESH_MS);
  }

  window.JarvisStorage = { load };
})();
