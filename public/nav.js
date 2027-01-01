/**
 * Remote-control and keyboard navigation.
 *
 * Arrow keys move focus to the nearest focusable element that way (spatial
 * navigation), Enter or Space activates it: for a TV remote's D-pad, or a keyboard.
 *
 * The template steers it with attributes, not with code per page:
 *   data-nav-bar    a fixed bar (header, notice, tab bar): Up and Down reach it only when
 *                   nothing else lies that way; Down from "top" goes to the first item
 *   data-nav-row    a row or grid of cards: coming back returns to the card left
 *   data-nav-group  a section with its own side buttons
 *   data-nav-side   a side button (Clear, See all): Up and Down pass it by, and
 *                   Right from the end of the section's first row reaches it
 *   data-nav-message  a message with a button: the only layer while it has the focus,
 *                   and any arrow closes it, as Back does
 *
 * Exposes window.JarvisNav:
 *   isTV          true on a TV (the Jarvis TV app, a TV browser, or ?tv=1)
 *   focusFirst()  focus the first sensible element in the current layer
 *   bookmark()    note where focus is; the function it returns goes back there
 *   motion        'auto' when the person asks for reduced motion, else 'smooth'
 *   back          set by app.js; called by the TV app when Back is pressed
 */
(function () {
  // The skip link is for Tab only: arrow keys and the TV should not land on it.
  const FOCUSABLE = 'button, [tabindex="0"], input, select, summary, a[href]:not(.skip-link)';
  const TV_AGENT = /JarvisTV|Android TV|GoogleTV|Google TV|CrKey|BRAVIA|AFT[A-Z]|SMART-TV|Tizen|Web0S/i;
  /** Top edges this many pixels apart or less make one row. */
  const ROW_TOLERANCE = 40;
  /** One press scrolls the server log this many pixels. */
  const LOG_STEP = 120;
  const BAR = '[data-nav-bar]';
  const ROW = '[data-nav-row]';
  const GROUP = '[data-nav-group]';
  const SIDE = '[data-nav-side]';
  /** How hard a scroll is pulled to its target, per second. About a quarter second for one press. */
  const PULL = 18;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

  const params = new URLSearchParams(location.search);
  let tvFlag;
  try {
    if (params.has('tv')) sessionStorage.setItem('jarvis-tv', params.get('tv') === '0' ? '0' : '1');
    tvFlag = sessionStorage.getItem('jarvis-tv') === '1';
  } catch {
    tvFlag = params.get('tv') === '1'; // storage blocked: fall back to the URL alone
  }
  const isTV = tvFlag || TV_AGENT.test(navigator.userAgent);
  if (isTV) document.documentElement.classList.add('tv');

  /** The topmost open layer (sheet or dialog), or the whole page. */
  function scope() {
    const message = document.activeElement?.closest('[data-nav-message]');
    if (message) return message;
    let top = null;
    for (const layer of document.querySelectorAll('[data-layer]')) {
      if (!top || Number(layer.dataset.layer) >= Number(top.dataset.layer)) top = layer;
    }
    return top || document.body;
  }

  function candidates() {
    return [...scope().querySelectorAll(FOCUSABLE)].filter((el) => {
      // An inert box (the search box while it closes) cannot take focus.
      if (el.disabled || el.getAttribute('aria-hidden') === 'true' || el.closest('[inert]')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    });
  }

  // A held button asks for a new place many times a second. One motion per
  // scroller follows the newest target; a smooth scroll per press would keep
  // interrupting the last one, which shows as stutter and doubled posters.
  /** @type {Map<Element, Record<string, {at: number, speed: number, to: number, seen: number}>>} */
  const glides = new Map();
  let frame = 0;
  let then = 0;

  function glide(now) {
    const dt = then ? Math.min((now - then) / 1000, 0.05) : 1 / 60;
    then = now;
    const fade = Math.exp(-PULL * dt);
    for (const [box, axes] of glides) {
      for (const [key, g] of Object.entries(axes)) {
        // Something else scrolled it, or it is gone: let go.
        if (!box.isConnected || Math.abs(box[key] - g.seen) > 1) { delete axes[key]; continue; }
        // A critically damped spring: eases in and out, and keeps its speed when the target moves on.
        const off = g.at - g.to;
        const pull = (g.speed + PULL * off) * dt;
        g.at = g.to + (off + pull) * fade;
        g.speed = (g.speed - PULL * pull) * fade;
        const done = Math.abs(g.at - g.to) < 0.5 && Math.abs(g.speed) < 10;
        box[key] = done ? g.to : g.at;
        g.seen = box[key];
        if (done) delete axes[key];
      }
      if (!Object.keys(axes).length) glides.delete(box);
    }
    frame = glides.size ? requestAnimationFrame(glide) : 0;
    if (!frame) then = 0;
  }

  /** Bring an element to the middle of everything that scrolls around it. */
  function center(el) {
    // Off the TV the rows snap, and the browser's own scrolling handles that.
    if (!isTV || motion === 'auto') {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: motion });
      return;
    }
    const root = document.documentElement;
    const rect = el.getBoundingClientRect();
    /** What the inner scrollers will move it by, so the outer ones aim at where it will be. */
    const moved = { x: 0, y: 0 };
    for (let box = el.parentElement; box; box = box.parentElement) {
      if (box === document.body) continue;
      const style = getComputedStyle(box);
      const view = box === root ? { left: 0, top: 0, width: root.clientWidth, height: root.clientHeight } : box.getBoundingClientRect();
      for (const [axis, key, size, full, start, end, overflow] of [
        ['x', 'scrollLeft', 'width', 'scrollWidth', 'Left', 'Right', style.overflowX],
        ['y', 'scrollTop', 'height', 'scrollHeight', 'Top', 'Bottom', style.overflowY],
      ]) {
        const most = box[full] - (size === 'width' ? box.clientWidth : box.clientHeight);
        if (most <= 0 || (box !== root && !/auto|scroll/.test(overflow))) continue;
        const before = parseFloat(style[`scrollPadding${start}`]) || 0;
        const after = parseFloat(style[`scrollPadding${end}`]) || 0;
        const middle = view[start.toLowerCase()] + before + (view[size] - before - after) / 2;
        const from = box[key];
        const to = Math.round(Math.min(most, Math.max(0, from + rect[start.toLowerCase()] - moved[axis] + rect[size] / 2 - middle)));
        moved[axis] += to - from;
        const axes = glides.get(box) || {};
        const g = axes[key];
        if (g) g.to = to;
        else if (to !== Math.round(from)) axes[key] = { at: from, speed: 0, to, seen: from };
        if (Object.keys(axes).length) glides.set(box, axes);
      }
      if (style.position === 'fixed') break; // a sheet: the page under it stays
    }
    if (glides.size && !frame) frame = requestAnimationFrame(glide);
  }

  function focus(el) {
    el.focus({ preventScroll: true });
    if (!el.closest(BAR)) center(el);
  }

  /** A side button steps aside only while its section has something else to land on. */
  function isSide(el, all) {
    if (!el.matches(SIDE)) return false;
    const group = el.closest(GROUP);
    return Boolean(group) && all.some((other) => !other.matches(SIDE) && group.contains(other));
  }

  /** The first thing on the page itself, in reading order. */
  const firstItem = (all) => all.find((el) => !el.closest(BAR) && !isSide(el, all));

  // Each row's last card, and its cards then.
  /** @type {WeakMap<Element, {card: Element, cards: Element[]}>} */
  const memory = new WeakMap();
  /** The card an element is, or sits in: the outermost focusable within its row. */
  function cardOf(el) {
    const row = el.closest(ROW);
    let card = el;
    for (let up = el.parentElement; row && up && up !== row; up = up.parentElement) if (up.matches(FOCUSABLE)) card = up;
    return card;
  }
  const cardsIn = (row) => [...row.querySelectorAll(FOCUSABLE)].filter((el) => cardOf(el) === el);

  function note(el) {
    const row = el.closest(ROW);
    if (row) memory.set(row, { card: cardOf(el), cards: cardsIn(row) });
  }

  /** The card to enter a row on: the one left there, unless the row has changed since. */
  function entry(pick, all) {
    const row = pick.closest(ROW);
    const was = row && memory.get(row);
    if (!was || !all.includes(was.card)) return pick;
    const cards = cardsIn(row);
    if (cards.length !== was.cards.length || cards.some((card, i) => card !== was.cards[i])) return pick;
    // A grid has several lines: do not jump past the one being entered.
    return Math.abs(was.card.getBoundingClientRect().top - cardOf(pick).getBoundingClientRect().top) <= ROW_TOLERANCE ? was.card : pick;
  }

  function goTo(el) {
    focus(el);
    note(el);
    return true;
  }

  function focusFirst() {
    const all = candidates();
    const preferred = [...scope().querySelectorAll('[data-autofocus]')].find((el) => all.includes(el));
    // Prefer real content over the header and over a sheet's close button. A text box is
    // only focused when marked: focusing one opens the on-screen keyboard on a phone.
    const inContent = firstItem(all.filter((el) => !el.classList.contains('detail-close') && !el.matches('input, select, textarea')));
    const target = preferred || inContent || all[0];
    // On a phone, focusing a sheet must not scroll the page under it.
    if (target && isTV) focus(target);
    else if (target) target.focus({ preventScroll: true });
  }

  // Where focus was last, and what it was inside. A button that disables itself
  // or a row that is removed drops focus to the page without a word.
  let trail = [];
  /** Where it was on the screen. @type {DOMRect | null} */
  let place = null;
  /** What focus was taken from, while it waits beside it. */
  let left = null;
  document.addEventListener('focusin', (event) => {
    // A TV's browser jumps to the top of the page, under an open sheet, when focus is lost.
    if (isTV && trail[0] && !scope().contains(event.target) && scope().contains(trail[0])) {
      setTimeout(keep);
      return;
    }
    left = null;
    trail = [];
    for (let el = event.target; el && el !== document.body; el = el.parentElement) trail.push(el);
    if (event.target !== document.body) note(event.target);
  });

  /**
   * Where focus is now, to come back to when a sheet closes. If that element is
   * gone by then, its card takes it, or the card now at that place in the row.
   * @returns {() => void}
   */
  function bookmark() {
    const el = /** @type {HTMLElement | null} */ (document.activeElement);
    const row = el?.closest(ROW);
    const card = el && cardOf(el);
    const at = row ? cardsIn(row).indexOf(card) : -1;
    return () => {
      let to = [el, card].find((n) => n && n !== document.body && n.isConnected) || null;
      if (!to && at >= 0 && row.isConnected) {
        const cards = cardsIn(row);
        to = /** @type {HTMLElement} */ (cards[Math.min(at, cards.length - 1)]) || null;
      }
      if (!to) { if (isTV) focusFirst(); return; }
      to.focus({ preventScroll: true });
      const box = to.getBoundingClientRect();
      // If this card goes, keep() measures from it.
      place = box;
      if (isTV && !to.closest(BAR) && (box.bottom <= 0 || box.top >= window.innerHeight)) center(to);
    };
  }

  /** The place focus was lost from: the element itself, or what is left around it. */
  function lostPlace() {
    const el = trail.find((n) => n.isConnected);
    if (!el || !scope().contains(el) || el.querySelector('.header')) return null;
    return el.getBoundingClientRect().height > 0 ? el : null;
  }

  /** On a TV focus is never nowhere: it goes beside what was switched off or removed, and back once that can be used again. */
  function keep() {
    const now = document.activeElement;
    const was = left || trail[0];
    const lost = !now || now === document.body || now.disabled || !scope().contains(now);
    if (!was || (!lost && !left)) return;
    const all = candidates();
    if (all.includes(was)) { focus(was); return; }
    if (!lost) return;
    let near = [];
    for (let el = lostPlace() || scope(); el && !near.length; el = el.parentElement) near = all.filter((c) => el.contains(c));
    const far = (/** @type {Element} */ el) => {
      const r = el.getBoundingClientRect();
      return place ? Math.hypot(r.left + r.width / 2 - place.left - place.width / 2, r.top + r.height / 2 - place.top - place.height / 2) : 0;
    };
    const next = near.sort((a, b) => far(a) - far(b))[0];
    if (!next) return;
    focus(next);
    left = was;
  }
  if (isTV) {
    let waiting = 0;
    new MutationObserver(() => {
      cancelAnimationFrame(waiting);
      waiting = requestAnimationFrame(keep);
    }).observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ['disabled'] });
  }

  /**
   * @param {'up' | 'down' | 'left' | 'right'} direction
   * @returns {boolean} whether focus moved
   */
  function move(direction) {
    const all = candidates();
    let current = document.activeElement;
    if (!current || current === document.body || !all.includes(current)) {
      current = lostPlace();
      const inside = current !== trail[0] && all.find((el) => current?.contains(el));
      if (inside) focus(inside);
      else if (!current) focusFirst();
      if (inside || !current) return true;
    }
    const from = current.getBoundingClientRect();
    const horizontal = direction === 'left' || direction === 'right';
    const sign = direction === 'right' || direction === 'down' ? 1 : -1;
    const fromCenter = { x: from.left + from.width / 2, y: from.top + from.height / 2 };

    note(current);
    const inBar = current.closest(BAR);

    if (!horizontal) {
      if (inBar?.dataset.navBar === 'top' && direction === 'down') {
        const first = firstItem(all);
        if (first) return goTo(first);
      }
      // Up/down go to the nearest row first, then to the item in it closest
      // to where focus is. Scoring every item at once used to skip a short row
      // (My List with one poster at the far left) for a fuller row below it.
      let ahead = all.filter((el) => {
        if (el === current || isSide(el, all)) return false;
        const r = el.getBoundingClientRect();
        return (r.top + r.height / 2 - fromCenter.y) * sign > 1;
      });
      // A fixed bar lies over rows that are still scrolling past it, so it comes last.
      const content = ahead.filter((el) => !el.closest(BAR));
      if (!inBar && content.length) ahead = content;
      if (!ahead.length) return false;
      const gap = (/** @type {DOMRect} */ r) => Math.max(0, sign > 0 ? r.top - from.bottom : from.top - r.bottom);
      const gaps = ahead.map((el) => gap(el.getBoundingClientRect()));
      const nearest = Math.min(...gaps);
      // One line never spans two bars: a header button is not beside the notice under it.
      const bar = ahead[gaps.indexOf(nearest)].closest(BAR);
      let pick = null;
      let pickDistance = Infinity;
      for (const el of ahead) {
        const r = el.getBoundingClientRect();
        if (el.closest(BAR) !== bar || gap(r) > nearest + ROW_TOLERANCE) continue;
        const distance = Math.abs(r.left + r.width / 2 - fromCenter.x);
        if (distance < pickDistance) {
          pickDistance = distance;
          pick = el;
        }
      }
      if (!pick) return false;
      const row = pick.closest(ROW);
      return goTo(row && row !== current.closest(ROW) ? entry(pick, all) : pick);
    }

    // Left/right: the nearest item in the same row; never jump to another row.
    let best = null;
    let bestDistance = Infinity;
    for (const el of all) {
      if (el === current) continue;
      const rect = el.getBoundingClientRect();
      const distance = (rect.left + rect.width / 2 - fromCenter.x) * sign;
      if (distance <= 1) continue; // not in that direction
      if (!(rect.top < from.bottom && rect.bottom > from.top)) continue; // another row
      if (distance < bestDistance) {
        bestDistance = distance;
        best = el;
      }
    }
    if (best) return goTo(best);
    return sideways(current, direction, all);
  }

  /** Right past the end of a section's first row reaches its side button, and Left goes back. */
  function sideways(current, direction, all) {
    const leaving = direction === 'left' && isSide(current, all);
    if (!leaving && (direction !== 'right' || isSide(current, all))) return false;
    for (let group = current.closest(GROUP); group; group = group.parentElement?.closest(GROUP)) {
      const inside = all.filter((el) => group.contains(el));
      const side = inside.find((el) => el.matches(SIDE) && el.closest(GROUP) === group);
      if (!side) continue;
      const main = inside.filter((el) => !el.matches(SIDE));
      if (!main.length) return false;
      const top = Math.min(...main.map((el) => el.getBoundingClientRect().top));
      const line = main.filter((el) => el.getBoundingClientRect().top <= top + ROW_TOLERANCE);
      if (leaving) return goTo(entry(line[line.length - 1], all));
      return line.includes(current) ? goTo(side) : false;
    }
    return false;
  }

  // Holding a title ([data-hold]) asks what to do with it: a long press of OK or
  // of a finger, a right click or the menu key. A press opens on release.
  const HOLD_MS = 500;
  /** A finger that moved this far is scrolling, not holding. */
  const HOLD_MOVE_PX = 10;
  let holdTimer = 0;
  /** The title held by OK or Space, until the menu opens for it. @type {HTMLElement | null} */
  let pressed = null;
  /** OK or Space has not been let go: its repeats must not press what the menu focused. */
  let keyDown = false;
  /** @type {{ x: number, y: number } | null} */
  let finger = null;
  /** The click that ends a long press is not a second press. */
  let swallow = false;
  const stopHold = () => { clearTimeout(holdTimer); pressed = null; };
  const hold = (/** @type {Element} */ el) => el.dispatchEvent(new CustomEvent('jarvis-hold', { bubbles: true }));
  const held = (/** @type {any} */ event) => event.target.closest?.('[data-hold]');
  const isPress = (/** @type {KeyboardEvent} */ event) => event.key === 'Enter' || event.key === ' ';

  document.addEventListener('keyup', (event) => {
    if (!keyDown || !isPress(event)) return;
    event.preventDefault();
    const el = pressed;
    keyDown = false;
    stopHold();
    if (el && el === document.activeElement) el.click();
  });
  document.addEventListener('pointerdown', (event) => {
    swallow = false;
    const el = event.pointerType === 'touch' && held(event);
    if (!el) return;
    stopHold();
    finger = { x: event.clientX, y: event.clientY };
    holdTimer = setTimeout(() => { swallow = true; hold(el); }, HOLD_MS);
  });
  document.addEventListener('pointermove', (event) => {
    if (finger && Math.hypot(event.clientX - finger.x, event.clientY - finger.y) > HOLD_MOVE_PX) stopHold();
  });
  for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => { if (finger) { finger = null; stopHold(); } });
  // A right click, the menu key, and a touch screen's own long press.
  document.addEventListener('contextmenu', (event) => {
    const el = held(event);
    // The menu may already be under the finger: no browser menu over it either.
    if (!el) { if (/** @type {Element} */ (event.target).closest?.('.hold-menu')) event.preventDefault(); return; }
    event.preventDefault();
    if (finger) swallow = true;
    stopHold();
    hold(el);
  });
  document.addEventListener('click', (event) => {
    if (!swallow || !event.detail) return; // not from a pointer
    swallow = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  const ARROWS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

  document.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const el = document.activeElement;
    left = null;
    document.documentElement.classList.toggle('held', event.repeat);
    if (el && el === trail[0]) place = el.getBoundingClientRect();
    const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
    const direction = ARROWS[event.key];

    if (el?.closest('[data-nav-message]') && (direction || (event.repeat && isPress(event)))) {
      event.preventDefault();
      if (direction) window.JarvisNav.back?.();
      return;
    }

    if (isPress(event)) {
      if (event.repeat && keyDown) { event.preventDefault(); return; }
      stopHold();
      keyDown = Boolean(el?.matches('[data-hold]'));
      if (keyDown) {
        event.preventDefault();
        pressed = /** @type {HTMLElement} */ (el);
        holdTimer = setTimeout(() => { pressed = null; hold(/** @type {Element} */ (el)); }, HOLD_MS);
        return;
      }
    }

    if (direction) {
      stopHold();
      // In a text box, left and right move the caret; a select keeps up and down.
      if (typing && (direction === 'left' || direction === 'right')) return;
      if (el && el.tagName === 'SELECT' && (direction === 'up' || direction === 'down')) return;
      // The server log scrolls to its end before focus moves on.
      const step = direction === 'down' ? LOG_STEP : direction === 'up' ? -LOG_STEP : 0;
      if (step && el && el.matches('.log-view')) {
        const at = el.scrollTop;
        el.scrollTop += step;
        if (el.scrollTop !== at) { event.preventDefault(); return; }
      }
      if (move(direction)) event.preventDefault();
      return;
    }

    // Cards and rows are divs with role="button": Space and Enter open them as they would a button.
    if ((event.key === 'Enter' || event.key === ' ') && el && el.matches('[role="button"][tabindex="0"]')) {
      event.preventDefault();
      el.click();
      return;
    }

    if ((event.key === 'Escape' || event.key === 'GoBack' || event.key === 'BrowserBack') && window.JarvisNav.back) {
      if (window.JarvisNav.back()) event.preventDefault();
    }
  });

  window.JarvisNav = { isTV, focusFirst, bookmark, move, motion, back: null };
})();
