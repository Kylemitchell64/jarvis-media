'use strict';

/**
 * Drive health: what Windows says about each physical disk (its SMART
 * verdict through Get-PhysicalDisk) and how many disk errors the System log
 * recorded in the last week. Readable without admin rights. alertRules.js
 * tells the owner while a disk is not Healthy.
 *
 * On Linux SMART needs root, which Jarvis does not have. A root timer saves
 * `smartctl --json` output, one file per disk, in SMART_DIR and this reads it.
 * Many USB drives do not tell their health. That is shown, but is no problem.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 60 * 1000;
const SMART_DIR = '/run/jarvis-smart';
/** What save-smart.sh calls the answer of a disk on USB. */
const USB_FILE = '.usb.json';
/** Older than this means the timer has stopped, so the answer cannot be trusted. */
const SMART_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** disk 7 bad block, 52 predicted failure, 153 retried IO, 154 hardware error, 157 surprise removal. */
const DISK_EVENT_IDS = [7, 52, 153, 154, 157];

// ASCII only, no user input: everything here is fixed.
const SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$disks = @(Get-PhysicalDisk | ForEach-Object { [pscustomobject]@{ name = $_.FriendlyName; media = [string]$_.MediaType; health = [string]$_.HealthStatus; status = (@($_.OperationalStatus) -join ", "); sizeGB = [math]::Round($_.Size / 1GB) } })',
  `$events = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'disk'; Id = ${DISK_EVENT_IDS.join(',')}; StartTime = (Get-Date).AddDays(-7) } -MaxEvents 200)`,
  '[pscustomobject]@{ disks = $disks; diskEvents7d = $events.Count; predictedFailure7d = @($events | Where-Object { $_.Id -eq 52 }).Count } | ConvertTo-Json -Depth 4 -Compress',
].join('; ');

