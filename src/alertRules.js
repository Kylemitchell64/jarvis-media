'use strict';

/**
 * What Jarvis watches (see alerts.js for when an alert is sent). To add a
 * check, add a rule here and a case to test/alertRules.test.js. Every problem
 * says what is wrong, what was measured, and what the owner can do.
 */

const { describeProblem } = require('./driveHealth');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Programs restart, update and start slowly; a computer may be restarting. */
const SERVICE_FOR_MS = 10 * MINUTE_MS;
const DEVICE_FOR_MS = 10 * MINUTE_MS;
const FORECAST_WARN_DAYS = 14;
/** Two missed drive checks (they run every 6 hours). */
const DRIVE_REPORT_MAX_AGE_MS = 13 * HOUR_MS;
const MAX_PASSED_ON = 20;
const MAX_TEXT = 400;
/** Nightly, so this is two missed nights. */
const BACKUP_MAX_AGE_MS = 3 * DAY_MS;

/** Read through Jarvis's own connection, so not also as programs of the stack. */
const SERVICES = { plex: 'Plex', qbt: 'qBittorrent', jellyfin: 'Jellyfin' };

/**
 * @param {object} deps
 * @param {{ measure: () => Promise<{ freeGB: string, low: boolean, days: number | null }> }} deps.diskWatch
 * @param {{ supported: () => boolean, report: () => import('./driveHealth').DriveReport | null }} deps.driveHealth
 * @param {() => Promise<Record<string, string>>} deps.serviceStatus
 * @param {{ json: (endpoint: string) => Promise<any> }} deps.plex
 * @param {{ services: Array<{ name: string, process: string }>, status: () => Promise<Array<{ name: string, state: string }>> }} deps.stack
 * @param {{ status: () => Promise<{ state: string }> }} deps.vpn
 * @param {ReturnType<typeof import('./computers').createComputers>} deps.computers
 * @param {{ status: () => Promise<{ computers: import('./tailnet').TailnetComputer[] }> }} deps.tailnet
 * @param {Pick<ReturnType<typeof import('./keptCopies').createKeptCopies>, 'report'>} deps.keptCopies
 * @param {ReturnType<typeof import('./serverBackup').createServerBackup>} [deps.serverBackup]
 * @param {() => number} deps.lowDiskGB
 * @param {() => number} [deps.now]
 * @returns {import('./alerts').Rule[]}
 */
