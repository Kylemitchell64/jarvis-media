'use strict';

/**
 * `node server.js --check`: verify the configuration and every dependency
 * without starting the server. Prints one line per check and resolves to true
 * only if nothing required is broken.
 *
 * @param {object} deps
 * @param {import('./config').Config} deps.config
 * @param {ReturnType<typeof import('./app').createApp>['services']} deps.services
 * @param {(line: string) => void} [deps.print]
 * @returns {Promise<boolean>}
 */
async function runPreflight({ config, services, print = console.log }) {
  let failed = false;
  /** @param {'ok' | 'warn' | 'fail'} level @param {string} name @param {string} detail */
  const report = (level, name, detail) => {
    if (level === 'fail') failed = true;
    const tag = level === 'ok' ? '[ OK ]' : level === 'warn' ? '[WARN]' : '[FAIL]';
    print(`  ${tag} ${name.padEnd(14)} ${detail}`);
  };
  /** @param {unknown} err */
  const reason = (err) => (err instanceof Error ? err.message : String(err));

  print(`\n  Jarvis Media ${config.version} pre-flight\n`);
  report('ok', 'Config', `port ${config.port}, files in ${config.rootDir}`);
  for (const warning of config.warnings) report('warn', 'Config', warning);

  if (services.tmdb.configured) {
    await services.tmdb.get('/configuration').then(
      () => report('ok', 'TMDB', 'key accepted'),
      (err) => report('fail', 'TMDB', reason(err))
    );
  }

  if (!config.takesDownloads) report('ok', 'Downloads', 'off: this computer only shares its files');
  else await services.qbt.call('/api/v2/app/version').then(
    (version) => {
      if (typeof version === 'string' && /^v?\d/.test(version)) report('ok', 'qBittorrent', `${version} at ${config.qbtBaseUrl}`);
      else report('warn', 'qBittorrent', 'answered, but refused us. Tick "Bypass authentication for clients on localhost" in its Web UI options.');
    },
    (err) => report('warn', 'qBittorrent', `${reason(err)} (${config.qbtBaseUrl})`)
  );

  if (config.mainServer) report('ok', 'Main server', `${config.mainServer} runs Plex; this computer contributes files and downloads`);
  else if (await services.plex.hasToken()) {
    try {
      const prefs = await services.plex.json('/:/prefs');
      const deletion = (prefs.Setting || []).find((/** @type {any} */ s) => s.id === 'allowMediaDeletion');
      report('ok', 'Plex', `reachable at ${config.plexBaseUrl}`);
      if (services.pinGuard.enabled && deletion && !deletion.value) {
        report('warn', 'Plex', 'DELETE_PIN is set but Plex has "Allow media deletion" off (Settings > Library)');
      }
    } catch (err) {
      report('warn', 'Plex', reason(err));
    }
  } else {
    report('warn', 'Plex', 'no sign-in found for this Windows user; the Library tab will be empty');
  }

  const { stack } = services;
  if (stack.error) report('fail', 'Stack', stack.error);
  else if (!stack.services.length) report('warn', 'Stack', 'no stack.json; Jarvis will not start other programs. Run scripts\\configure-stack.ps1');
  else {
    try {
      for (const s of await stack.status()) {
        const state = s.state === 'failed' ? 'not running (Jarvis starts it within a minute of running)' : s.state;
        report(s.state === 'not installed' ? 'warn' : 'ok', 'Stack', `${s.name} (${s.role}): ${state}  [${stack.source}]`);
      }
    } catch (err) {
      report('warn', 'Stack', `could not list processes: ${reason(err)}`);
    }
  }

  await services.diskUsage().then(
    (disk) => report(disk.low ? 'warn' : 'ok', 'Disk', `${disk.freeGB} GB free of ${disk.totalGB} GB on ${config.mediaDrive}`),
    (err) => report('warn', 'Disk', reason(err))
  );

  print(failed ? '\n  Not ready: fix the [FAIL] lines above.\n' : '\n  Ready.\n');
  return !failed;
}

module.exports = { runPreflight };
