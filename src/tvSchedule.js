'use strict';

const fs = require('node:fs');
const { replaceFile, setAside } = require('./replaceFile');

/**
 * What the Live TV channel shows and when: a list that goes on by itself, like
 * a broadcast. The past few hours stay in it, so a screen can go back to where
 * it began. What is coming is chosen at random and written down, so the guide
 * keeps its word when the library changes or Jarvis restarts.
 *
 * Every showing has its ads and their places fixed when it begins. Until then
 * a finished scan for breaks can still move them.
 */

const HOUR = 60 * 60 * 1000;
const PAST_MS = 6 * HOUR;
/** After a longer rest the channel starts anew, in the middle of something. */
const REST_MS = 6 * HOUR;
const AHEAD = 8;
/** One round of ads for each so much of show. */
const AD_ROUND_MS = 30 * 60 * 1000;
const AD_ROUND_SECONDS = 90;
const MAX_MOVIES_A_DAY = 12;
/** The share of the library that has to be shown before something comes back. */
const REMEMBER = 0.6;
/** The share of the ads that has to run before one comes back. Not all, or they would keep the same order. */
const RECENT_ADS = 0.85;
/** Ads that are moved into a program that is on come at least this much later, in seconds. */
const MOVE_AHEAD = 60;

/** @typedef {import('./ads').Ad} Ad */
/** @typedef {{ at: number, seconds: number, ads: Ad[] }} Pod  ads shown at a point in the showing, in seconds of it */
/** @typedef {{ id: string, group: string, movie: boolean, key: string, show: string, season: number, episode: number, title: string, about: string, thumb: string, ms: number, file: string }} Program */
/** @typedef {Program & { start: number, end: number, pods?: Pod[], guessed?: boolean }} Slot  guessed: its ads were placed before its breaks were known */
/** @typedef {{ ads: boolean, adsOff: string[], movies: boolean, moviesPerDay: number, off: string[] }} Settings  adsOff: kinds of ads; off: groups (a show or a film) */

/** @type {Settings} */
const DEFAULTS = { ads: true, adsOff: [], movies: false, moviesPerDay: 2, off: [] };

/** @param {any} given @param {Settings} [base] @returns {Settings} */
function cleanSettings(given, base = DEFAULTS) {
  const flag = (/** @type {'ads' | 'movies'} */ name) => (typeof given?.[name] === 'boolean' ? given[name] : base[name]);
  const names = (/** @type {'adsOff' | 'off'} */ name) => (Array.isArray(given?.[name]) ? [...new Set(given[name].filter((/** @type {unknown} */ v) => typeof v === 'string' && v.length <= 300))].slice(0, 5000) : base[name]);
  const perDay = Number(given?.moviesPerDay);
  return {
    ads: flag('ads'), adsOff: names('adsOff'), movies: flag('movies'), off: names('off'),
    moviesPerDay: Number.isInteger(perDay) && perDay >= 1 && perDay <= MAX_MOVIES_A_DAY ? perDay : base.moviesPerDay,
  };
}

/**
 * The ads of one showing: at its breaks, or after it when fewer than two are
 * known. In one break no two ads are of the same kind, look alike or have the
 * same voice, and one that ran lately only comes back when nothing else fits.
 * @param {Program} program @param {number[]} breaks seconds @param {Ad[]} ads @param {string[]} [recent] ids, oldest first @param {() => number} [random]
 * @returns {Pod[]}
 */
function planAds(program, breaks, ads, recent = [], random = Math.random) {
  if (!ads.length) return [];
  const length = program.ms / 1000;
  const places = breaks.filter((b) => b > 0 && b < length);
  if (places.length < 2) places.push(length);
  const total = (program.ms < AD_ROUND_MS / 2 ? 0.5 : Math.max(1, Math.round(program.ms / AD_ROUND_MS))) * AD_ROUND_SECONDS;
  const queue = ads.map((ad) => ({ ad, at: recent.lastIndexOf(ad.id), luck: random() })).sort((a, b) => a.at - b.at || a.luck - b.luck).map((x) => x.ad);
  /** @type {Pod[]} */
  const pods = [];
  let left = total;
  for (const [i, at] of places.entries()) {
    /** @type {Ad[]} */
    const chosen = [];
    let room = left / (places.length - i);
    for (let n = 0; n < queue.length;) {
      const ad = queue[n];
      if (ad.seconds <= room + 0.5 && !chosen.includes(ad) && !chosen.some((c) => (c.voice && c.voice === ad.voice) || (c.look && (c.look === ad.look || c.kind === ad.kind)))) {
        chosen.push(ad);
        room -= ad.seconds;
        queue.push(...queue.splice(n, 1));
        if (chosen.length >= ads.length) break;
        n = 0;
        if (room < 1) break;
      } else n += 1;
    }
    const seconds = chosen.reduce((sum, ad) => sum + ad.seconds, 0);
    left -= seconds;
    if (chosen.length) pods.push({ at, seconds, ads: chosen });
  }
  return pods;
}

