'use strict';

const os = require('node:os');
const net = require('node:net');

/**
 * Brings the Plex app on one TV to a title, with the companion commands Plex
 * Media Server passes on to its players. Only the local server is asked.
 */

const POLL_MS = 1000;
const POLL_ATTEMPTS = 20;
/** Polls a player is left alone once it shows up, so the link the TV opened can act first. */
const SETTLE_POLLS = 4;
const CALL_TIMEOUT_MS = 4000;
const CONTROLLER_ID = 'jarvis-media';
/** A session in any other state is someone watching or listening. */
const IDLE_STATES = ['paused', 'stopped'];

/** @param {unknown} value an address as Plex or a request gives it @returns {string} '' when it cannot tell devices apart */
function deviceAddress(value) {
  const address = String(value ?? '').replace(/%.*$/, '').replace(/^::ffff:/i, '').toLowerCase();
  if (!net.isIP(address) || address === '::1' || address.startsWith('127.')) return '';
  return address;
}

/** @param {string} address */
const ipv4Bits = (address) => address.split('.').reduce((bits, part) => ((bits << 8) | Number(part)) >>> 0, 0);

/**
 * This computer's address on the player's network, for the player to reach Plex by.
 * @param {string} playerAddress
 * @param {ReturnType<typeof os.networkInterfaces>} interfaces
 */
function addressFacing(playerAddress, interfaces) {
  if (net.isIP(playerAddress) !== 4) return '';
  for (const entry of Object.values(interfaces).flatMap((list) => list || [])) {
    if (entry.family !== 'IPv4' || entry.internal) continue;
    const mask = ipv4Bits(entry.netmask);
    if (((ipv4Bits(entry.address) & mask) >>> 0) === ((ipv4Bits(playerAddress) & mask) >>> 0)) return entry.address;
  }
  return '';
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {string} deps.baseUrl Plex's, for its port
 * @param {(ms: number) => Promise<unknown>} deps.sleep
 * @param {() => ReturnType<typeof os.networkInterfaces>} [deps.interfaces]
 */
function createPlexPlayer({ plex, baseUrl, sleep, interfaces = os.networkInterfaces }) {
  const port = new URL(baseUrl).port || '32400';
  /** The latest ask of each device: an older one must not take the screen back. @type {Map<string, symbol>} */
  const latest = new Map();
  let commandId = 0;

  /** @param {string} endpoint @returns {Promise<any>} the MediaContainer, or null while Plex will not say */
  async function read(endpoint) {
    try {
      const res = await plex.raw(endpoint, { retries: 0, timeoutMs: CALL_TIMEOUT_MS });
      if (res.ok) return (await res.json())?.MediaContainer ?? {};
      await res.arrayBuffer().catch(() => undefined);
    } catch { /* asked again at the next poll */ }
    return null;
  }

  /**
   * @param {string} target the player's machineIdentifier
   * @param {string} command
   * @param {Record<string, string>} [params]
   * @returns {Promise<boolean>} whether Plex and the player took it
   */
  async function send(target, command, params = {}) {
    commandId += 1;
    const query = new URLSearchParams({ ...params, commandID: String(commandId) });
    try {
      const res = await plex.raw(`/player/${command}?${query}`, {
        retries: 0,
        timeoutMs: CALL_TIMEOUT_MS,
        headers: { 'X-Plex-Target-Client-Identifier': target, 'X-Plex-Client-Identifier': CONTROLLER_ID },
      });
      await res.arrayBuffer().catch(() => undefined);
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Wait for the player at one of `addresses` and leave it showing the title.
   * Only a player Plex reports as local is chosen. Playback is never started
   * from here: a player that already has the title open is left as it is, one
   * playing something else from this server is not interrupted, and any other
   * is taken to the title's page. Only this server's sessions are read, so a
   * player playing from another source looks idle.
   *
   * @param {object} ask
   * @param {string} ask.key digits only
   * @param {string} ask.machineId of the server the key belongs to
   * @param {string[]} ask.addresses the device that asked
   * @param {string} ask.device who is asking, so a newer ask replaces this one
   * @returns {Promise<{ opened: boolean, how?: 'playing' | 'shown', reason?: 'not-found' | 'unclear' | 'busy' | 'refused' | 'replaced' }>}
   */
  async function show({ key, machineId, addresses, device }) {
    const mine = new Set(addresses.map(deviceAddress).filter(Boolean));
    const turn = Symbol(key);
    latest.set(device, turn);
    let polls = 0;
    let stopped = false;
    /** @type {'not-found' | 'unclear' | 'refused'} */
    let reason = 'not-found';

    for (let attempt = 0; attempt < POLL_ATTEMPTS && mine.size; attempt++) {
      if (attempt) await sleep(POLL_MS);
      if (latest.get(device) !== turn) return { opened: false, reason: 'replaced' };
      const [clients, sessions] = await Promise.all([read('/clients'), read('/status/sessions')]);
      // Without the sessions there is no telling whether a player is busy.
      if (!sessions) continue;
      const playing = sessions.Metadata || [];
      const local = playing.map((/** @type {any} */ s) => s.Player || {}).filter((/** @type {any} */ p) => p.local === true && !p.relayed);

      /** @type {Map<string, string>} machineIdentifier to address */
      const found = new Map();
      for (const player of [...(clients?.Server || []), ...local]) {
        const address = [player.address, player.host].map(deviceAddress).find((a) => mine.has(a));
        if (address && player.machineIdentifier) found.set(String(player.machineIdentifier), address);
      }
      if (found.size !== 1) {
        reason = found.size ? 'unclear' : 'not-found';
        continue;
      }

      const [[target, address]] = found;
      const own = playing.filter((/** @type {any} */ s) => s.Player?.machineIdentifier === target);
      if (own.some((/** @type {any} */ s) => [s.ratingKey, s.parentRatingKey, s.grandparentRatingKey].map(String).includes(key))) {
        return { opened: true, how: 'playing' };
      }
      polls += 1;
      if (polls <= SETTLE_POLLS && attempt < POLL_ATTEMPTS - 1) continue;
      if (own.some((/** @type {any} */ s) => !IDLE_STATES.includes(s.Player.state))) return { opened: false, reason: 'busy' };
      // A title's page does not come up over a player that still has another one open.
      if (own.length && !stopped) {
        stopped = true;
        await send(target, 'playback/stop', { type: 'video' });
        await sleep(POLL_MS);
      }
      if (latest.get(device) !== turn) return { opened: false, reason: 'replaced' };
      const server = addressFacing(address, interfaces());
      const shown = await send(target, 'mirror/details', {
        providerIdentifier: 'com.plexapp.plugins.library',
        machineIdentifier: machineId,
        key: `/library/metadata/${key}`,
        protocol: 'http',
        port,
        type: 'video',
        ...(server ? { address: server } : {}),
      });
      if (shown) return { opened: true, how: 'shown' };
      reason = 'refused';
    }
    return { opened: false, reason };
  }

  return { show };
}

module.exports = { createPlexPlayer, deviceAddress, addressFacing };
