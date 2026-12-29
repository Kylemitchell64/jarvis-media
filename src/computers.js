'use strict';

const dns = require('node:dns/promises');
const fs = require('node:fs');
const { AppError } = require('./errors');
const { replaceFile, setAside } = require('./replaceFile');

/**
 * More than one Jarvis, one site. The site somebody has open can send a
 * download to another computer that also runs Jarvis, and list and manage the
 * downloads there. Computers are added and removed from Settings, on both
 * sides at once, and kept in `computers.others` in the config.
 *
 * Trust boundary: Tailscale Serve labels a request with the account of the
 * machine it comes from, so the other computer sees the owner whoever is using
 * this site. This side therefore checks the person's own role first (RULES in
 * access.js) and can only call the fixed paths below, never one from a request.
 */

/** @typedef {{ id: string, name: string, url: string }} Computer */

const NO_DOWNLOADS = 'only shares its files and does not take downloads.';

/** The computer that serves the page. */
const THIS = 'this';
const MAX_OTHERS = 10;
const MAX_NAME_LENGTH = 30;
const READ_TIMEOUT_MS = 4000;
const CHANGE_TIMEOUT_MS = 20 * 1000;
/** An add waits until the download is really in the list. */
const ADD_TIMEOUT_MS = 60 * 1000;
/** The other side copies its databases before it answers. */
const COPY_TIMEOUT_MS = 2 * 60 * 1000;
/** How long an answer to "is it on" is kept, so a computer that is off does not slow every poll. */
const STATE_MS = 15 * 1000;
const LOOKUP_MS = 5 * 60 * 1000;
/** Phones and TVs are on the tailnet too, but cannot run Jarvis. */
const SERVER_SYSTEMS = new Set(['windows', 'linux', 'macos']);

/** @param {string} name */
const idOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Read `computers.others` from the config.
 * @param {string} raw JSON list of { name, url }
 * @returns {{ others: Computer[], problems: string[] }}
 */
function parseOthers(raw) {
  if (!raw) return { others: [], problems: [] };
  /** @type {any} */
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return { others: [], problems: ['computers.others must be a list'] };
  }
  if (!Array.isArray(list) || list.length > MAX_OTHERS) return { others: [], problems: [`computers.others must be a list of at most ${MAX_OTHERS}`] };
  /** @type {Computer[]} */
  const others = [];
  /** @type {string[]} */
  const problems = [];
  for (const item of list) {
    const name = String(item?.name ?? '').trim();
    const url = String(item?.url ?? '').trim().replace(/\/+$/, '');
    const id = idOf(name);
    if (!id || name.length > MAX_NAME_LENGTH) problems.push(`computers.others: every computer needs a name of up to ${MAX_NAME_LENGTH} characters`);
    else if (id === THIS || others.some((o) => o.id === id)) problems.push(`computers.others: the name "${name}" is taken`);
    // https only: the certificate proves it is that computer.
    else if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) problems.push(`computers.others: ${name} needs an https:// address with no path`);
    else others.push({ id, name, url });
  }
  return { others, problems };
}

