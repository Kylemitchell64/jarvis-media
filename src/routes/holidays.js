'use strict';

const express = require('express');
const { route, intParam } = require('../security');
const { AppError } = require('../errors');
const { HOLIDAYS, IDS, holidayById, activeSeasons, dayOf } = require('../holidays');
const { holidayEpisodes } = require('../holidayShows');

const MAX_SEASON = 200;
const MAX_EPISODE = 999;
const MAX_WANTED = 500;
/** Episodes on a Home row. */
const ROW_SIZE = 30;

/** @param {unknown} value */
function holidayParam(value) {
  const holiday = holidayById(String(value));
  if (!holiday) throw new AppError(404, 'No such holiday');
  return holiday.id;
}

/**
 * Holiday episodes. Reading, being asked and each person's own setting are for
 * members too; corrections by hand and adding are the owner's (src/access.js).
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../holidayStore').createHolidayStore>} deps.store
 * @param {ReturnType<typeof import('../holidayShows').createHolidayScanner>} deps.scanner
 * @param {ReturnType<typeof import('../holidayShows').createWatchedShows>} deps.watched
 * @param {ReturnType<typeof import('../holidayQueue').createHolidayQueue>} deps.queue
 * @param {() => number} [deps.now]
 */
function holidayRoutes({ store, scanner, watched, queue, now = Date.now }) {
  const router = express.Router();
  /** @param {string} holiday @param {{ off: boolean, offHolidays: string[] }} setting */
  const wanted = (holiday, setting) => !setting.off && !setting.offHolidays.includes(holiday);

  /**
   * The shows a person watches that have episodes for a holiday, as far as they
   * have been read.
   * @param {import('../access').User} user @param {string} holiday
   */
  async function listFor(user, holiday) {
    const { ids, library } = await watched.forUser(user);
    const scanning = scanner.ensure(ids);
    const corrections = await store.corrections(holiday);
    const shows = ids.flatMap((id) => {
      const scan = scanner.get(id);
      if (!scan) return [];
      const { episodes, removed } = holidayEpisodes(scan, holiday, corrections[id], library);
      if (!episodes.length && !removed.length) return [];
      return [{ tmdbId: id, title: scan.title, year: scan.year, poster_path: scan.poster_path, episodes, removed }];
    }).sort((a, b) => a.title.localeCompare(b.title));
    return { shows, scanning };
  }

  // What the page needs on every visit: the season's icon, the question that is
  // due, and the episodes for the Home rows.
  router.get('/holidays', route(async (_req, res) => {
    const user = res.locals.user;
    const today = dayOf(now());
    const setting = await store.setting(user.id);
    const active = activeSeasons(today).filter((s) => wanted(s.id, setting));
    const current = active.find((s) => s.id === 'christmas') ?? active[0] ?? null;
    const settings = { ...setting, holidays: HOLIDAYS.map((h) => ({ id: h.id, name: h.name })) };
    if (!current) return res.json({ current, active, question: null, rows: [], scanning: 0, settings });

    /** @type {Map<string, Awaited<ReturnType<typeof listFor>> | null>} */
    const lists = new Map();
    /** @param {string} holiday */
    const listOf = async (holiday) => {
      if (!lists.has(holiday)) lists.set(holiday, await listFor(user, holiday).catch(() => null));
      return lists.get(holiday);
    };
    const scanning = (await listOf(current.id))?.scanning ?? 0;

    const rows = [];
    for (const season of [current, ...active.filter((s) => s !== current && s.id === 'hanukkah')]) {
      const there = ((await listOf(season.id))?.shows ?? []).flatMap((s) => s.episodes.filter((e) => e.key && e.sure).map((e) => ({ ...e, showTitle: s.title })));
      if (there.length) rows.push({ holiday: season.id, name: season.name, episodes: there.slice(0, ROW_SIZE) });
    }

    // Asked only once every show has been read, so the numbers in it are whole.
    /** @type {{ holiday: string, name: string, phase: string, daysUntil: number, id: string, have: number, missing: number } | null} */
    let question = null;
    for (const season of scanning ? [] : active) {
      if (!season.phase) continue;
      const id = `${season.id}:${season.year}:${season.phase}`;
      if (await store.wasAsked(user.id, id)) continue;
      const episodes = ((await listOf(season.id))?.shows ?? []).flatMap((s) => s.episodes.filter((e) => e.sure));
      if (!episodes.length) continue;
      const have = episodes.filter((e) => e.key).length;
      // A week before is about adding: nothing to add, nothing to ask.
      if (season.phase === 'before' && have === episodes.length) continue;
      question = { holiday: season.id, name: season.name, phase: season.phase, daysUntil: season.daysUntil, id, have, missing: episodes.length - have };
      break;
    }
    res.json({ current, active, question, rows, scanning, settings });
  }));

  // Claimed as it is shown, so one device asks and the others do not.
  router.post('/holidays/asked', route(async (req, res) => {
    const id = String(req.body?.id ?? '');
    const due = activeSeasons(dayOf(now())).some((s) => s.phase && id === `${s.id}:${s.year}:${s.phase}`);
    res.json({ ask: due && await store.claim(res.locals.user.id, id) });
  }));

  router.put('/holidays/settings', route(async (req, res) => {
    const { off, offHolidays } = req.body ?? {};
    if (typeof off !== 'boolean' || !Array.isArray(offHolidays) || !offHolidays.every((h) => IDS.includes(h))) {
      throw new AppError(400, 'off must be true or false, and offHolidays a list of holidays');
    }
    res.json(await store.setSetting(res.locals.user.id, { off, offHolidays: [...new Set(offHolidays)] }));
  }));

  // One show's holidays, for the buttons on its page. The owner gets those without episodes too, to add one by hand.
  router.get('/holidays/shows/:tmdbId', route(async (req, res) => {
    const id = intParam(req.params.tmdbId, 'show id');
    // Without Plex the buttons are still right; only what is there is not known, and they do not say.
    const [scan, library] = await Promise.all([scanner.of(id), watched.library().catch(() => null)]);
    const current = activeSeasons(dayOf(now())).map((s) => s.id);
    const holidays = await Promise.all(HOLIDAYS.map(async (h) => {
      const { episodes, removed } = holidayEpisodes(scan ?? undefined, h.id, (await store.corrections(h.id))[id], library);
      return { id: h.id, name: h.name, count: episodes.length, removed: removed.length, inSeason: current.includes(h.id) };
    }));
    res.json({ holidays: res.locals.user.role === 'owner' ? holidays : holidays.filter((h) => h.count) });
  }));

  router.get('/holidays/shows/:tmdbId/season/:season', route(async (req, res) => {
    const id = intParam(req.params.tmdbId, 'show id');
    const season = intParam(req.params.season, 'season', { min: 0, max: MAX_SEASON });
    res.json({ episodes: await scanner.season(id, season) });
  }));

  // The holiday's page: every show watched, or one show from its own page.
  router.get('/holidays/:holiday/episodes', route(async (req, res) => {
    const holiday = holidayParam(req.params.holiday);
    const name = /** @type {string} */ (holidayById(holiday)?.name);
    if (req.query.show === undefined) return res.json({ holiday, name, ...await listFor(res.locals.user, holiday) });
    const id = intParam(req.query.show, 'show id');
    const [scan, library, corrections] = await Promise.all([scanner.of(id), watched.library(), store.corrections(holiday)]);
    if (!scan) throw new AppError(502, 'TMDB did not give that show. Try again.');
    const { episodes, removed } = holidayEpisodes(scan, holiday, corrections[id], library);
    const seasons = Object.keys(scan.aired).map(Number).filter((n) => scan.aired[n]);
    res.json({ holiday, name, scanning: 0, shows: [{ tmdbId: id, title: scan.title, year: scan.year, poster_path: scan.poster_path, episodes, removed, seasons }] });
  }));

  // By hand: this episode is, or is not, about the holiday.
  router.put('/holidays/:holiday/episodes/:tmdbId/:season/:episode', route(async (req, res) => {
    const holiday = holidayParam(req.params.holiday);
    const id = intParam(req.params.tmdbId, 'show id');
    const season = intParam(req.params.season, 'season', { min: 0, max: MAX_SEASON });
    const number = intParam(req.params.episode, 'episode', { min: 1, max: MAX_EPISODE });
    if (typeof req.body?.holiday !== 'boolean') throw new AppError(400, 'holiday must be true or false');
    const episode = (await scanner.season(id, season)).find((/** @type {{ episode: number }} */ e) => e.episode === number);
    if (!episode) throw new AppError(404, 'TMDB has no such episode');
    await scanner.of(id);
    await store.correct(holiday, id, episode, req.body.holiday);
    res.json({ success: true });
  }));

  // Find downloads for the chosen episodes that are missing.
  router.post('/holidays/:holiday/plan', route(async (req, res) => {
    const holiday = holidayParam(req.params.holiday);
    const chosen = Array.isArray(req.body?.episodes) ? req.body.episodes.slice(0, MAX_WANTED) : [];
    const [library, corrections] = await Promise.all([watched.library(), store.corrections(holiday)]);
    /** @type {Map<string, import('../holidayQueue').Wanted>} */
    const seasons = new Map();
    for (const pick of chosen) {
      const id = Number(pick?.tmdbId);
      const scan = scanner.get(id);
      const episode = holidayEpisodes(scan, holiday, corrections[id], library).episodes
        .find((e) => e.season === Number(pick?.season) && e.episode === Number(pick?.episode));
      if (!scan || !episode || episode.key) continue; // not one of this holiday's, or there already
      const key = `${id}.${episode.season}`;
      const entry = seasons.get(key) ?? {
        tmdbId: id, title: scan.title, year: scan.year, country: scan.country, season: episode.season, episodes: [], aired: scan.aired[episode.season] ?? 0,
      };
      if (!entry.episodes.includes(episode.episode)) entry.episodes.push(episode.episode);
      seasons.set(key, entry);
    }
    if (!seasons.size) throw new AppError(400, 'Nothing chosen is missing');
    res.status(202).json(queue.plan([...seasons.values()]));
  }));

  router.get('/holidays/plan/:id', route(async (req, res) => {
    res.json(queue.status(String(req.params.id)));
  }));

  router.post('/holidays/plan/:id/add', route(async (req, res) => {
    res.status(202).json(queue.add(String(req.params.id), req.body?.computer));
  }));

  router.delete('/holidays/plan/:id', route(async (req, res) => {
    queue.cancel(String(req.params.id));
    res.json({ success: true });
  }));

  return router;
}

module.exports = { holidayRoutes };
