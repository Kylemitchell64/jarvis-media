'use strict';

const express = require('express');
const { spawn } = require('node:child_process');
const { AppError } = require('../errors');

/** The script a spare Linux computer runs, as committed: a Windows checkout has other line endings. */
const LINUX_SCRIPT = 'server-tools/linux/setup-spare.sh';
const NO_GIT = 'This copy of Jarvis was not installed with git, so it cannot be copied from here. Use another of your computers.';

/**
 * Jarvis itself, for setting up another computer from this one (docs/DEVICES.md):
 * no GitHub sign-in needed. Owner only, because it is not in the access rules.
 * Git sends committed files and nothing else, so no config, key or data can be
 * in it.
 *
 * @param {object} deps
 * @param {string} deps.rootDir
 */
function setupRoutes({ rootDir }) {
  const router = express.Router();

  /** Send what git prints. @param {string} type @param {string[]} args @param {import('express').Response} res @param {import('express').NextFunction} next */
  function sendGit(type, args, res, next) {
    const git = spawn('git', args, { cwd: rootDir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    git.on('error', () => { if (!res.headersSent) next(new AppError(409, NO_GIT)); });
    // Headers go out with the first byte, so a git that fails can still give an error.
    git.stdout.once('data', (first) => {
      res.type(type).set('Cache-Control', 'no-store');
      res.write(first);
      git.stdout.pipe(res, { end: false });
    });
    git.on('close', (code) => {
      if (!res.headersSent) next(new AppError(409, NO_GIT));
      else if (code) res.destroy(); // cut short: the other side must not take it for whole
      else res.end();
    });
    res.on('close', () => git.kill());
  }

  router.get('/setup/jarvis.tar.gz', (_req, res, next) => {
    const git = spawn('git', ['rev-parse', 'HEAD'], { cwd: rootDir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let commit = '';
    git.stdout.on('data', (d) => { commit += d; });
    git.on('error', () => next(new AppError(409, NO_GIT)));
    git.on('close', (code) => {
      if (code === null || code < 0) return; // the error above said it
      commit = commit.trim();
      if (code || !/^[0-9a-f]{40,64}$/.test(commit)) return next(new AppError(409, NO_GIT));
      sendGit('application/gzip', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar.gz', `--add-virtual-file=COMMIT:${commit}`, commit], res, next);
    });
  });

  router.get('/setup/linux.sh', (_req, res, next) => {
    sendGit('text/plain', ['show', `HEAD:${LINUX_SCRIPT}`], res, next);
  });

  return router;
}

module.exports = { setupRoutes };