/** @returns {Promise<string>} */
function runPowerShell() {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { windowsHide: true, timeout: COMMAND_TIMEOUT_MS }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

/**
 * Whether the drive only says that it has been written to more than it was built for (bit 2 of the NVMe warning):
 * no data was ever lost and no spare block is used. Any other complaint, or a number that is missing, is not that.
 * @param {any} log smartctl's nvme_smart_health_information_log
 */
const isOnlyWorn = (log) => log?.critical_warning === 4 && log.percentage_used >= 100 && log.media_errors === 0 && log.available_spare === 100;

/**
 * The saved smartctl answers, in the shape the PowerShell check gives.
 * @param {string} [dir]
 * @param {number} [at]
 * @returns {Promise<string>}
 */
async function readSmartFiles(dir = SMART_DIR, at = Date.now()) {
  const files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.json'));
  if (!files.length) throw new Error(`no SMART results in ${dir}`);
  const disks = await Promise.all(files.map(async (name) => {
    const file = path.join(dir, name);
    if (at - (await fs.promises.stat(file)).mtimeMs > SMART_MAX_AGE_MS) throw new Error(`${file} is out of date`);
    const d = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const passed = d.smart_status?.passed;
    const external = name.endsWith(USB_FILE);
    return {
      name: d.model_name || d.scsi_model_name || (external ? 'External drive' : path.basename(name, '.json')),
      external,
      media: d.rotation_rate > 0 ? 'HDD' : 'SSD',
      health: passed === true ? 'Healthy' : passed === false ? 'Unhealthy' : 'Unknown',
      status: passed === false ? 'SMART check failed' : '',
      sizeGB: Math.round((d.user_capacity?.bytes || 0) / 2 ** 30),
      tempC: d.temperature?.current,
      hoursOn: d.power_on_time?.hours,
      wornPercent: d.endurance_used?.current_percent ?? d.nvme_smart_health_information_log?.percentage_used,
      badSectors: (d.ata_smart_attributes?.table || []).find((/** @type {any} */ a) => a.id === 5)?.raw?.value,
      onlyWorn: passed === false && isOnlyWorn(d.nvme_smart_health_information_log),
    };
  }));
  return JSON.stringify({ disks, diskEvents7d: 0, predictedFailure7d: 0 });
}

const runCheck = () => (process.platform === 'win32' ? runPowerShell() : readSmartFiles());

/**
 * @typedef {{ name: string, media: string, health: string, status: string, sizeGB: number, tempC?: number, hoursOn?: number, wornPercent?: number, badSectors?: number, external?: boolean, onlyWorn?: boolean }} Disk
 * @typedef {{ checkedAt: string, disks: Disk[], diskEvents7d: number, predictedFailure7d: number, ok: boolean }} DriveReport
 */

/** @param {Disk} d */
const isProblem = (d) => d.health !== 'Healthy' && !(d.external && d.health === 'Unknown');

/** @param {string} text @param {number} at @returns {DriveReport} */
function parseReport(text, at) {
  const raw = JSON.parse(text);
  const list = Array.isArray(raw?.disks) ? raw.disks : raw?.disks ? [raw.disks] : [];
  // Every computer has one, so an empty list means nobody could look.
  if (!list.length) throw new Error('no drives were listed');
  /** @type {Disk[]} */
  const disks = list.map((/** @type {any} */ d) => ({
    name: String(d?.name || 'Disk').slice(0, 80),
    media: String(d?.media || ''),
    health: String(d?.health || 'Unknown'),
    status: String(d?.status || ''),
    sizeGB: Number(d?.sizeGB) || 0,
    ...(d?.external === true ? { external: true } : {}),
    ...(d?.onlyWorn === true ? { onlyWorn: true } : {}),
    // Only what the drive tells.
    ...Object.fromEntries(['tempC', 'hoursOn', 'wornPercent', 'badSectors'].filter((k) => Number.isFinite(d?.[k])).map((k) => [k, d[k]])),
  }));
  const diskEvents7d = Number(raw?.diskEvents7d) || 0;
  const predictedFailure7d = Number(raw?.predictedFailure7d) || 0;
  const ok = !disks.some(isProblem) && predictedFailure7d === 0;
  return { checkedAt: new Date(at).toISOString(), disks, diskEvents7d, predictedFailure7d, ok };
}

/** The drive itself says it is going to fail, or has. One that says nothing does not count. @param {Disk} d */
const isFailing = (d) => /predict/i.test(d.status) || !['Healthy', 'Unknown'].includes(d.health);

/** @param {DriveReport} r */
function describeProblem(r) {
  const bad = r.disks.filter(isProblem);
  const which = bad.map((d) => `${d.name} (${d.health}${d.status ? `, ${d.status}` : ''})`).join('; ');
  const parts = [];
  if (which) parts.push(`${process.platform === 'win32' ? 'Windows' : 'SMART'} reports a drive problem: ${which}.`);
  if (r.predictedFailure7d) parts.push(`It warned of a predicted failure ${r.predictedFailure7d} ${r.predictedFailure7d === 1 ? 'time' : 'times'} this week.`);
  parts.push('Back up anything that cannot be downloaded again, and plan to replace the drive.');
  return parts.join(' ');
}

/**
 * @param {object} deps
 * @param {import('./logger').Logger} deps.logger
 * @param {() => Promise<string>} [deps.run] runs the check (fake in tests)
 * @param {() => number} [deps.now]
 */
function createDriveHealth({ logger, run = runCheck, now = Date.now }) {
  /** @type {DriveReport | null} */
  let last = null;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  async function check() {
    try {
      last = parseReport(await run(), now());
    } catch (err) {
      logger.warn('drive health check failed', { error: String(/** @type {any} */ (err)?.message || err) });
    }
    return last;
  }

  /** On Linux only once the root timer has been set up. */
  const supported = () => process.platform === 'win32' || fs.existsSync(SMART_DIR);

  return {
    check,
    supported,
    report: () => last,
    /** Whether a drive may fail soon: an external one, one inside, or any. @param {boolean} [external] */
    failing(external) {
      if (!last) return false;
      const some = last.disks.filter((d) => external === undefined || Boolean(d.external) === external);
      // Windows does not say which drive its warning was about; it does not tell external ones apart either.
      return some.some(isFailing) || (!external && last.predictedFailure7d > 0);
    },
    start() {
      if (!supported()) return;
      timers.push(setTimeout(check, FIRST_CHECK_MS), setInterval(check, CHECK_INTERVAL_MS));
      for (const t of timers) t.unref?.();
    },
    stop() { for (const t of timers) clearTimeout(t); timers.length = 0; },
  };
}

module.exports = { createDriveHealth, readSmartFiles, parseReport, describeProblem };