/**
 * @param {object} deps
 * @param {string} deps.name what this computer is called on the page
 * @param {Computer[]} deps.others the list to start with
 * @param {string} [deps.mainServer] on a contributor, the address of the server that may delete its files
 * @param {(others: { name: string, url: string }[]) => boolean} [deps.save] keep the list; false when there is no config file
 * @param {{ status: () => Promise<{ self: string, computers: import('./tailnet').TailnetComputer[] }> }} [deps.tailnet]
 * @param {string} [deps.shareOnlyFile] keeps which computers only share files, over a restart
 * @param {(url: string, options?: import('./http').RequestOptions) => Promise<Response>} deps.request
 * @param {(host: string) => Promise<string[]>} [deps.lookup] host name -> addresses
 * @param {() => number} [deps.now]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createComputers({
  name, others: initial, mainServer = '', save = () => false, shareOnlyFile, tailnet, request, now = Date.now, logger,
  lookup = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address),
}) {
  let others = [...initial];
  /** @type {Map<string, { at: number, online: boolean, disk: any }>} */
  const states = new Map();
  /** Addresses of computers that only share files. Remembered while they are off. @type {Set<string>} */
  const shareOnly = new Set();
  if (shareOnlyFile) {
    try {
      const kept = JSON.parse(fs.readFileSync(shareOnlyFile, 'utf8'));
      if (!Array.isArray(kept)) throw new Error('not a list');
      for (const url of kept) shareOnly.add(String(url));
    } catch (err) {
      setAside(shareOnlyFile, err, now(), logger);
    }
  }
  /** @type {Map<string, { at: number, addresses: string[] }>} */
  const addresses = new Map();

  /** @param {unknown} id @returns {Computer} */
  function find(id) {
    const found = others.find((o) => o.id === id);
    if (!found) throw new AppError(404, 'There is no computer by that name in the settings.');
    return found;
  }

  /**
   * @param {Computer} computer
   * @param {string} apiPath one of the fixed paths in this file
   * @param {{ body?: unknown, timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  async function call(computer, apiPath, { body, timeoutMs = READ_TIMEOUT_MS } = {}) {
    /** @type {Response} */
    let res;
    try {
      res = await request(`${computer.url}/api${apiPath}`, {
        timeoutMs,
        // Never follow a redirect: the PIN must not travel anywhere else.
        redirect: 'manual',
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch (/** @type {any} */ err) {
      logger?.warn('another computer did not answer', { computer: computer.name, path: apiPath, error: String(err?.message || err) });
      states.set(computer.id, { at: now(), online: false, disk: null });
      // A change may have gone through before the connection was lost.
      throw new AppError(504, body === undefined
        ? `${computer.name} is off or not reachable.`
        : `${computer.name} did not answer. Check Downloads before trying again.`);
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data) return data;
    // Jarvis's own refusals (wrong PIN, disk full) are written for the user.
    const said = typeof data?.error === 'string' ? data.error.slice(0, 300) : 'it could not do that';
    throw new AppError(res.status >= 400 && res.status < 600 ? res.status : 502, `${computer.name}: ${said}`);
  }

  /** @param {string} url @param {boolean} only it only shares its files */
  function noteShareOnly(url, only) {
    if (shareOnly.has(url) === only) return;
    if (only) shareOnly.add(url);
    else shareOnly.delete(url);
    if (!shareOnlyFile) return;
    try {
      replaceFile(shareOnlyFile, JSON.stringify([...shareOnly].filter((known) => others.some((o) => o.url === known))));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not keep which devices only share files', { error: String(err?.message || err) });
    }
  }

  /** @param {Computer} computer */
  async function state(computer) {
    const known = states.get(computer.id);
    if (known && now() - known.at < STATE_MS) return known;
    const disk = await call(computer, '/disk').catch(() => null);
    if (disk) noteShareOnly(computer.url, disk.downloads === false);
    const fresh = { at: now(), online: Boolean(disk), disk };
    states.set(computer.id, fresh);
    return fresh;
  }

  /** @param {{ name: string, url: string }[]} list */
  function replaceOthers(list) {
    const { others: next, problems } = parseOthers(JSON.stringify(list));
    if (problems.length) throw new AppError(400, `That device cannot be added: ${problems[0].replace(/^computers\.others:? ?/, '')}.`);
    // Saved first: a list that cannot be saved must not look changed until the next restart.
    const saved = save(next.map((o) => ({ name: o.name, url: o.url })));
    others = next;
    states.clear();
    if (!saved) logger?.warn('the list of devices could not be saved: there is no jarvis-config.json');
    return saved;
  }

  /** Add or refresh one entry. A name in use gets a number. @param {unknown} wanted @param {string} url */
  function put(wanted, url) {
    const rest = others.filter((o) => o.url !== url);
    const base = String(wanted || '').replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, MAX_NAME_LENGTH - 3) || 'Device';
    const taken = new Set([THIS, idOf(name), ...rest.map((o) => o.id)]);
    let free = base;
    for (let n = 2; taken.has(idOf(free)); n++) free = `${base} ${n}`;
    return { name: free, saved: replaceOthers([...rest, { name: free, url }]) };
  }

  /** The caller's own machine, proved by its tailnet address, or null. @param {import('express').Request} req @param {import('./access').User} user @param {string} host */
  async function isCaller(req, user, host) {
    if (user.role !== 'owner' || user.via !== 'tailscale') return false;
    if (req.headers.origin || req.headers['sec-fetch-site']) return false;
    let known = addresses.get(host);
    if (!known || now() - known.at > LOOKUP_MS) {
      known = { at: now(), addresses: await lookup(host).catch(() => []) };
      if (known.addresses.length) addresses.set(host, known);
    }
    return known.addresses.includes(user.clientKey);
  }

  /** The computer in the list that a request came from, or null. @param {import('express').Request} req @param {import('./access').User} user */
  async function callerOf(req, user) {
    for (const computer of others) if (await isCaller(req, user, new URL(computer.url).hostname)) return computer;
    return null;
  }

  /** The owner's computers on the tailnet. */
  async function onTailnet() {
    const status = await tailnet?.status().catch(() => null);
    if (!status?.self) throw new AppError(503, 'Tailscale did not answer on this computer, so other devices cannot be found.');
    return status;
  }

  return {
    name,
    get enabled() { return others.length > 0; },
    find,
    /** @param {string} id */
    has: (id) => others.some((o) => o.id === id),

    /** Computers that could be added: the owner's, switched on, and answering as Jarvis. `self` is this one, for the setup command. */
    async candidates() {
      const { self, computers } = await onTailnet();
      const known = new Set(others.map((o) => new URL(o.url).hostname));
      const found = await Promise.all(computers
        .filter((c) => c.online && SERVER_SYSTEMS.has(c.os.toLowerCase()) && !known.has(c.host))
        .map(async (c) => {
          const health = await request(`https://${c.host}/api/health`, { timeoutMs: READ_TIMEOUT_MS, redirect: 'manual' })
            .then((res) => res.json()).catch(() => null);
          return { host: c.host, name: c.name, jarvis: typeof health?.version === 'string' && typeof health?.features === 'object' };
        }));
      return { self, found };
    },

    /** Join a computer on the tailnet: it saves this one, then this one saves it. @param {unknown} host */
    async add(host) {
      const { self, computers } = await onTailnet();
      // Only a computer Tailscale lists right now: never an address from the page.
      const target = computers.find((c) => c.host === host);
      if (!target) throw new AppError(404, 'That computer is not on your tailnet.');
      if (others.length >= MAX_OTHERS && !others.some((o) => o.url === `https://${target.host}`)) throw new AppError(409, `At most ${MAX_OTHERS} devices can be added.`);
      const computer = { id: '', name: target.name || target.host, url: `https://${target.host}` };
      const answer = await call(computer, '/computers/pair', { body: { name, url: `https://${self}` }, timeoutMs: CHANGE_TIMEOUT_MS })
        .catch((/** @type {any} */ err) => {
          if (err.status === 404) throw new AppError(409, `${computer.name} runs an older Jarvis. Update it, then add it again.`);
          throw err;
        });
      return put(answer?.name || target.name, computer.url);
    },

    /** Take a device out, here and there. Nothing it holds is touched. @param {unknown} id */
    async forget(id) {
      const computer = find(id);
      const told = await call(computer, '/computers/unpair', { body: {}, timeoutMs: CHANGE_TIMEOUT_MS }).then(() => true, () => false);
      const saved = replaceOthers(others.filter((o) => o.id !== computer.id));
      return { name: computer.name, told, saved };
    },

    /** The other side of add: a computer adds itself, and can add nothing else. @param {import('express').Request} req @param {import('./access').User} user */
    async pairWith(req, user) {
      const url = String(req.body?.url ?? '');
      const host = /^https:\/\/([a-z0-9.-]+)$/i.exec(url)?.[1];
      if (!host || !(await isCaller(req, user, host))) throw new AppError(403, 'A device can only add itself, from its own Jarvis.');
      put(req.body?.name, url.toLowerCase());
      logger?.info('a device was added', { url });
      return { name };
    },

    /** The other side of forget. @param {import('express').Request} req @param {import('./access').User} user */
    async unpairFrom(req, user) {
      for (const computer of others) {
        if (await isCaller(req, user, new URL(computer.url).hostname)) {
          replaceOthers(others.filter((o) => o.id !== computer.id));
          logger?.info('a device removed itself', { computer: computer.name });
          return { success: true };
        }
      }
      throw new AppError(403, 'Only a device in the list can remove itself.');
    },

    /** Every other computer, whether it is on, and its free space. */
    list() {
      return Promise.all(others.map(async (computer) => {
        const { online, disk } = await state(computer);
        return { id: computer.id, name: computer.name, online, freeGB: online ? String(disk.freeGB) : null, low: Boolean(disk?.low), downloads: !shareOnly.has(computer.url), ...(online && Number(disk.totalGB) > 0 ? { totalGB: String(disk.totalGB) } : {}), ...(online && disk.receives ? { receives: true } : {}), ...(online && disk.failing === true ? { failing: true } : {}), ...(online && Number(disk.extraGB) >= 0 ? { extraGB: String(disk.extraGB) } : {}), ...(online && Number(disk.extraTotalGB) > 0 ? { extraTotalGB: String(disk.extraTotalGB) } : {}) };
      }));
    },

    /** @param {unknown} id */
    async torrents(id) {
      const computer = find(id);
      if (!(await state(computer)).online) throw new AppError(504, `${computer.name} is off or not reachable.`);
      if (shareOnly.has(computer.url)) return [];
      const list = await call(computer, '/qbt/torrents');
      if (!Array.isArray(list)) throw new AppError(502, `${computer.name} did not send its downloads.`);
      return list;
    },

    /** What is firing there (see alerts.js). @param {unknown} id @returns {Promise<any[]>} */
    async alerts(id) {
      const said = await call(find(id), '/alerts');
      return Array.isArray(said.alerts) ? said.alerts : [];
    },

    /** What there is to keep of that computer's data (snapshot.js). @param {string} id @returns {Promise<any>} */
    copyManifest: (id) => call(find(id), '/copy', { timeoutMs: COPY_TIMEOUT_MS }),

    /** One file of it. @param {string} id @param {string} copy @param {number} index */
    async copyFile(id, copy, index) {
      const computer = find(id);
      const res = await request(`${computer.url}/api/copy/${encodeURIComponent(copy)}/${index}`, { timeoutMs: COPY_TIMEOUT_MS, redirect: 'manual', stream: true });
      if (!res.ok || !res.body) throw new AppError(502, `${computer.name} did not send its data.`);
      return res.body;
    },

    /** @param {string} id */
    async assertOn(id) {
      const computer = find(id);
      states.delete(id); // not what it was half a minute ago
      if (!(await state(computer)).online) throw new AppError(504, `${computer.name} is off or not reachable, so nothing was deleted. Turn it on and try again.`);
    },
    /** Files of its library. The PIN was checked here. @param {string} id @param {{ title: string, files: string[] }} body */
    async deleteFiles(id, body) {
      const computer = find(id);
      return call(computer, '/computers/delete-files', { body, timeoutMs: CHANGE_TIMEOUT_MS }).catch((/** @type {any} */ err) => {
        if (err.status === 404 && /: Not found$/i.test(err.message)) throw new AppError(409, `${computer.name} runs an older Jarvis. Update it, then delete again.`);
        throw err;
      });
    },
    /** Did the main server itself ask? @param {import('express').Request} req @param {import('./access').User} user */
    isFromMainServer: async (req, user) => Boolean(mainServer) && isCaller(req, user, new URL(mainServer).hostname),

    /** Refuse before any work starts: nothing goes to another computer instead. @param {unknown} id */
    async assertOnline(id) {
      const computer = find(id);
      if (!(await state(computer)).online) throw new AppError(504, `${computer.name} is off or not reachable, so nothing was added.`);
      if (shareOnly.has(computer.url)) throw new AppError(409, `${computer.name} ${NO_DOWNLOADS} Nothing was added.`);
    },

    /** @param {unknown} id @param {{ hash: string, paused: boolean }} body */
    pause: (id, body) => call(find(id), '/qbt/pause', { body, timeoutMs: CHANGE_TIMEOUT_MS }),
    /** @param {unknown} id @param {{ hash: string, confirmPartial: boolean }} body */
    remove: (id, body) => call(find(id), '/qbt/remove', { body, timeoutMs: CHANGE_TIMEOUT_MS }),
    /** That computer checks its own PIN. @param {unknown} id @param {{ hash: string, pin: string }} body */
    delete: (id, body) => call(find(id), '/qbt/delete', { body, timeoutMs: CHANGE_TIMEOUT_MS }),
    /** @param {unknown} id @param {Record<string, unknown>} body a link this server already checked and resolved */
    send: (id, body) => call(find(id), '/computers/receive', { body, timeoutMs: ADD_TIMEOUT_MS }),

    /**
     * Did this request come from the Jarvis on a computer in the config? Serve
     * says which tailnet address it came from, and a browser is refused: its
     * requests carry Origin or Sec-Fetch-Site, which a page cannot remove.
     * @param {import('express').Request} req
     * @param {import('./access').User} user
     */
    isFromComputer: async (req, user) => Boolean(await callerOf(req, user)),
    callerOf,

    /** Ask it to fetch a file from here, or how far that is. @param {string} id @param {{ kind: string, path: string[], share: string[], size: number }} body @returns {Promise<{ state: string, error?: string }>} */
    offerFile: (id, body) => call(find(id), '/computers/fetch-file', { body, timeoutMs: CHANGE_TIMEOUT_MS }),
    /** A file it shares. @param {string} id @param {string[]} share @param {AbortSignal} signal */
    async sharedFile(id, share, signal) {
      const computer = find(id);
      const res = await request(`${computer.url}/api/share/${share.map(encodeURIComponent).join('/')}`, { timeoutMs: CHANGE_TIMEOUT_MS, redirect: 'manual', stream: true, signal });
      if (!res.ok || !res.body) throw new Error(`${computer.name} did not send the file (HTTP ${res.status})`);
      return res.body;
    },
  };
}

module.exports = { createComputers, parseOthers, THIS, NO_DOWNLOADS };
