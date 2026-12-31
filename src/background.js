'use strict';

/**
 * The jobs that run on their own once the server is listening: boot-time
 * starts, timers, and the crash report. Each one changes something (programs,
 * qBittorrent, Plex, the disk, notifications) or reads it on a timer.
 *
 * A trial copy (JARVIS_TRIAL=1, see scripts/trial.ps1) starts none of them, so
 * checking that a new commit runs cannot change anything the live site uses.
 */

const { reportCrashes } = require('./crashLog');
const { describe } = require('./security');

/**
 * @param {object} deps
 * @param {import('./config').Config} deps.config
 * @param {Record<string, any>} deps.services what createApp returns
 * @param {string} deps.crashFile
 * @param {import('./logger').Logger} deps.logger
 */
function startBackgroundJobs({ config, services, crashFile, logger }) {
  if (config.trial) {
    logger.info('trial mode: background jobs are off');
    return;
  }
  services.stack.start(); // starts the stack's programs that are down, every few minutes
  if (config.takesDownloads) {
    services.audioProbe.start(); // audio checks a restart cut off
    services.plexScanner.start(); // finished downloads appear in Plex without a manual scan
    services.seedCleanup.start(); // and leave qBittorrent SEED_REMOVE_MINUTES later (files kept)
    services.firstDrive.start(); // downloads on the extra drive go on here when it is pulled out
    services.seeding.start(); // keep qBittorrent's share limit in line with stopSeedingWhenDone
  }
  // What follows needs this computer's own Plex, which a contributor does not have.
  if (!config.mainServer) {
    services.jellyfinMatcher.start(); // Jellyfin names titles as Plex does
    services.plexEvents.start(); // Plex says when its library or Continue Watching changes
    services.deviceFiles.start(); // what was deleted on another computer leaves Plex too
    services.deviceMedia.start(); // titles of a computer that is off leave the libraries, and come back with it
    services.liveTv.start(); // stops converting for screens that went away
    services.backups.start(); // watched titles that were chosen go to another drive
    services.captions.start(); // takes descriptions out of captions, while nobody watches (off until the owner turns it on)
    services.warmup.start(); // home rows and their posters are ready before anyone opens the page
  }
  services.diskWatch.start(); // records free space, for the forecast
  services.history.start(); // a week of load, memory and free space
  services.driveHealth.start(); // asks Windows about each drive
  services.keptCopies.start(); // a daily copy of the other computers' data
  services.alerts.start(); // tells the owner what is wrong, and when it is fixed
  reportCrashes(crashFile, services.notifier).catch((e) => logger.warn('could not report the last crash', { error: describe(e) }));
  services.sourceHealth.start(); // daily: update official plugins, test every source, switch dead ones off
  services.update.scheduleChecks(); // every few hours: is a newer green commit on main? (the owner's Update button)
}

module.exports = { startBackgroundJobs };