/**
 * Where in the program, or in which ads, a moment falls.
 * @param {{ start: number }} slot @param {Pod[]} pods @param {number} time
 * @returns {{ at: number, pod: number, into: number }} at: seconds into the program; pod: -1 outside ads; into: seconds into the ads
 */
function momentOf(slot, pods, time) {
  let at = (time - slot.start) / 1000;
  for (let i = 0; i < pods.length; i++) {
    if (at < pods[i].at) break;
    if (at < pods[i].at + pods[i].seconds) return { at: pods[i].at, pod: i, into: at - pods[i].at };
    at -= pods[i].seconds;
  }
  return { at, pod: -1, into: 0 };
}

/** @param {Pod[]} pods */
const adMs = (pods) => Math.round(pods.reduce((sum, p) => sum + p.seconds, 0) * 1000);

/**
 * @param {object} deps
 * @param {string} [deps.file] where the list and the settings are kept
 * @param {() => number} [deps.now]
 * @param {() => number} [deps.random]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createTvSchedule({ file, now = Date.now, random = Math.random, logger }) {
  /** @type {Settings} */
  let settings = DEFAULTS;
  /** @type {Slot[]} */
  let slots = [];
  /** Ids of what was shown and of the ads, oldest first. @type {string[]} */
  let recent = [];
  /** @type {string[]} */
  let recentAds = [];
  /** When films began that are no longer in the list. @type {number[]} */
  let films = [];
  let saved = '';

  if (file) {
    try {
      const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
      settings = cleanSettings(kept.settings);
      slots = Array.isArray(kept.slots) ? kept.slots.filter((/** @type {any} */ s) => s?.id && s.end > s.start) : [];
      recent = Array.isArray(kept.recent) ? kept.recent : [];
      recentAds = Array.isArray(kept.recentAds) ? kept.recentAds : [];
      films = Array.isArray(kept.films) ? kept.films : [];
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') setAside(file, err, now(), logger);
    }
  }

  function save() {
    if (!file) return;
    const text = JSON.stringify({ version: 1, settings, slots, recent, recentAds, films });
    if (text === saved) return;
    try { replaceFile(file, text); saved = text; } catch (err) { logger?.warn('the Live TV schedule could not be saved', { error: String(err) }); }
  }

  /** @param {Program[]} programs */
  const allowed = (programs) => programs.filter((p) => !settings.off.includes(p.group) && (!p.movie || settings.movies));
  /** @param {Ad[]} ads */
  const allowedAds = (ads) => (settings.ads ? ads.filter((a) => !settings.adsOff.includes(a.kind)) : []);

  /** Put what follows a slot right after it. @param {number} from */
  function chain(from) {
    for (let i = from; i < slots.length; i++) {
      const length = slots[i].end - slots[i].start;
      slots[i].start = slots[i - 1].end;
      slots[i].end = slots[i].start + length;
    }
  }

  /** @param {Program[]} programs all that may be shown @param {number} at when it will begin @returns {Program} */
  function choose(programs, at) {
    const before = slots[slots.length - 1];
    const movies = programs.filter((p) => p.movie);
    const shows = programs.filter((p) => !p.movie);
    let from = shows.length ? shows : movies;
    if (movies.length && shows.length && !before?.movie) {
      const today = new Date(at).toDateString();
      const shown = [...films, ...slots.filter((s) => s.movie).map((s) => s.start)];
      const last = shown[shown.length - 1];
      const due = !last || at - last >= (24 * HOUR / settings.moviesPerDay) * 0.75;
      if (due && shown.filter((s) => new Date(s).toDateString() === today).length < settings.moviesPerDay) from = movies;
    }
    // A show is chosen first, so one with hundreds of episodes does not fill the day. Not the same one twice in a row.
    /** @type {Map<string, Program[]>} */
    const groups = new Map();
    for (const p of from) groups.set(p.group, [...(groups.get(p.group) || []), p]);
    if (groups.size > 1 && before) groups.delete(before.group);
    const freshest = (/** @type {Program[]} */ list) => {
      const old = Math.min(...list.map((p) => recent.lastIndexOf(p.id)));
      return old < 0 ? list.filter((p) => !recent.includes(p.id)) : list.filter((p) => recent.lastIndexOf(p.id) === old);
    };
    /** @type {[Program[], number][]} */
    const weighed = [...groups.values()].map((list) => [freshest(list), from === movies ? (list.some((p) => !recent.includes(p.id)) ? 1 : 0.01) : Math.sqrt(list.length)]);
    let point = random() * weighed.reduce((sum, [, w]) => sum + w, 0);
    const [list] = weighed.find(([, w]) => (point -= w) <= 0) || weighed[weighed.length - 1];
    return list[Math.min(list.length - 1, Math.floor(random() * list.length))];
  }

  /** @param {Program[]} programs @param {Ad[]} ads @param {number} start */
  function add(programs, ads, start) {
    const p = choose(programs, start);
    slots.push({ ...p, start, end: start + p.ms + (ads.length ? adMs(planAds(p, [], ads, recentAds, random)) : 0) });
    recent = [...recent.filter((id) => id !== p.id), p.id].slice(-Math.max(1, Math.floor(programs.length * REMEMBER)));
  }

  return {
    settings: () => settings,

    /** What is not begun yet is chosen again, so a change is seen at once. @param {any} changes */
    change(changes) {
      settings = cleanSettings(changes, settings);
      slots = slots.filter((s) => s.start <= now());
      const on = slots[slots.length - 1];
      // The ads still to come in what is on now.
      if (on?.pods && !settings.ads && on.end > now()) {
        const { pod, at } = momentOf(on, on.pods, now());
        on.pods = on.pods.filter((p, i) => i === pod || p.at < at);
        on.end = on.start + on.ms + adMs(on.pods);
      }
      save();
      return settings;
    },

    /**
     * The list from what is on now. Fills it up first.
     * @param {Program[]} programs everything there is @param {Ad[]} everyAd
     * @returns {Slot[]}
     */
    line(programs, everyAd) {
      const time = now();
      const may = allowed(programs);
      const ads = allowedAds(everyAd);
      const byId = new Map(may.map((p) => [p.id, p]));
      films = [...films, ...slots.filter((s) => s.movie && s.end <= time - PAST_MS).map((s) => s.start)].filter((at) => at > time - 2 * 24 * HOUR);
      slots = slots.filter((s) => s.end > time - PAST_MS);
      // What is coming but was removed, switched off, or is on a computer that is off now.
      // What has begun stays, but may have to be read from another copy.
      const begun = slots.filter((s) => s.start <= time).map((s) => ({ ...s, ...(byId.has(s.id) && { key: byId.get(s.id)?.key || s.key, file: byId.get(s.id)?.file || '' }) }));
      const coming = slots.filter((s) => s.start > time && byId.has(s.id)).map((s) => ({ ...s, ...byId.get(s.id) }));
      slots = [...begun, ...coming];
      if (begun.length) chain(begun.length);
      else if (slots.length) slots = [];
      if (may.length) {
        const last = slots[slots.length - 1];
        if (!last || time - last.end > REST_MS) {
          slots = [];
          add(may, ads, time);
          const first = slots[0];
          const back = Math.floor(random() * 0.6 * first.ms);
          first.start -= back;
          first.end -= back;
        }
        while (slots.filter((s) => s.end > time).length < AHEAD + 1) add(may, ads, slots[slots.length - 1].end);
      }
      save();
      return slots.filter((s) => s.end > time);
    },

    /** What was on at a moment that line() still knows. @param {number} time */
    at: (time) => slots.find((s) => s.start <= time && s.end > time) || null,

    /** Fix the ads of a slot that begins. @param {Slot} slot @param {number[] | null} breaks null: not known yet @param {Ad[]} everyAd */
    pin(slot, breaks, everyAd) {
      const i = slots.findIndex((s) => s.start === slot.start && s.id === slot.id);
      const mine = slots[i];
      if (!mine) return slot;
      if (!mine.pods) {
        const ads = allowedAds(everyAd);
        mine.guessed = !breaks;
        mine.pods = planAds(mine, breaks || [], ads, recentAds, random);
        mine.end = mine.start + mine.ms + adMs(mine.pods);
        const shown = mine.pods.flatMap((p) => p.ads.map((a) => a.id));
        recentAds = [...recentAds.filter((id) => !shown.includes(id)), ...shown].slice(-Math.max(1, Math.floor(ads.length * RECENT_ADS)));
        chain(i + 1);
        save();
      }
      return mine;
    },

    /**
     * The breaks of what is on were found: the ads after it move to those still to come.
     * What has been shown stays, also for a screen that is behind.
     * @param {string} id @param {number[]} breaks
     */
    found(id, breaks) {
      const time = now();
      const i = slots.findIndex((s) => s.start <= time && s.end > time);
      const on = slots[i];
      if (!on?.guessed || !on.pods || on.id !== id) return;
      on.guessed = false;
      const { at, pod } = momentOf(on, on.pods, time);
      const places = breaks.filter((b) => b > at + MOVE_AHEAD);
      const ads = on.pods.flatMap((p) => p.ads);
      if (pod >= 0 || !places.length || !ads.length) return;
      if (places.length < 2) places.push(on.ms / 1000);
      const each = Math.ceil(ads.length / places.length);
      on.pods = places.map((place, n) => ads.slice(n * each, (n + 1) * each)).map((some, n) => ({ at: places[n], ads: some, seconds: some.reduce((sum, a) => sum + a.seconds, 0) })).filter((p) => p.ads.length);
      save();
    },

    /** End what is on now: the next one begins. */
    skip() {
      const time = now();
      const i = slots.findIndex((s) => s.start <= time && s.end > time);
      if (i < 0 || !slots[i + 1]) return;
      const length = slots[i + 1].end - slots[i + 1].start;
      slots[i].end = time;
      slots[i + 1].start = time;
      slots[i + 1].end = time + length;
      if (slots[i].start === time) slots.splice(i, 1);
      chain(slots.findIndex((s) => s.start === time) + 1);
      save();
    },
  };
}

module.exports = { DEFAULTS, MAX_MOVIES_A_DAY, cleanSettings, createTvSchedule, momentOf, planAds };
