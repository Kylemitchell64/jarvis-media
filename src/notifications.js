'use strict';

const fs = require('node:fs/promises');
const { readPatiently, saveFile } = require('./replaceFile');

const MAX_ITEMS = 200;
const MAX_MESSAGE_LENGTH = 500;
const MAX_SUMMARY_LENGTH = 80;
const SAVE_DELAY_MS = 250;

/**
 * @typedef {object} Notification
 * @property {number} id Increasing
 * @property {number} at epoch ms
 * @property {string} message
 * @property {string} [summary] a few words to read at a glance; the message then explains
 * @property {'info' | 'success' | 'warning'} level
 * @property {'all' | 'owner' | `user:${string}`} audience everyone, the owner, or one person (and the owner)
 */

/**
 * The notification feed shown under the bell in the site. Kept on this PC in
 * one JSON file: the newest 200 messages plus, per person, the id of the
 * newest one they have read.
 *
 * Callers use `send(message)`, the same shape the old push notifier had, so a
 * future push channel can be added behind it without touching them.
 *
 * @param {{ file: string, now?: () => number, logger?: import('./logger').Logger, trial?: boolean }} options
 */
function createNotifications({ file, now = Date.now, logger, trial = false }) {
  /** @type {{ items: Notification[], readUpTo: Record<string, number>, nextId: number } | null} */
  let state = null;
  /** @type {NodeJS.Timeout | null} */
  let saveTimer = null;
  /** @type {Promise<unknown>} */
  let writing = Promise.resolve();

  /** Read once: a second read that ended later would undo a change made in between. @type {Promise<unknown> | undefined} */
  let reading;
  async function load() {
    reading ??= read();
    await reading;
    return /** @type {{ items: Notification[], readUpTo: Record<string, number>, nextId: number }} */ (state);
  }

  async function read() {
    try {
      const parsed = JSON.parse(await readPatiently(file));
      state = {
        items: Array.isArray(parsed?.items) ? parsed.items : [],
        readUpTo: parsed?.readUpTo && typeof parsed.readUpTo === 'object' ? parsed.readUpTo : {},
        nextId: Number(parsed?.nextId) || 1,
      };
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') {
        logger?.warn('notifications file unreadable, starting empty', { error: String(err?.message || err) });
        await fs.rename(file, `${file}.corrupt-${now()}`).catch(() => undefined);
      }
      state = { items: [], readUpTo: {}, nextId: 1 };
    }
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flush();
    }, SAVE_DELAY_MS);
    saveTimer.unref?.();
  }

  async function flush() {
    if (!state) return;
    const snapshot = JSON.stringify(state);
    const write = async () => {
      await saveFile(file, snapshot);
    };
    writing = writing.then(write, write).catch((err) => logger?.warn('notifications save failed', { error: String(err?.message || err) }));
    await writing;
  }

  /** @param {import('./access').User} user @param {Notification} n */
  const visibleTo = (user, n) => n.audience === 'all' || user.role === 'owner' || n.audience === `user:${user.id}`;

  return {
    // A trial copy keeps and shows no notifications.
    enabled: !trial,

    /**
     * @param {string} message
     * @param {{ level?: Notification['level'], audience?: Notification['audience'], summary?: string }} [options]
     * @returns {Promise<boolean>}
     */
    async send(message, { level = 'info', audience = 'all', summary } = {}) {
      if (trial) return false;
      const s = await load();
      /** @type {Notification} */
      const item = { id: s.nextId++, at: now(), message: String(message).slice(0, MAX_MESSAGE_LENGTH), level, audience };
      if (summary) item.summary = String(summary).slice(0, MAX_SUMMARY_LENGTH);
      s.items = [...s.items, item].slice(-MAX_ITEMS);
      scheduleSave();
      return true;
    },

    /**
     * @param {import('./access').User} user
     * @param {number} [limit]
     */
    async list(user, limit = 50) {
      const s = await load();
      const readUpTo = s.readUpTo[user.id] || 0;
      const mine = s.items.filter((n) => visibleTo(user, n));
      return {
        unread: mine.filter((n) => n.id > readUpTo).length,
        items: mine.slice(-limit).reverse().map((n) => ({ ...n, read: n.id <= readUpTo })),
      };
    },

    /** @param {import('./access').User} user */
    async markAllRead(user) {
      const s = await load();
      const newest = s.items.length ? s.items[s.items.length - 1].id : 0;
      if ((s.readUpTo[user.id] || 0) < newest) {
        s.readUpTo[user.id] = newest;
        scheduleSave();
      }
      return { unread: 0 };
    },

    flush,

    /** Cancels a pending save and writes now; nothing is written after this resolves. */
    async close() {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = null;
      await flush();
    },
  };
}

module.exports = { createNotifications, MAX_ITEMS };
