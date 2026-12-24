'use strict';

/**
 * Alerts with a state. A rule (alertRules.js) says what is wrong right now;
 * this decides when that is worth telling somebody:
 *
 *   waiting   wrong, but not for long enough yet. Nothing is sent.
 *   firing    sent once, and again only if the rule asks to be repeated.
 *   fixed     fine again for a few minutes: sent, with how long it lasted.
 *
 * A rule that cannot look (it throws) is neither right nor wrong: its alerts
 * stay as they were, and after a while that becomes an alert of its own. A
 * check that stopped looking would otherwise pass for good news.
 */

const fs = require('node:fs/promises');
const { saveFile } = require('./replaceFile');

const MINUTE_MS = 60 * 1000;
const TICK_MS = MINUTE_MS;
const FIRST_TICK_MS = 30 * 1000;
/** Fine for this long before "fixed" is sent, so a value on the edge does not flap. */
const CLEAR_MS = 5 * MINUTE_MS;
/** A rule that could not look for this long is reported. */
const BLIND_MS = 60 * MINUTE_MS;
/** After a gap this long (asleep, switched off) the waiting starts again: nobody was looking. */
const GAP_MS = 5 * MINUTE_MS;
/** Longer than any check takes, its own retries included. */
const READ_MS = 2 * MINUTE_MS;

/**
 * @typedef {object} Problem
 * @property {string} key which one, within the rule: a drive, a service, a computer
 * @property {string} summary what is wrong, in a few words, naming the thing
 * @property {string} description what was measured
 * @property {string} [todo] what the owner can do about it
 * @property {'info' | 'warning'} [level] info for what may well be intended (warning)
 * @property {string} [back] what to call it when it is over ("Fixed: <summary>")
 * @property {string} [from] the other computer that reported it
 *
 * @typedef {object} Rule
 * @property {string} id
 * @property {string} name what it looks at, for the list of checks
 * @property {number} [everyMs] how often to look (each minute)
 * @property {number} [forMs] wrong for this long before it is sent (at once)
 * @property {number} [repeatMs] send again while it lasts (never)
 * @property {number} [clearMs] fine for this long before it counts as fixed (5 minutes)
 * @property {(key: string) => boolean} [forget] this is no longer watched: drop it without calling it fixed
 * @property {() => Promise<{ problems: Problem[], unsure?: string[] }>} read
 *   what is wrong now. `unsure` lists starts of keys it could not look at.
 *   Throws when it could not look at all
 *
 * @typedef {Problem & { rule: string, since: number, firedAt: number | null, sentAt: number, clearSince: number | null }} Alert
 */

/** @param {number} ms */
function lasted(ms) {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  return `${Math.round(hours / 24)} days`;
}

/**
 * A check without an answer counts as one that failed: all of them are waited
 * for, so it would stop every other alert too.
 * @template T @param {Promise<T>} reading @returns {Promise<T>}
 */
function inTime(reading) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in time')), READ_MS); });
  return /** @type {Promise<T>} */ (Promise.race([reading, late])).finally(() => clearTimeout(timer));
}

