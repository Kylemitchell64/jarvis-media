'use strict';

/**
 * A week of this computer's load, memory and free space, one point an hour, to
 * see what led up to a problem. An hour nobody measured (switched off, asleep)
 * is simply not there, and the page shows a gap.
 */

const fs = require('node:fs/promises');
const os = require('node:os');
const { saveFile } = require('./replaceFile');

const HOUR_MS = 60 * 60 * 1000;
const SAMPLE_MS = 60 * 1000;
/** Written this often, not at every sample: small writes wear a drive too. */
const SAVE_MS = 10 * 60 * 1000;
const HOURS_KEPT = 7 * 24;
const GB = 1024 ** 3;

/**
 * @typedef {{ at: number, n: number, cpu: number, cpuMax: number, memGB: number, freeGB: number }} Hour
 *   averages over n samples; cpuMax is the busiest minute; freeGB is the last one seen
 */

/** Processor time so far, over all cores. */
function readCpu() {
  let busy = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
}

/**
 * @param {object} deps
 * @param {string} deps.file
 * @param {() => Promise<{ freeGB: string, totalGB: string }>} deps.diskUsage
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 * @param {() => { busy: number, total: number }} [deps.cpu]
 * @param {() => { free: number, total: number }} [deps.memory] bytes
 */
function createHistory({ file, diskUsage, logger, now = Date.now, cpu = readCpu, memory = () => ({ free: os.freemem(), total: os.totalmem() }) }) {
  /** @type {Hour[]} */
  let hours = [];
  /** @type {Promise<void> | null} */
  let loading = null;
  /** @type {{ busy: number, total: number, at: number } | null} */
  let before = null;
  let savedAt = 0;
  let diskTotalGB = 0;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  const load = () => {
    loading ??= fs.readFile(file, 'utf8').then((text) => {
      const saved = JSON.parse(text)?.hours;
      const fields = ['at', 'n', 'cpu', 'cpuMax', 'memGB', 'freeGB'];
      if (Array.isArray(saved)) hours = saved.filter((h) => h && fields.every((k) => Number.isFinite(h[k])));
    }).catch((err) => {
      if (err?.code !== 'ENOENT') logger.warn('the load history could not be read, starting again', { error: String(err?.message || err) });
    });
    return loading;
  };

  async function save() {
    savedAt = now();
    await saveFile(file, JSON.stringify({ hours }));
  }

  async function sample() {
    await load();
    const at = now();
    const time = cpu();
    const last = before;
    before = { ...time, at };
    // The first sample has nothing to compare with, and one after a sleep would mix two times.
    if (!last || at - last.at > 5 * SAMPLE_MS || time.total <= last.total) return;
    const load1 = 100 * (time.busy - last.busy) / (time.total - last.total);
    const mem = memory();
    const disk = await diskUsage();
    diskTotalGB = Number(disk.totalGB);
    const start = at - (at % HOUR_MS);
    let hour = hours[hours.length - 1];
    if (hour?.at !== start) {
      hour = { at: start, n: 0, cpu: 0, cpuMax: 0, memGB: 0, freeGB: 0 };
      hours.push(hour);
      hours = hours.filter((h) => h.at > start - HOURS_KEPT * HOUR_MS && h.at <= start);
    }
    const used = (mem.total - mem.free) / GB;
    hour.cpu = (hour.cpu * hour.n + load1) / (hour.n + 1);
    hour.memGB = (hour.memGB * hour.n + used) / (hour.n + 1);
    hour.cpuMax = Math.max(hour.cpuMax, load1);
    hour.freeGB = Number(disk.freeGB);
    hour.n++;
    if (at - savedAt >= SAVE_MS) await save();
  }

  const run = () => sample().catch((err) => logger.warn('load could not be measured', { error: String(err?.message || err) }));

  return {
    sample,

    async report() {
      await load();
      if (!diskTotalGB) diskTotalGB = Number((await diskUsage()).totalGB);
      const one = (/** @type {number} */ v) => Math.round(v * 10) / 10;
      return {
        hours: hours.map((h) => ({ at: h.at, cpu: one(h.cpu), cpuMax: one(h.cpuMax), memGB: one(h.memGB), freeGB: one(h.freeGB) })),
        memoryTotalGB: one(memory().total / GB), diskTotalGB,
      };
    },

    start() {
      timers.push(setTimeout(run, 1000), setInterval(run, SAMPLE_MS));
      for (const t of timers) t.unref?.();
    },
    stop() { for (const t of timers) clearTimeout(t); timers.length = 0; },
  };
}

module.exports = { createHistory, HOURS_KEPT };
