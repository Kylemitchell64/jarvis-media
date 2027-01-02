'use strict';

/**
 * The activity feed: the audit log's changes as plain sentences ("added
 * Kick-Ass", "deleted Heat from Plex"), newest first. Reads, searches and
 * failed requests are left out; so are personal lists (My List) and marking
 * notifications read, which say nothing about the server.
 */

/** @typedef {import('./audit').AuditEntry} AuditEntry */

/** @param {unknown} v */
const titleOf = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

/** @type {Array<{ method: string, path: RegExp, text: (d: Record<string, unknown>) => string }>} */
const SENTENCES = [
  { method: 'POST', path: /^\/api\/library\/add$/, text: (d) => `added ${titleOf(d.title) || 'a download'}` },
  { method: 'DELETE', path: /^\/api\/library\/catchup\/\d+$/, text: () => 'cancelled adding a show' },
  { method: 'POST', path: /^\/api\/library\/catchup$/, text: (d) => `queued the missing episodes of ${titleOf(d.title) || 'a show'}` },
  { method: 'POST', path: /^\/api\/plex\/delete$/, text: (d) => `deleted ${titleOf(d.title) || 'a title'} from Plex` },
  { method: 'POST', path: /^\/api\/storage\/backup-drive$/, text: () => 'chose the backup drive' },
  { method: 'POST', path: /^\/api\/storage\/\d+$/, text: (d) => (d.on === false ? 'stopped backing up a title' : 'backed up a title') },
  { method: 'POST', path: /^\/api\/storage\/options$/, text: () => 'changed how backups are made' },
  { method: 'POST', path: /^\/api\/restart$/, text: (d) => (d.what === 'computer' ? 'restarted the computer' : 'restarted Jarvis') },
  { method: 'POST', path: /^\/api\/storage\/test$/, text: () => 'tested a drive' },
  { method: 'POST', path: /^\/api\/qbt\/delete$/, text: (d) => (d.deleteFiles === false ? 'cancelled a download' : 'cancelled a download and deleted its files') },
  { method: 'POST', path: /^\/api\/qbt\/remove$/, text: () => 'took a download off the list' },
  { method: 'POST', path: /^\/api\/qbt\/pause$/, text: () => 'paused or resumed a download' },
  { method: 'PUT', path: /^\/api\/requests\/(movie|tv)\/\d+$/, text: (d) => `asked for ${titleOf(d.title) || 'a title'}` },
  { method: 'DELETE', path: /^\/api\/requests\/(movie|tv)\/\d+$/, text: () => 'withdrew or cleared a request' },
  { method: 'POST', path: /^\/api\/requests\/(movie|tv)\/\d+\/decision$/, text: (d) => (d.approve === false ? 'declined a request' : 'approved a request') },
  { method: 'PUT', path: /^\/api\/settings(\/seeding)?$/, text: () => 'changed the settings' },
  { method: 'POST', path: /^\/api\/plex\/scan$/, text: () => 'asked Plex to scan the library' },
  { method: 'POST', path: /^\/api\/access\/tokens$/, text: () => 'created a device sign-in token' },
  { method: 'DELETE', path: /^\/api\/access\/tokens\/[^/]+$/, text: () => 'revoked a device sign-in token' },
];

/**
 * @param {AuditEntry} entry
 * @returns {{ at: string, who: string, text: string } | null}
 */
function describe(entry) {
  if (!entry || entry.status >= 400) return null;
  const rule = SENTENCES.find((s) => s.method === entry.method && s.path.test(entry.path));
  if (!rule) return null;
  const text = rule.text(entry.details || {}) + (entry.left ? ' (left before the answer, so it may not have happened)' : '');
  return { at: entry.at, who: entry.name || (entry.via === 'local' ? 'This PC' : 'Someone'), text };
}

/** Audit lines read per feed item wanted: most lines are reads or searches that are skipped. */
const OVERREAD = 5;

/**
 * @param {{ list: (limit?: number) => Promise<AuditEntry[]> }} audit
 * @param {number} limit
 */
async function listActivity(audit, limit) {
  const entries = await audit.list(limit * OVERREAD);
  /** @type {Array<{ at: string, who: string, text: string }>} */
  const items = [];
  for (const entry of entries) {
    const item = describe(entry);
    if (item) items.push(item);
    if (items.length >= limit) break;
  }
  return items;
}

module.exports = { describe, listActivity };