/**
 * @param {object} deps
 * @param {Rule[]} deps.rules
 * @param {{ send: (message: string, options?: { level?: 'info' | 'success' | 'warning', audience?: 'all' | 'owner', summary?: string }) => Promise<boolean> }} deps.notifier
 * @param {string} deps.file where open alerts are kept, so a restart neither repeats nor forgets one
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 */
function createAlerts({ rules, notifier, file, logger, now = Date.now }) {
  /** @type {Map<string, Alert>} */
  const open = new Map();
  /** @type {Map<string, { lookedAt: number, okAt: number | null, blindSince: number | null }>} */
  const checks = new Map();
  let loaded = false;
  let lastTickAt = 0;
  let saved = '';
  /** @type {Promise<void> | null} */
  let running = null;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      for (const [id, a] of Object.entries(data?.open || {})) {
        if (a && typeof a.summary === 'string' && Number.isFinite(a.since)) open.set(id, a);
      }
      lastTickAt = Number(data?.lastTickAt) || 0;
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') logger.warn('open alerts could not be read, starting again', { error: String(err?.message || err) });
    }
  }

  async function save() {
    const text = JSON.stringify(Object.fromEntries(open));
    if (text === saved) return;
    try {
      await saveFile(file, JSON.stringify({ lastTickAt, open: Object.fromEntries(open) }));
      saved = text;
    } catch (/** @type {any} */ err) {
      logger.warn('open alerts could not be saved', { error: String(err?.message || err) });
    }
  }

  /** @param {Alert} a */
  const tell = (a) => notifier.send([a.description, a.todo].filter(Boolean).join(' '), { level: a.level || 'warning', audience: 'owner', summary: a.summary });

  /** @param {string} rule @param {Problem} problem @param {number} forMs @param {number} [repeatMs] */
  async function wrong(rule, problem, forMs, repeatMs) {
    const id = `${rule}:${problem.key}`;
    const at = now();
    const known = open.get(id);
    /** @type {Alert} */
    const a = { ...problem, rule, since: known?.since ?? at, firedAt: known?.firedAt ?? null, sentAt: known?.sentAt ?? 0, clearSince: null };
    open.set(id, a);
    const due = a.firedAt === null ? at - a.since >= forMs : Boolean(repeatMs) && at - a.sentAt >= Number(repeatMs);
    if (!due) return;
    a.firedAt ??= at;
    a.sentAt = at;
    await tell(a);
  }

  /** @param {string} id @param {Alert} a @param {number} [clearMs] */
  async function right(id, a, clearMs = CLEAR_MS) {
    if (a.firedAt === null) {
      open.delete(id);
      return;
    }
    a.clearSince ??= now();
    if (now() - a.clearSince < clearMs) return;
    open.delete(id);
    const over = a.back || `Fixed: ${a.summary}`;
    await notifier.send(`${over}. It lasted ${lasted(a.clearSince - a.since)}.`, { level: 'success', audience: 'owner', summary: over });
  }

  /** @param {Rule} rule */
  async function look(rule) {
    const at = now();
    const seenBy = checks.get(rule.id) || { lookedAt: -Infinity, okAt: null, blindSince: null };
    if (at - seenBy.lookedAt < (rule.everyMs || 0)) return;
    checks.set(rule.id, seenBy);
    seenBy.lookedAt = at;
    const blind = { key: rule.id, summary: `A check has stopped working: ${rule.name}`, description: `Jarvis has not been able to check this for an hour: ${rule.name}. A problem there would go unnoticed.`, todo: 'The server log in Settings says why.' };
    let found;
    try {
      found = await inTime(rule.read());
    } catch (/** @type {any} */ err) {
      seenBy.blindSince ??= at;
      logger.warn('an alert check could not look', { check: rule.id, error: String(err?.message || err) });
      await wrong('blind', blind, BLIND_MS);
      return;
    }
    seenBy.okAt = at;
    seenBy.blindSince = null;
    const wasBlind = open.get(`blind:${rule.id}`);
    if (wasBlind) await right(`blind:${rule.id}`, wasBlind);

    const seen = new Set(found.problems.map((p) => `${rule.id}:${p.key}`));
    for (const p of found.problems) await wrong(rule.id, p, rule.forMs || 0, rule.repeatMs);
    const unsure = (found.unsure || []).map((start) => `${rule.id}:${start}`);
    for (const [id, a] of open) {
      if (a.rule !== rule.id || seen.has(id)) continue;
      if (rule.forget?.(a.key)) {
        open.delete(id);
        continue;
      }
      if (unsure.some((start) => id.startsWith(start))) continue;
      await right(id, a, rule.clearMs);
    }
  }

  async function tick() {
    await load();
    if (now() - lastTickAt > GAP_MS) {
      for (const [id, a] of open) {
        if (a.firedAt === null) open.delete(id);
        else a.clearSince = null;
      }
    }
    lastTickAt = now();
    // An alert of a rule that no longer exists would stay open for good.
    const ids = new Set(rules.map((r) => r.id));
    for (const [id, a] of open) if (!ids.has(a.rule === 'blind' ? a.key : a.rule)) open.delete(id);
    // Side by side: one slow check does not hold up the others.
    await Promise.all(rules.map((rule) => look(rule).catch((err) => logger.warn('an alert could not be handled', { check: rule.id, error: String(err?.message || err) }))));
    await save();
  }

  /** Never two at once: a slow round is joined, not repeated. */
  function check() {
    running ??= tick().finally(() => { running = null; });
    return running;
  }

  return {
    check,

    /** What is firing now, newest first, and when each check last looked. */
    async report() {
      await load();
      return {
        alerts: [...open.values()].filter((a) => a.firedAt !== null).sort((a, b) => b.since - a.since)
          .map(({ rule, key, summary, description, todo, level, from, since }) => ({ id: `${rule}:${key}`, summary, description, todo: todo || '', level: level || 'warning', from: from || '', since })),
        checks: rules.map((r) => {
          const c = checks.get(r.id);
          return { name: r.name, okAt: c?.okAt ?? null, working: !c?.blindSince };
        }),
      };
    },

    start() {
      timers.push(setTimeout(check, FIRST_TICK_MS), setInterval(check, TICK_MS));
      for (const t of timers) t.unref?.();
    },
    stop() { for (const t of timers) clearTimeout(t); timers.length = 0; },
  };
}

module.exports = { createAlerts, lasted, CLEAR_MS, BLIND_MS };
