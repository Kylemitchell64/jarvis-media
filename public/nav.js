/**
 * Remote-control and keyboard navigation.
 *
 * Arrow keys move focus to the nearest focusable element in that direction
 * (spatial navigation), Enter or Space activates it. This is what makes the site usable
 * with a TV remote's D-pad; it also works with a keyboard on a computer.
 *
 * Exposes window.JarvisNav:
 *   isTV          true on a TV (the Jarvis TV app, a TV browser, or ?tv=1)
 *   focusFirst()  focus the first sensible element in the current layer
 *   motion        'auto' when the person asks for reduced motion, else 'smooth'
 *   back          set by app.js; called by the TV app when Back is pressed
 */
(function () {
  // The skip link is for Tab only: arrow keys and the TV should not land on it.
  const FOCUSABLE = 'button, [tabindex="0"], input, select, summary, a[href]:not(.skip-link)';
  const TV_AGENT = /JarvisTV|Android TV|GoogleTV|Google TV|CrKey|BRAVIA|AFT[A-Z]|SMART-TV|Tizen|Web0S/i;
  /** Items whose top edges are within this many pixels count as one row. */
  const ROW_TOLERANCE = 40;
  /** How far one press scrolls the server log, in pixels. */
  const LOG_STEP = 120;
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

  function focus(el) {
    el.focus({ preventScroll: true });
    if (!el.closest('.header, .tabbar')) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: motion });
    }
  }

  function focusFirst() {
    const all = candidates();
    const preferred = [...scope().querySelectorAll('[data-autofocus]')].find((el) => all.includes(el));
    // Prefer real content over the header and over a sheet's close button. A text box is
    // only focused when marked: focusing one opens the on-screen keyboard on a phone.
    const inContent = all.find((el) => !el.closest('.header, .tabbar') && !el.classList.contains('detail-close') && !el.matches('input, select, textarea'));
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
  });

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

    if (!horizontal) {
      // Up/down go to the nearest row first, then to the item in it closest
      // to where focus is. Scoring every item at once used to skip a short row
      // (My List with one poster at the far left) for a fuller row below it.
      const ahead = all.filter((el) => {
        if (el === current) return false;
        const r = el.getBoundingClientRect();
        return (r.top + r.height / 2 - fromCenter.y) * sign > 1;
      });
      if (!ahead.length) return false;
      const gap = (/** @type {DOMRect} */ r) => Math.max(0, sign > 0 ? r.top - from.bottom : from.top - r.bottom);
      const nearest = Math.min(...ahead.map((el) => gap(el.getBoundingClientRect())));
      let pick = null;
      let pickDistance = Infinity;
      for (const el of ahead) {
        const r = el.getBoundingClientRect();
        if (gap(r) > nearest + ROW_TOLERANCE) continue;
        const distance = Math.abs(r.left + r.width / 2 - fromCenter.x);
        if (distance < pickDistance) {
          pickDistance = distance;
          pick = el;
        }
      }
      if (!pick) return false;
      focus(pick);
      return true;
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
    if (!best) return false;
    focus(best);
    return true;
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
    if (el && el === trail[0]) place = el.getBoundingClientRect();
    const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
    const direction = ARROWS[event.key];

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

  window.JarvisNav = { isTV, focusFirst, move, motion, back: null };
})();
