'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { AppError } = require('./errors');
const { readPatiently, saveFile } = require('./replaceFile');

/**
 * Who is asking, and what they may do.
 *
 * Two modes, chosen in the config (`access.mode`):
 *
 * - `lan` (the default): the site trusts the home network, as it always has.
 *   Every request acts as the household's owner.
 * - `tailscale`: the server listens on 127.0.0.1 only and is reached through
 *   Tailscale Serve, which adds the caller's identity to each request
 *   (Tailscale-User-Login / Tailscale-User-Name). Owners are listed by login;
 *   everyone else allowed in is a member. A request from the PC itself (no
 *   X-Forwarded-For, so it did not come through Serve) acts as the owner: the
 *   way in when Tailscale is down.
 *
 * In both modes a read-only access token (`Authorization: Bearer jm_...`) lets
 * scripts and AI agents read status without being able to change anything.
 * Only SHA-256 hashes of tokens are stored.
 *
 * Trust boundary: the identity headers are believed only on loopback
 * connections, and in tailscale mode the server accepts nothing else. A
 * program already running on the PC could forge them, but such a program can
 * read the PC's files anyway.
 */

/** @typedef {'owner' | 'member' | 'agent'} Role */

/**
 * @typedef {object} User
 * @property {string} id Stable key: "household", "ts:<login>" or "token:<id>"
 * @property {string} name Display name
 * @property {string} login Tailscale login, or ''
 * @property {Role} role
 * @property {'lan' | 'local' | 'tailscale' | 'token'} via How the request was identified
 * @property {string} clientKey Per-device key for rate limiting
 */

/**
 * @typedef {object} AccessToken
 * @property {string} id
 * @property {string} label
 * @property {string} hash SHA-256 of the token, hex
 * @property {number} createdAt
 * @property {number} [lastUsedAt]
 */

const TOKEN_PREFIX = 'jm_';
const TOKEN_BYTES = 32;
const MAX_TOKENS = 20;
const LAST_USED_RESOLUTION_MS = 60 * 1000;
const LOGIN_PATTERN = /^[^\s@]+@[^\s@]+$/;

const HOUSEHOLD = 'household';

/** @param {string} value */
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** @param {string | undefined} address */
function isLoopback(address) {
  if (!address) return false;
  const a = address.replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}

