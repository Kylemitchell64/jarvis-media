'use strict';

const crypto = require('node:crypto');

const DEFAULT_MAX_FAILS = 5;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
/** Wrong guesses allowed across all devices per window, so many devices cannot speed guessing up much. */
const GLOBAL_FAIL_FACTOR = 4;

/** @param {string} value */
const digest = (value) => crypto.createHash('sha256').update(value).digest();

/**
 * Checks the delete PIN. Each device is locked out after 5 wrong guesses in 15
 * minutes, so one device guessing cannot lock deleting for everyone; across
 * all devices at most 20 wrong guesses per 15 minutes are allowed, so a
 * 4-digit PIN still takes days to guess.
 */
class PinGuard {
  /**
   * @param {{ pin: string, maxFails?: number, windowMs?: number, now?: () => number }} options
   */
  constructor({ pin, maxFails = DEFAULT_MAX_FAILS, windowMs = DEFAULT_WINDOW_MS, now = Date.now }) {
    this.pinDigest = pin ? digest(pin) : null;
    this.maxFails = maxFails;
    this.windowMs = windowMs;
    this.now = now;
    /** Wrong-guess times per device. @type {Map<string, number[]>} */
    this.fails = new Map();
  }

  get enabled() {
    return this.pinDigest !== null;
  }

  /** Wrong guesses still inside the window: for one device, or all of them. @param {string} [client] */
  recentFails(client) {
    const cutoff = this.now() - this.windowMs;
    let total = 0;
    for (const [key, times] of this.fails) {
      const recent = times.filter((time) => time > cutoff);
      if (recent.length) this.fails.set(key, recent);
      else this.fails.delete(key);
      if (client === undefined || key === client) total += recent.length;
    }
    return total;
  }

  get lockMinutes() {
    return Math.round(this.windowMs / 60000);
  }

  /**
   * @param {unknown} candidate
   * @param {string} [client] the asking device (User.clientKey: behind Tailscale every request comes from 127.0.0.1)
   * @returns {{ ok: true } | { ok: false, status: number, error: string }}
   */
  check(candidate, client = 'unknown') {
    if (!this.pinDigest) {
      return { ok: false, status: 503, error: 'Deleting is turned off: no delete PIN is set (deletePin in jarvis-config.json)' };
    }
    if (this.recentFails(client) >= this.maxFails || this.recentFails() >= this.maxFails * GLOBAL_FAIL_FACTOR) {
      return { ok: false, status: 429, error: `Too many wrong PINs. Deleting is locked for ${this.lockMinutes} minutes.` };
    }
    const guess = typeof candidate === 'string' || typeof candidate === 'number' ? String(candidate) : '';
    // Compare digests so the comparison takes the same time whatever was typed.
    if (crypto.timingSafeEqual(digest(guess), this.pinDigest)) return { ok: true };

    this.fails.set(client, [...(this.fails.get(client) || []), this.now()]);
    const left = this.maxFails - this.recentFails(client);
    return {
      ok: false,
      status: 403,
      error:
        left > 0
          ? `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`
          : `Wrong PIN. Deleting is locked for ${this.lockMinutes} minutes.`,
    };
  }
}

exports.PinGuard = PinGuard;
