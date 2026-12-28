/* Storage: on a title in the Library, the drives it is on and backing it up; in
   Settings, the drives, their health, and how backups are made. Choosing the backup
   drive is a pop-up of its own. Loaded when somebody opens one of them. */
(function () {
  'use strict';

  const GB = 1024 ** 3;
  const REFRESH_MS = 10000;
  const TEST_REFRESH_MS = 2000;
  const size = (bytes) => (bytes >= 10 * GB ? `${Math.floor(bytes / GB)} GB` : `${(bytes / GB).toFixed(1)} GB`);

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  /** "id" finds the button again after a redraw. */
  function button(id, className, text, onClick) {
    const b = el('button', className, text);
    b.type = 'button';
    b.dataset.id = id;
    b.onclick = (e) => { if (e.currentTarget.getAttribute('aria-disabled') !== 'true') onClick(); };
    return b;
  }
  /** Switched off, but it keeps the focus: on a TV a disabled button would lose it. */
  const off = (b, is) => { if (is) b.setAttribute('aria-disabled', 'true'); };
  function alertLine(text, more = '') {
    const line = el('div', `st-note ${more}`, text);
    line.setAttribute('role', 'alert');
    return line;
  }
  /** Put new content in a box. A button that was there already stays the same one, so the focus can stay on it or come back to it. */
  function redraw(root, nodes) {
    const focused = root.contains(document.activeElement) ? document.activeElement : null;
    const before = new Map([...root.querySelectorAll('button')].map((b) => [b.dataset.id, b]));
    const next = document.createDocumentFragment();
    next.append(...nodes.filter(Boolean));
    for (const b of next.querySelectorAll('button')) {
      const same = before.get(b.dataset.id);
      if (!same) continue;
      b.replaceWith(same);
      for (const name of same.getAttributeNames()) same.removeAttribute(name);
      for (const { name, value } of b.attributes) same.setAttribute(name, value);
      same.replaceChildren(...b.childNodes);
      same.onclick = b.onclick;
    }
    root.replaceChildren(next);
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  }
  async function call(what, body) {
    const res = await fetch(`/api/storage${what}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'That did not work. Try again.');
    return data;
  }

  /**
   * One panel: draws what the server says, and asks again while it is there.
   * @param {HTMLElement} root @param {() => Promise<any>} ask
   * @param {(data: any, run: (work: () => Promise<any>) => Promise<void>, busy: boolean) => (Node | null)[]} view
   */
  async function live(root, ask, view) {
    if (!root) return; // closed again, or a computer without this
    let data;
    try { data = await ask(); } catch (err) {
      root.replaceChildren(alertLine(err.message));
      return;
    }
    let busy = false;
    let error = '';
    let timer = 0;
    const draw = () => redraw(root, [...view(data, run, busy), error ? alertLine(error) : null]);
    async function run(work) {
      if (busy) return;
      busy = true;
      error = '';
      draw();
      try { data = await work(); } catch (err) { error = err.message; }
      busy = false;
      draw();
      again();
    }
    function again() {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (!root.isConnected) return;
        const mine = timer;
        const newer = busy ? null : await ask().catch(() => null);
        if (mine !== timer) return; // something was pressed meanwhile
        if (newer && !busy) { data = newer; draw(); }
        again();
      }, data.drives.some((d) => d.testing) ? TEST_REFRESH_MS : REFRESH_MS);
    }
    draw();
    again();
  }

  /* ---- The pop-up ---- */

  let popup = null;
  /** Take it away. @returns {boolean} whether it was there */
  function close() {
    const was = Boolean(popup);
    popup?.remove();
    popup = null;
    return was;
  }

  /** What stands beside a drive's name in the pop-up. */
  function sideText(d) {
    if (d.problem === 'off') return d.how === 'network' ? 'Off' : 'Not connected';
    if (d.problem === 'old') return 'Needs the newest Jarvis';
    if (d.problem === 'room') {
      if (d.full) return `Full: ${size(d.freeBytes)} free`;
      const left = d.freeBytes - (d.promisedBytes || 0) - (d.needBytes || 0);
      return left > 0 ? `Too full: would leave ${size(left)}` : `Not enough space: ${size(d.freeBytes)} free`;
    }
    return `${size(d.freeBytes)} free`;
  }

  /** Said about a backup drive that may fail soon. */
  const warning = (d) => (d?.failing ? alertLine(`${d.how === 'network' ? `A drive in ${d.name}` : d.name} reports that it may fail soon. Backups there could be lost, so choose another drive if you can.`, 'st-bad') : null);

  /**
   * Choose the backup drive. @param {any[]} drives @param {string} current
   * @param {{ push: () => void, back: () => void }} layer the page's own way to open and close
   * @param {(id: string) => void} onPick
   */
  function choose(drives, current, layer, onPick) {
    close();
    popup = el('div', 'st-pop');
    popup.dataset.layer = '6';
    popup.addEventListener('click', (e) => { if (e.target === popup) layer.back(); });
    const box = el('section', 'st-box');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Choose backup drive');
    box.append(el('h3', 'notif-title', 'Choose backup drive'), el('div', 'panel-sub', 'Backups of every title go here.'));
    for (const [how, title] of [['direct', 'Connected to this computer'], ['network', 'Over your network']]) {
      const some = drives.filter((d) => d.how === how);
      if (some.length) box.append(el('div', 'st-sub', title));
      for (const d of some) {
        const b = button(d.id, d.problem === 'room' ? 'st-drive st-full' : 'st-drive', undefined, () => { layer.back(); onPick(d.id); });
        const name = el('span', 'st-name', d.name);
        if (d.failing) name.append(el('small', 'st-bad', 'May fail soon'));
        b.append(name, el('span', 'st-side', sideText(d)));
        b.disabled = ['off', 'old', 'room'].includes(d.problem);
        b.setAttribute('aria-pressed', String(d.id === current));
        box.append(b);
      }
    }
    const cancel = button('cancel', 'btn btn-ghost btn-sm st-cancel', 'Cancel', () => layer.back());
    if (!box.querySelector('.st-drive:enabled')) box.append(el('div', 'st-note', 'No drive can take backups right now.'));
    box.append(cancel);
    popup.append(box);
    document.body.append(popup);
    (box.querySelector('.st-drive[aria-pressed="true"]:enabled') || box.querySelector('.st-drive:enabled') || cancel).dataset.autofocus = '';
    layer.push();
  }

  /* ---- On a title ---- */

  /** The button, whether it can be pressed, and what stands below it. @returns {[string, boolean, string]} */
  function action(data, d) {
    if (d.problem === 'here') return [`Backed up to ${d.name}`, false, d.onlyCopy ? 'It is on no other drive, so this is the only copy.' : ''];
    if (d.on && data.all) return [`Backing up to ${d.name}`, false, progress(data, d)];
    const label = `Back up to ${d.name}`;
    if (d.problem === 'off') return [label, false, `${d.name} is not connected. ${d.how === 'network' ? 'Turn that computer on' : 'Plug it in'}, or change the backup drive.`];
    if (d.problem === 'old') return [label, false, `${d.name} needs the newest Jarvis first.`];
    if (d.problem === 'room') {
      const others = d.promisedBytes ? ` ${size(d.promisedBytes)} is promised to other backups and downloads.` : '';
      return [label, false, `${d.full ? `${d.name} is full.` : 'Not enough space for this.'} ${size(d.freeBytes)} is free, this needs ${size(d.needBytes)}, and ${size(d.keepBytes)} stays free.${others}`];
    }
    if (d.left) return [label, true, `What you finished goes there by itself. ${progress(data, d)}`];
    return [label, true, `${size(d.needBytes)} to copy, while nobody is watching.`];
  }

  /** How far a backup is, and what it waits for. */
  function progress(data, d) {
    const has = data.kind === 'tv' ? `${d.here} of ${data.total} episodes are there. ` : '';
    if (d.problem === 'off') return `${has}It goes on when that drive is back.`;
    if (d.problem === 'old') return `${has}It goes on when ${d.name} has the newest Jarvis.`;
    if (d.copying) return `${has}Copying "${d.copying}" now.`;
    if (d.full) return `${has}The drive is full. It goes on when there is room.`;
    if (d.busy) return `${has}The drive is catching up. It goes on by itself.`;
    if (d.sourceOff) return `${has}Waiting for ${d.sourceOff}, which has the rest and is off.`;
    if (d.failed) return `${has}The last copy failed (${d.failed}). It is tried again within an hour.`;
    if (d.problem === 'room') return `${has}There is no room for all of the rest.`;
    if (d.waiting) return `${has}Waiting until nobody is watching.`;
    return `${has}The next one starts within a minute.`;
  }

  function titleView(key, layer) {
    return (data, run, busy) => {
      const out = [el('div', 'panel-sub', data.title), el('div', 'st-head', 'Stored on')];
      for (const d of data.drives.filter((x) => x.here)) {
        const row = el('div', 'st-row');
        const count = data.kind === 'tv' ? `${d.here} of ${data.total} episodes` : '';
        row.append(el('span', '', d.name), el('span', '', [count, d.hereBytes ? `${size(d.hereBytes)}${d.totalBytes ? ` / ${size(d.totalBytes)}` : ''}` : ''].filter(Boolean).join(' · ')));
        out.push(row);
      }
      const pick = () => choose(
        // Another computer that has the title is where it is, not a place to back it up to.
        data.drives.filter((d) => d.how === 'direct' || !d.here || d.id === data.backupDrive),
        data.backupDrive, layer,
        (to) => run(async () => { await call('/backup-drive', { to }); return call(`/${key}`); }),
      );
      const main = data.drives.find((d) => d.id === data.backupDrive);
      const [text, can, note] = main ? action(data, main) : ['Choose backup drive', true, ''];
      const act = button('+', 'btn btn-accent st-act', text, () => { if (main) run(() => call(`/${key}`, { to: main.id, on: true })); else pick(); });
      off(act, busy || !can);
      act.dataset.autofocus = '';
      out.push(act, note ? el('div', 'st-note', note) : null, warning(main));
      const links = el('div', 'st-links');
      // Also one that was begun on another drive.
      for (const d of data.drives.filter((x) => x.on)) links.append(button(`stop-${d.id}`, 'st-link', d === main ? 'Stop' : `Stop backing up to ${d.name}`, () => run(() => call(`/${key}`, { to: d.id, on: false }))));
      if (main) links.append(button('change', 'st-link', 'Change backup drive', pick));
      out.push(links);
      return out;
    };
  }

  /* ---- In Settings ---- */

  function healthText(disk) {
    const parts = [disk.health === 'Healthy' ? 'Healthy' : `${disk.health}${disk.status ? `: ${disk.status}` : ''}`];
    if (disk.tempC !== undefined) parts.push(`${disk.tempC}°C`);
    if (disk.hoursOn !== undefined) parts.push(`${disk.hoursOn.toLocaleString()} hours on`);
    if (disk.badSectors !== undefined) parts.push(`${disk.badSectors} bad sectors`);
    if (disk.wornPercent !== undefined) parts.push(`${disk.wornPercent}% worn`);
    return parts.join(' · ');
  }
  function testText(d) {
    if (d.testing) return { waiting: 'Test: waiting for a copy to finish…', writing: 'Test: writing…', reading: 'Test: reading back…' }[d.testing];
    if (!d.test) return '';
    const when = new Date(d.test.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return d.test.ok ? `Test passed ${when} · writes ${d.test.writeMBs} MB/s${d.test.fromMemory ? '. Reading was not checked: the answer may have come from memory' : ` · reads ${d.test.readMBs} MB/s`}` : `Test FAILED ${when}: ${d.test.error}`;
  }

  function toggle(id, text, small, on, disabled, onClick) {
    const b = button(id, 'toggle-row', undefined, onClick);
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-checked', String(on));
    off(b, disabled);
    const words = el('span', '', text);
    words.append(el('small', '', small));
    b.append(words, el('span', on ? 'switch on' : 'switch'));
    return b;
  }

  function driveCard(d, health, run, busy) {
    const card = el('div', d.problem === 'off' ? 'st-card st-off' : 'st-card');
    const top = el('div', 'st-row');
    top.append(el('span', '', d.name), el('span', '', d.freeBytes === null ? sideText(d) : `${size(d.freeBytes)} free${d.totalBytes ? ` of ${size(d.totalBytes)}` : ''}`));
    card.append(top);
    if (d.freeBytes !== null && d.totalBytes) {
      const bar = el('div', d.problem === 'room' ? 'st-bar st-low' : 'st-bar');
      const used = el('div');
      used.style.width = `${Math.min(100, Math.max(0, 100 * (1 - d.freeBytes / d.totalBytes)))}%`;
      bar.append(used);
      card.append(bar);
    }
    const bottom = el('div', 'st-foot');
    const words = el('div', 'st-stats');
    // Many USB drives do not tell their health.
    if (health && !(health.external && health.health === 'Unknown')) words.append(el('div', health.health === 'Healthy' ? '' : 'st-bad', healthText(health)));
    if (testText(d)) words.append(el('div', d.test && !d.test.ok && !d.testing ? 'st-bad' : '', testText(d)));
    if (d.busy) words.append(el('div', '', 'Catching up with earlier copies'));
    if (d.how === 'network' && d.failing) words.append(el('div', 'st-bad', 'A drive in it may fail soon. See Jarvis on that computer.'));
    else if (d.how === 'network') words.append(el('div', '', d.problem === 'old' ? 'Needs the newest Jarvis to take backups' : 'Its health is in Jarvis on that computer'));
    else if (!words.childNodes.length) words.append(el('div', '', 'Reports no health itself. A test writes to it and checks what comes back.'));
    bottom.append(words);
    if (d.how === 'direct') {
      const test = button(`test-${d.id}`, 'btn btn-ghost btn-sm', d.testing ? 'Testing…' : 'Test', () => run(() => call('/test', { id: d.id })));
      test.setAttribute('aria-label', `Test ${d.name}`);
      off(test, busy || Boolean(d.testing) || d.problem === 'off');
      bottom.append(test);
    }
    card.append(bottom);
    return card;
  }

  function settingsView(layer) {
    return (data, run, busy) => {
      const main = data.drives.find((d) => d.id === data.backupDrive);
      const row = el('div', 'setting-row');
      const words = el('span', '', 'Backup drive');
      words.append(el('small', '', main ? main.name : 'None chosen yet'));
      const pick = button('pick', main ? 'btn btn-ghost btn-sm' : 'btn btn-white btn-sm', main ? 'Change' : 'Choose', () => choose(data.drives, data.backupDrive, layer,
        (to) => run(async () => { await call('/backup-drive', { to }); return call(''); })));
      pick.setAttribute('aria-label', main ? 'Change backup drive' : 'Choose backup drive');
      off(pick, busy);
      pick.dataset.autofocus = '';
      row.append(words, pick);
      const out = [row, warning(main), toggle('auto', 'Automatically back up media after you\'ve finished watching',
        main ? `To ${main.name}, from when you turn this on. Copied while nobody is watching.` : 'Choose a backup drive first.',
        data.auto, busy || !main, () => run(() => call('/options', { auto: !data.auto })))];
      if (data.canFreeUp) {
        // Only what goes to the external drive by itself is ever removed here.
        const can = data.auto && data.backupDrive === 'drive';
        out.push(toggle('free', 'Free up the internal drive after automatic backups', data.auto && !can ? 'Only when the external drive is the backup drive.' : 'Removes it there once the copy on the external drive is checked. That copy may then be the only one.',
          data.freeUp && can, busy || !can, () => run(() => call('/options', { freeUp: !data.freeUp }))));
      }
      if (data.copying || data.left) {
        out.push(el('div', 'st-note', [data.copying ? `Copying "${data.copying}" now.` : '', data.left ? `${data.left} left to back up (${size(data.leftBytes)})${!data.copying && data.waiting ? ', waiting until nobody is watching' : ''}.` : ''].filter(Boolean).join(' ')));
      }
      out.push(el('div', 'st-sub', 'Drives'));
      // With several disks of a kind nothing says which one holds the library.
      const only = (external) => {
        const some = data.disks.filter((disk) => Boolean(disk.external) === external);
        return some.length === 1 ? some[0] : null;
      };
      const health = { this: only(false), drive: only(true) };
      for (const d of data.drives) out.push(driveCard(d, health[d.id], run, busy));
      const shown = data.drives.map((d) => health[d.id]);
      for (const disk of data.disks.filter((x) => !shown.includes(x))) out.push(el('div', disk.health === 'Healthy' ? 'st-note' : 'st-note st-bad', `${disk.name}: ${healthText(disk)}`));
      return out;
    };
  }

  /** @param {HTMLElement} root @param {{ push: () => void, back: () => void }} layer */
  async function settings(root, layer) {
    const disks = (await fetch('/api/drives').then((r) => (r.ok ? r.json() : {}), () => ({}))).disks || [];
    const run = settingsView(layer);
    return live(root, () => call(''), (data, ...rest) => run({ ...data, disks }, ...rest));
  }

  // close() is for the page's Back.
  window.JarvisStorage = { load: (root, layer, key) => live(root, () => call(`/${key}`), titleView(key, layer)).then(() => { if (window.JarvisNav?.isTV && root.isConnected) window.JarvisNav.focusFirst(); }), settings, close };
})();