/** @param {unknown} value @returns {string} first value of a header */
const header = (value) => (Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')).trim();

/**
 * Tailscale percent-encodes non-ASCII display names (RFC 2047 style is not
 * used); decode defensively and fall back to the raw value.
 * @param {string} value
 */
function decodeName(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// --- Permissions -----------------------------------------------------------

/** Paths are relative to /api. Anything not matched here is owner-only. */
/** @type {{ methods: string[], path: RegExp, roles: Role[] }[]} */
const RULES = [
  // Browsing the catalog and the Plex library.
  { methods: ['GET'], path: /^\/(trending|popular|top-rated|discover)\/(movie|tv)$/, roles: ['owner', 'member', 'agent'] },
  { methods: ['GET'], path: /^\/(home|search|now-playing)$/, roles: ['owner', 'member', 'agent'] },
  // Posters and backdrops, resized by Jarvis.
  { methods: ['GET'], path: /^\/img\/(poster|backdrop)\/[^/]+$/, roles: ['owner', 'member', 'agent'] },
  { methods: ['GET'], path: /^\/details\/(movie|tv)\/\d+$/, roles: ['owner', 'member', 'agent'] },
  { methods: ['GET'], path: /^\/collection\/\d+$/, roles: ['owner', 'member', 'agent'] },
  { methods: ['GET'], path: /^\/plex\/(library|owned|home|thumb|upcoming|recommendations)$/, roles: ['owner', 'member', 'agent'] },
  // Which computer and drive each title is on, without paths.
  { methods: ['GET'], path: /^\/places$/, roles: ['owner', 'member', 'agent'] },
  { methods: ['GET'], path: /^\/plex\/(playable|info)\/[^/]+$/, roles: ['owner', 'member'] },
  // At most, a member can open a title page on a TV in the house that is not
  // playing from this Plex server (a paused title is stopped first). Playback
  // from another source is not detected.
  { methods: ['POST'], path: /^\/plex\/show$/, roles: ['owner', 'member'] },
  // The same library from Jellyfin, for people who chose it. Read only: deleting stays Plex's.
  { methods: ['GET'], path: /^\/jellyfin\/(library|thumb)$/, roles: ['owner', 'member', 'agent'] },
  { methods: ['GET'], path: /^\/jellyfin\/(item|info)\/[^/]+$/, roles: ['owner', 'member'] },
  // Each person's own choice of library (Plex or Jellyfin).
  { methods: ['PUT'], path: /^\/me\/library$/, roles: ['owner', 'member'] },
  // Live TV. A stream can be read only by the person who started it.
  { methods: ['GET'], path: /^\/livetv(\/ad\/[^/]+|\/stream\/[^/]+\/[^/]+)?$/, roles: ['owner', 'member'] },
  { methods: ['POST'], path: /^\/livetv\/(tune|stop|alive|skip)$/, roles: ['owner', 'member'] },
  // Status anyone may see.
  { methods: ['GET'], path: /^\/(health|disk|tv|connect|me|vpn\/status)$/, roles: ['owner', 'member', 'agent'] },
  // The Connect panel's QR codes: the Tailscale download page and this site's address, which the panel already shows members.
  { methods: ['GET'], path: /^\/connect\/qr\/(tailscale|jarvis)$/, roles: ['owner', 'member'] },
  { methods: ['GET'], path: /^\/qbt\/(status|transfers|torrents)$/, roles: ['owner', 'member', 'agent'] },
  // Other computers running Jarvis, and what they are downloading. Changing anything there is owner-only.
  { methods: ['GET'], path: /^\/computers(\/[a-z0-9-]+\/torrents)?$/, roles: ['owner', 'member', 'agent'] },
  // Operator status: readable by agents, not by family members.
  { methods: ['GET'], path: /^\/(stack|sources|alerts|settings\/seeding)$/, roles: ['owner', 'agent'] },
  // Personal data: each person's own.
  { methods: ['GET'], path: /^\/watchlist$/, roles: ['owner', 'member'] },
  { methods: ['PUT', 'DELETE'], path: /^\/watchlist\/(movie|tv)\/\d+$/, roles: ['owner', 'member'] },
  { methods: ['GET'], path: /^\/ratings$/, roles: ['owner', 'member'] },
  { methods: ['PUT', 'DELETE'], path: /^\/ratings\/(movie|tv)\/\d+$/, roles: ['owner', 'member'] },
  { methods: ['GET'], path: /^\/notifications$/, roles: ['owner', 'member'] },
  { methods: ['POST'], path: /^\/notifications\/read$/, roles: ['owner', 'member'] },
  // Holiday episodes: reading them, being asked once and each person's own setting. Corrections and adding are owner-only.
  { methods: ['GET'], path: /^\/holidays(\/[a-z0-9]+\/episodes|\/shows\/\d+)?$/, roles: ['owner', 'member'] },
  { methods: ['POST'], path: /^\/holidays\/asked$/, roles: ['owner', 'member'] },
  { methods: ['PUT'], path: /^\/holidays\/settings$/, roles: ['owner', 'member'] },
  // Requests: anyone may ask for a title or take back their ask; only the owner decides.
  { methods: ['GET'], path: /^\/requests$/, roles: ['owner', 'member'] },
  { methods: ['PUT', 'DELETE'], path: /^\/requests\/(movie|tv)\/\d+$/, roles: ['owner', 'member'] },
];

/**
 * @param {Role} role
 * @param {string} method
 * @param {string} apiPath
 */
function isAllowed(role, method, apiPath) {
  if (role === 'owner') return true;
  const m = method === 'HEAD' ? 'GET' : method;
  return RULES.some((rule) => rule.roles.includes(role) && rule.methods.includes(m) && rule.path.test(apiPath));
}

/**
 * What the page may offer this person. Kept next to RULES so the two agree.
 * @param {User} user
 */
function capabilities(user) {
  const owner = user.role === 'owner';
  return { download: owner, delete: owner, manage: owner, watchlist: user.role !== 'agent', libraryChoice: user.role !== 'agent', request: user.role === 'member' };
}

// --- Access ----------------------------------------------------------------

/**
 * @param {object} options
 * @param {'lan' | 'tailscale'} options.mode
 * @param {string[]} options.owners Tailscale logins with the owner role
 * @param {'*' | string[]} options.members Other logins allowed in ('*' = anyone on the tailnet)
 * @param {string} options.tokenFile
 * @param {() => number} [options.now]
 * @param {import('./logger').Logger} [options.logger]
 */
function createAccess({ mode, owners, members, tokenFile, now = Date.now, logger }) {
  const ownerSet = new Set(owners.map((o) => o.toLowerCase()));
  const memberSet = members === '*' ? null : new Set(members.map((m) => m.toLowerCase()));

  /** @type {AccessToken[] | null} */
  let tokens = null;
  /** @type {Promise<unknown>} */
  let writes = Promise.resolve();

  /** Read once: a second read that ended later would undo a change made in between. @type {Promise<unknown> | undefined} */
  let reading;
  async function loadTokens() {
    reading ??= read();
    await reading;
    return /** @type {AccessToken[]} */ (tokens);
  }

  async function read() {
    try {
      const parsed = JSON.parse(await readPatiently(tokenFile));
      tokens = Array.isArray(parsed?.tokens) ? parsed.tokens : [];
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') {
        logger?.warn('access token file unreadable; no tokens accepted', { error: String(err?.message || err) });
        await fs.rename(tokenFile, `${tokenFile}.corrupt-${now()}`).catch(() => undefined); // the next save must not replace it
      }
      tokens = [];
    }
  }

  /** @param {AccessToken[]} next */
  function saveTokens(next) {
    tokens = next;
    const write = async () => {
      await saveFile(tokenFile, JSON.stringify({ version: 1, tokens: next }, null, 2));
    };
    writes = writes.then(write, write);
    return writes;
  }

  /** Resolves once every token save asked for so far has ended. A failed one counts as ended. */
  const idle = () => writes.then(() => undefined, () => undefined);

  /**
   * @param {import('express').Request} req
   * @returns {Promise<User>}
   */
  async function identify(req) {
    const remote = req.socket.remoteAddress;
    const auth = header(req.headers.authorization);
    if (auth.toLowerCase().startsWith('bearer ')) {
      const presented = auth.slice(7).trim();
      const list = presented.startsWith(TOKEN_PREFIX) ? await loadTokens() : [];
      const presentedHash = Buffer.from(sha256(presented), 'hex');
      const match = list.find((t) => {
        const stored = Buffer.from(String(t.hash), 'hex');
        return stored.length === presentedHash.length && crypto.timingSafeEqual(stored, presentedHash);
      });
      if (!match) throw new AppError(401, 'That access token is not valid. Create a new one in Settings.');
      const time = now();
      if (!match.lastUsedAt || time - match.lastUsedAt > LAST_USED_RESOLUTION_MS) {
        match.lastUsedAt = time;
        saveTokens(list).catch(() => undefined);
      }
      return { id: `token:${match.id}`, name: match.label, login: '', role: 'agent', via: 'token', clientKey: `token:${match.id}` };
    }

    if (mode === 'lan') {
      return { id: HOUSEHOLD, name: 'Household', login: '', role: 'owner', via: 'lan', clientKey: remote || 'unknown' };
    }

    if (!isLoopback(remote)) {
      // Only reachable if the server was bound to more than loopback by mistake.
      throw new AppError(403, 'Open Jarvis Media through Tailscale.');
    }
    const forwardedFor = header(req.headers['x-forwarded-for']).split(',')[0].trim();
    const login = header(req.headers['tailscale-user-login']).toLowerCase();
    if (!forwardedFor && !login) {
      return { id: HOUSEHOLD, name: 'This PC', login: '', role: 'owner', via: 'local', clientKey: 'local' };
    }
    if (!login || !LOGIN_PATTERN.test(login)) {
      throw new AppError(403, 'Tailscale did not say who you are. Shared and tagged devices cannot open Jarvis Media.');
    }
    const name = decodeName(header(req.headers['tailscale-user-name'])) || login;
    const base = { id: `ts:${login}`, name, login, via: /** @type {const} */ ('tailscale'), clientKey: forwardedFor || login };
    if (ownerSet.has(login)) return { ...base, role: 'owner' };
    if (!memberSet || memberSet.has(login)) return { ...base, role: 'member' };
    throw new AppError(403, `${login} is not on this server's list. Ask the owner to add you.`);
  }

  return {
    mode,
    idle,

    /**
     * Identify the caller and store it in res.locals.user. Mount on /api only:
     * static files are public so the page can load and explain a refusal.
     * @returns {import('express').RequestHandler}
     */
    identifyMiddleware() {
      return (req, res, next) => {
        identify(req).then((user) => {
          res.locals.user = user;
          next();
        }, next);
      };
    },

    /**
     * Enforce RULES. Mount after identifyMiddleware, on the /api router.
     * @returns {import('express').RequestHandler}
     */
    authorizeMiddleware() {
      return (req, res, next) => {
        /** @type {User} */
        const user = res.locals.user;
        if (isAllowed(user.role, req.method, req.path)) return next();
        next(new AppError(403, user.role === 'agent'
          ? 'Access tokens are read-only.'
          : 'Only the owner can do that.'));
      };
    },

    /** @returns {Promise<Omit<AccessToken, 'hash'>[]>} */
    async listTokens() {
      return (await loadTokens()).map(({ hash: _hash, ...rest }) => rest);
    },

    /**
     * @param {string} label
     * @returns {Promise<{ token: string, id: string, label: string }>} the token is shown once
     */
    async createToken(label) {
      const list = await loadTokens();
      if (list.length >= MAX_TOKENS) throw new AppError(409, `There are already ${MAX_TOKENS} access tokens. Revoke one first.`);
      const token = TOKEN_PREFIX + crypto.randomBytes(TOKEN_BYTES).toString('base64url');
      const id = crypto.randomBytes(6).toString('hex');
      await saveTokens([...list, { id, label, hash: sha256(token), createdAt: now() }]);
      return { token, id, label };
    },

    /** @param {string} id */
    async revokeToken(id) {
      const list = await loadTokens();
      const next = list.filter((t) => t.id !== id);
      if (next.length !== list.length) await saveTokens(next);
      return { revoked: list.length - next.length };
    },
  };
}

module.exports = { createAccess, isAllowed, capabilities, isLoopback, HOUSEHOLD, TOKEN_PREFIX };
