/* Settings, Last 7 days: three small line charts on one week, and the same
   numbers as a table. Loaded when the owner opens it. No chart library. */
(function () {
  'use strict';

  const HOUR = 3600000;
  const HOURS = 168;
  const SVG = 'http://www.w3.org/2000/svg';

  /** One line per unbroken stretch: an hour that was not measured leaves a gap. */
  function linePath(hours, start, value, top) {
    let d = '';
    let last = null;
    for (const h of hours) {
      const x = (h.at - start) / HOUR;
      const y = (100 - (100 * Math.min(value(h), top)) / top).toFixed(1);
      // A lone hour is drawn as a dot: "h0" with round ends.
      d += last !== null && h.at - last === HOUR ? `L${x} ${y}` : `M${x} ${y}h0`;
      last = h.at;
    }
    return d;
  }

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  const day = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'short' });
  const moment = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: 'numeric' });

  function chart({ title, hours, start, value, top, say, tell, name }) {
    const box = el('figure', 'week-chart');
    const head = el('figcaption', 'week-head');
    const latest = hours[hours.length - 1];
    const resting = `Now ${say(latest)}`;
    const readout = el('span', '', resting);
    head.append(el('strong', '', title), readout);

    const plot = el('div', 'week-plot');
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${HOURS - 1} 100`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `${title}, last 7 days. ${resting}. ${name}`);
    for (const y of [0, 100]) {
      const grid = document.createElementNS(SVG, 'path');
      grid.setAttribute('class', 'week-grid');
      grid.setAttribute('d', `M0 ${y}H${HOURS - 1}`);
      svg.append(grid);
    }
    const line = document.createElementNS(SVG, 'path');
    line.setAttribute('class', 'week-line');
    line.setAttribute('d', linePath(hours, start, value, top));
    svg.append(line);
    const cross = el('div', 'week-cross');
    cross.hidden = true;
    plot.append(svg, cross);

    plot.addEventListener('pointermove', (e) => {
      const r = plot.getBoundingClientRect();
      const at = start + ((e.clientX - r.left) / r.width) * (HOURS - 1) * HOUR;
      const h = hours.reduce((best, x) => (Math.abs(x.at - at) < Math.abs(best.at - at) ? x : best));
      cross.hidden = false;
      cross.style.left = `${(100 * (h.at - start)) / HOUR / (HOURS - 1)}%`;
      readout.textContent = `${moment(h.at)}: ${tell(h)}`;
    });
    plot.addEventListener('pointerleave', () => { cross.hidden = true; readout.textContent = resting; });
    box.append(head, plot);
    return box;
  }

  /** The same week in numbers, a row a day. */
  function table(hours) {
    const days = new Map();
    for (const h of hours) {
      const key = new Date(h.at).toDateString();
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(h);
    }
    const t = el('table', 'week-table');
    const row = (cells, tag) => {
      const tr = el('tr');
      tr.append(...cells.map((c) => el(tag, '', c)));
      return tr;
    };
    t.append(row(['Day', 'Busiest', 'Memory, highest', 'Free, lowest'], 'th'));
    for (const list of [...days.values()].reverse()) {
      t.append(row([
        day(list[0].at),
        `${Math.round(Math.max(...list.map((h) => h.cpuMax)))}%`,
        `${Math.max(...list.map((h) => h.memGB)).toFixed(1)} GB`,
        `${Math.min(...list.map((h) => h.freeGB)).toFixed(0)} GB`,
      ], 'td'));
    }
    return t;
  }

  /** @param {HTMLElement} root @param {{ hours: any[], memoryTotalGB: number, diskTotalGB: number }} data */
  function draw(root, data) {
    root.replaceChildren();
    const { hours, memoryTotalGB, diskTotalGB } = data;
    if (!hours.length) {
      root.append(el('div', 'panel-sub', 'Nothing measured yet. The first hour shows up within a few minutes.'));
      return;
    }
    const end = Math.max(Date.now() - (Date.now() % HOUR), hours[hours.length - 1].at);
    const start = end - (HOURS - 1) * HOUR;
    const shown = hours.filter((h) => h.at >= start);
    if (!shown.length) {
      root.append(el('div', 'panel-sub', 'Nothing measured in the last 7 days.'));
      return;
    }
    const most = (value) => Math.max(...shown.map(value));
    root.append(
      chart({ title: 'Processor', hours: shown, start, top: 100, value: (h) => h.cpu, say: (h) => `${Math.round(h.cpu)}%`,
        tell: (h) => `${Math.round(h.cpu)}%, busiest minute ${Math.round(h.cpuMax)}%`, name: `Highest hour ${Math.round(most((h) => h.cpu))}%` }),
      chart({ title: 'Memory used', hours: shown, start, top: memoryTotalGB, value: (h) => h.memGB, say: (h) => `${h.memGB} of ${memoryTotalGB} GB`,
        tell: (h) => `${h.memGB} GB`, name: `Highest ${most((h) => h.memGB)} GB` }),
      chart({ title: 'Free space', hours: shown, start, top: diskTotalGB, value: (h) => h.freeGB, say: (h) => `${Math.round(h.freeGB)} of ${Math.round(diskTotalGB)} GB`,
        tell: (h) => `${h.freeGB} GB`, name: `Lowest ${Math.min(...shown.map((h) => h.freeGB))} GB` }),
    );
    const days = el('div', 'week-days');
    for (let i = 0; i < 7; i++) days.append(el('span', '', day(start + i * 24 * HOUR)));
    const more = el('details', 'week-more');
    more.append(el('summary', '', 'Each day in numbers'), table(shown));
    root.append(days, more);
  }

  window.JarvisHistory = { draw, linePath };
})();