function createAlertRules({ diskWatch, driveHealth, serviceStatus, plex, stack, vpn, computers, tailnet, keptCopies, serverBackup, lowDiskGB, now = Date.now }) {
  const isTunnel = (/** @type {{ process: string }} */ s) => /sing-box/i.test(s.process);
  const removed = (/** @type {string} */ key) => !computers.has(key.split(':')[0]);

  /** @type {import('./alerts').Rule[]} */
  const rules = [
    {
      id: 'disk-low', name: 'Free space on the media drive', everyMs: 5 * MINUTE_MS, repeatMs: 12 * HOUR_MS, clearMs: 30 * MINUTE_MS,
      async read() {
        const disk = await diskWatch.measure();
        return { problems: disk.low ? [{ key: 'media', summary: 'Low disk space', description: `Low disk space: ${disk.freeGB} GB free on the media drive.`, todo: 'New downloads are refused until there is room. The Library lists the largest titles.' }] : [] };
      },
    },
    {
      id: 'disk-forecast', name: 'How fast the media drive fills up', everyMs: HOUR_MS, repeatMs: 7 * DAY_MS, clearMs: DAY_MS,
      async read() {
        const { days, low } = await diskWatch.measure();
        // Already low: the rule above says so, and "fixed" would be wrong.
        if (low) return { problems: [], unsure: [''] };
        if (days === null || days > FORECAST_WARN_DAYS) return { problems: [] };
        const when = days < 1 ? 'within a day' : `in about ${Math.round(days)} ${Math.round(days) === 1 ? 'day' : 'days'}`;
        return { problems: [{ key: 'media', summary: 'Media drive filling up', description: `The media drive is filling up: at the rate of the last two weeks it reaches the ${lowDiskGB()} GB low-disk mark ${when}.` }] };
      },
    },
    {
      id: 'service', name: 'Plex, Jellyfin and qBittorrent', forMs: SERVICE_FOR_MS,
      async read() {
        const states = await serviceStatus();
        return {
          problems: Object.entries(SERVICES).filter(([key]) => states[key] === 'down').map(([key, name]) => ({
            key, summary: `${name} is not answering`, description: `${name} has not answered Jarvis for 10 minutes.`, todo: `Open ${name} on this computer, or restart it.`,
          })),
        };
      },
    },
    {
      // Plex answers as usual without its account, but no longer recognizes titles.
      id: 'plex-account', name: 'Whether Plex is signed in', everyMs: 5 * MINUTE_MS, forMs: SERVICE_FOR_MS,
      async read() {
        const state = (await serviceStatus()).plex;
        // No token on this computer: never signed in, or signed out. Fine only where Plex is not used.
        const expected = stack.services.some((s) => s.name.startsWith(SERVICES.plex));
        if (state === 'unconfigured' && !expected) return { problems: [] };
        // Not answering: the rule above says so, and "fixed" would be wrong.
        if (state !== 'ok' && state !== 'unconfigured') return { problems: [], unsure: [''] };
        const { claimed } = state === 'unconfigured' ? { claimed: false } : await plex.json('/identity');
        // Older versions leave it out: that says nothing.
        const signedOut = claimed !== undefined && claimed !== null && !Number(claimed);
        return { problems: signedOut ? [{ key: 'account', summary: 'Plex is signed out', description: 'Plex runs, but it is not signed in to its account. New titles are not recognized, and apps away from home cannot find it.', todo: 'Restart Plex. If that does not help, open its settings on this computer and sign in.' }] : [] };
      },
    },
    {
      id: 'program', name: 'The programs Jarvis keeps running', forMs: SERVICE_FOR_MS,
      async read() {
        const skip = new Set(stack.services.filter((s) => isTunnel(s) || Object.values(SERVICES).some((n) => s.name.startsWith(n))).map((s) => s.name));
        const watched = (await stack.status()).filter((s) => !skip.has(s.name));
        const down = watched.filter((s) => s.state === 'failed' || s.state === 'not installed');
        return {
          // Being started again every few minutes is not the same as running.
          unsure: watched.filter((s) => s.state === 'starting' || s.state === 'updating').map((s) => s.name),
          problems: down.map((s) => ({
            key: s.name, summary: `${s.name} is not running`,
            description: s.state === 'failed' ? `${s.name} has been down for 10 minutes and did not start again.` : `${s.name} is in the list of programs, but it is not installed.`,
            todo: 'The server log in Settings may say why.',
          })),
        };
      },
    },
  ];

  if (stack.services.some(isTunnel)) {
    rules.push({
      id: 'tunnel', name: 'The WARP tunnel', everyMs: 5 * MINUTE_MS, forMs: SERVICE_FOR_MS,
      async read() {
        const { state } = await vpn.status();
        return { problems: state === 'off' ? [{ key: 'warp', summary: 'The WARP tunnel is down', description: 'Nothing has gone out through the WARP tunnel for 10 minutes. Downloads and searches wait: they never go around it.', todo: 'Check this computer\'s internet connection, then restart the tunnel.' }] : [] };
      },
    });
  }

  if (driveHealth.supported()) {
    rules.push({
      id: 'drive', name: 'Drive health', repeatMs: DAY_MS,
      async read() {
        const report = driveHealth.report();
        if (!report) throw new Error('no drive report yet');
        if (now() - Date.parse(report.checkedAt) > DRIVE_REPORT_MAX_AGE_MS) throw new Error('the last drive report is too old');
        return { problems: report.ok ? [] : [{ key: 'drives', summary: 'A drive may be failing', description: describeProblem(report) }] };
      },
    });
  }

  if (serverBackup?.supported()) {
    rules.push({
      id: 'server-backup', name: 'The nightly backup of this server', everyMs: 5 * MINUTE_MS, repeatMs: DAY_MS,
      async read() {
        const state = await serverBackup.status();
        if (!state) return { problems: [] };
        const { ok, lastOkAt, since, detail } = state;
        const late = now() - since > BACKUP_MAX_AGE_MS;
        if (ok && !late) return { problems: [] };
        const age = lastOkAt === null ? 'There is no backup yet.' : `The newest good one is ${Math.floor((now() - lastOkAt) / DAY_MS)} days old.`;
        return {
          problems: [{
            key: 'backup', summary: ok ? 'This server is not being backed up' : 'The backup of this server failed',
            description: ok ? age : `The last backup failed: ${detail}. ${age}`,
            todo: 'On this computer, journalctl -u jarvis-backup says why; sudo systemctl start jarvis-backup tries again.',
          }],
        };
      },
    });
  }

  rules.push({
    id: 'device', name: 'Other computers running Jarvis', forMs: DEVICE_FOR_MS, forget: removed,
    async read() {
      const off = (await computers.list()).filter((c) => !c.online);
      if (!off.length) return { problems: [] };
      // Tailscale knows whether the computer is on, which tells the two cases apart.
      const seen = await tailnet.status().then((s) => s.computers, () => []);
      return {
        problems: off.map((c) => {
          const on = seen.find((t) => t.host === new URL(computers.find(c.id).url).hostname)?.online;
          return on
            ? { key: c.id, summary: `Jarvis on ${c.name} is not answering`, description: `${c.name} is on, but Jarvis there has not answered for 10 minutes.`, todo: `Restart ${c.name}, or start Jarvis on it.` }
            : { key: c.id, summary: `${c.name} is off`, description: `${c.name} has been off or unreachable for 10 minutes. Downloads cannot go to it until it is back.`, todo: 'Nothing to do if you switched it off yourself.', level: /** @type {const} */ ('info'), back: `${c.name} is back` };
        }),
      };
    },
  }, {
    id: 'copy', name: 'Copies of the other computers\' data', everyMs: 30 * MINUTE_MS, forget: removed,
    async read() {
      const problems = [];
      for (const c of await keptCopies.report()) {
        if (c.damaged) problems.push({ key: `${c.id}:damaged`, summary: `A copy of ${c.name}'s data is damaged`, description: `${c.damaged} of the kept copies of ${c.name}'s data can no longer be read, so this computer's own drive may be failing.`, todo: 'Check its drive health in Settings.' });
        if (c.late) {
          const age = c.last === null ? 'There is no copy yet' : `The newest is ${Math.round((now() - c.last) / DAY_MS)} days old`;
          problems.push({ key: `${c.id}:late`, summary: `${c.name}'s data is not being copied`, description: `${age}, though ${c.name} has been on for hours.`, todo: 'The server log in Settings says why.' });
        }
      }
      return { problems };
    },
  }, {
    // Each Jarvis only notifies its own page, and people open one of them.
    id: 'passed-on', name: 'Alerts from the other computers', forget: removed,
    async read() {
      /** @type {import('./alerts').Problem[]} */
      const problems = [];
      /** @type {string[]} */
      const unsure = [];
      await Promise.all((await computers.list()).map(async (c) => {
        const theirs = c.online ? await computers.alerts(c.id).catch((/** @type {any} */ err) => (err?.status === 404 ? [] : null)) : null;
        if (!theirs) {
          unsure.push(`${c.id}:`);
          return;
        }
        for (const a of theirs.slice(0, MAX_PASSED_ON)) {
          // Not what it heard from others, nor who it cannot reach: this computer looks for itself.
          if (typeof a?.id !== 'string' || typeof a.summary !== 'string' || a.from || a.id.startsWith('device:')) continue;
          const text = (/** @type {unknown} */ v) => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : '');
          problems.push({ key: `${c.id}:${a.id.slice(0, 80)}`, from: c.name, summary: `${c.name}: ${text(a.summary)}`, description: text(a.description), todo: text(a.todo) });
        }
      }));
      return { problems, unsure };
    },
  });
  return rules;
}

module.exports = { createAlertRules };
