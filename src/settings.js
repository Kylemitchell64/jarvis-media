'use strict';

/**
 * The settings the owner can change from the page, applied at once and saved
 * to jarvis-config.json (and its backup) so they survive a restart. Only
 * plain numbers and switches live here: secrets, access and addresses stay in the file,
 * where a mistake cannot lock the owner out from the page.
 */

const { AppError } = require('./errors');
const { updateConfigFile } = require('./configFile');

/** @typedef {{ section: string, key: string, min: number, max: number }} NumberSetting */

/** Same names and limits as config.js reads them. @type {Record<string, NumberSetting>} */
const NUMBERS = {
  lowDiskGB: { section: 'disk', key: 'lowDiskGB', min: 1, max: 100000 },
  seedRemoveMinutes: { section: 'downloads', key: 'seedRemoveMinutes', min: 0, max: 525600 },
};

/** Switches. @type {Record<string, { section: string, key: string }>} */
const SWITCHES = {
  cleanCaptions: { section: 'captions', key: 'removeDescriptions' },
};

/**
 * @param {object} deps
 * @param {{ lowDiskGB: number, seedRemoveMinutes: number, cleanCaptions?: boolean }} deps.config the values the server started with
 * @param {string} [deps.configFile] jarvis-config.json
 * @param {import('./logger').Logger} [deps.logger]
 */
function createSettings({ config, configFile, logger }) {
  const values = { lowDiskGB: config.lowDiskGB, seedRemoveMinutes: config.seedRemoveMinutes, cleanCaptions: Boolean(config.cleanCaptions) };

  return {
    lowDiskGB: () => values.lowDiskGB,
    seedRemoveMinutes: () => values.seedRemoveMinutes,
    cleanCaptions: () => values.cleanCaptions,
    get: () => ({ ...values }),
    /**
     * Check every field first, so a bad one changes nothing.
     * @param {Record<string, unknown>} patch
     * @returns {{ values: typeof values, saved: boolean }}
     */
    set(patch) {
      /** @type {Record<string, number | boolean>} */
      const next = {};
      for (const [name, raw] of Object.entries(patch || {})) {
        if (Object.hasOwn(SWITCHES, name)) {
          if (typeof raw !== 'boolean') throw new AppError(400, `${name} must be true or false`);
          next[name] = raw;
          continue;
        }
        const rule = NUMBERS[name];
        if (!rule) throw new AppError(400, `Unknown setting: ${name.slice(0, 40)}`);
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < rule.min || raw > rule.max) {
          throw new AppError(400, `${name} must be a whole number from ${rule.min} to ${rule.max}`);
        }
        next[name] = raw;
      }
      // Saved first: when that fails, nothing has changed.
      const saved = Object.keys(next).length > 0 && updateConfigFile(configFile, (cfg) => {
        for (const [name, value] of Object.entries(next)) {
          const { section, key } = NUMBERS[name] || SWITCHES[name];
          cfg[section] = { ...(cfg[section] || {}), [key]: value };
        }
      }, logger);
      Object.assign(values, next);
      if (Object.keys(next).length) logger?.info('settings changed', next);
      return { values: { ...values }, saved };
    },
  };
}

module.exports = { createSettings, NUMBERS };
