'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const { AppError, UpstreamError } = require('./errors');

/**
 * Live TV: the library's episodes as one channel that is always on.
 *
 * Nothing is stored. The order is a shuffle made from the episodes' own names,
 * and the clock says how far into it "now" is, so every screen that tunes in
 * lands on the same moment, on this computer and on any other with the same
 * episodes. Plex turns the episode into a stream every browser can play; the
 * page only ever sees Jarvis addresses (routes/livetv.js).
 *
 * When there are ads (ads.js), every episode gets the same time for them. They
 * play where the show once cut to commercials, when a scan has found those
 * points (adbreaks.js), and after the episode when not. The time does not
 * depend on the scan, so a finished scan never shifts the channel.
 */

const EPISODES_MS = 10 * 60 * 1000;
const MIN_EPISODE_MS = 60 * 1000;
const NEXT_SHOWN = 5;
/** Each screen can cost a conversion, and the PC has other work. */
const MAX_SCREENS = 3;
/** A player asks for the next piece every few seconds, or up to a minute apart when it has saved ahead. */
const IDLE_MS = 3 * 60 * 1000;
/** Too close to the end to be worth starting. */
const SKIP_ENDING_MS = 5 * 1000;
const PIECE_TIMEOUT_MS = 30 * 1000;
/** A small processor cannot convert full HD as fast as it plays. */
const SMALL_PC_CORES = 4;
/** Ads for each episode, shared out over its breaks in steps. */
const AD_SECONDS = 90;
const AD_STEP_SECONDS = 15;
/** How many of the coming episodes are scanned for breaks, and how often that is looked at. */
const SCAN_AHEAD = 6;
const SCAN_CHECK_MS = 10 * 60 * 1000;
const TRANSCODER = '/video/:/transcode/universal';

/** @typedef {{ id: string, key: string, show: string, season: number, episode: number, title: string, thumb: string, ms: number, file: string }} Episode */
/** @typedef {Episode & { start: number, end: number }} Slot */
/** @typedef {{ at: number, seconds: number, ads: import('./ads').Ad[] }} Pod  ads shown at a point in the episode */

/** @param {string} text */
const hash = (text) => crypto.createHash('sha1').update(text).digest('hex');

/**
 * One round of the channel: every episode once. No show follows itself while
 * another one is left.
 * @param {Episode[]} episodes @param {number} round
 * @returns {Episode[]}
 */
function shuffle(episodes, round) {
  const left = episodes.map((e) => ({ e, h: hash(`${round}|${e.id}`) })).sort((a, b) => (a.h < b.h ? -1 : 1)).map((x) => x.e);
  /** @type {Episode[]} */
  const out = [];
  while (left.length) {
    const last = out[out.length - 1]?.show;
    const i = left.findIndex((e) => e.show !== last);
    out.push(...left.splice(Math.max(i, 0), 1));
  }
  return out;
}

/**
 * What is on at a moment, and after it.
 * @param {Episode[]} episodes @param {number} at @param {number} count
 * @param {number} [extra] ms after each episode's own length, for ads
 * @returns {Slot[]}
 */
function lineup(episodes, at, count, extra = 0) {
  const total = episodes.reduce((sum, e) => sum + e.ms + extra, 0);
  if (!total) return [];
  /** @type {Slot[]} */
  const slots = [];
  let round = Math.floor(at / total);
  let start = round * total;
  while (slots.length < count) {
    for (const e of shuffle(episodes, round)) {
      const end = start + e.ms + extra;
      if (end > at && slots.length < count) slots.push({ ...e, start, end });
      start = end;
    }
    round += 1;
  }
  return slots;
}

/**
 * Where the ads of one showing go, and which ones. An episode with one known
 * break or none has the rest after it ends. An ad comes back only when all
 * others that fit were used.
 * @param {Slot} slot @param {number[]} breaks seconds @param {import('./ads').Ad[]} ads
 * @returns {Pod[]}
 */
function planAds(slot, breaks, ads) {
  if (!ads.length) return [];
  const length = slot.ms / 1000;
  const places = breaks.filter((b) => b > 0 && b < length);
  if (places.length < 2) places.push(length);
  const steps = AD_SECONDS / AD_STEP_SECONDS;
  const queue = ads.map((ad) => ({ ad, h: hash(`${slot.start}|${ad.id}`) })).sort((a, b) => (a.h < b.h ? -1 : 1)).map((x) => x.ad);
  return places.slice(0, steps).map((at, i, all) => {
    const seconds = (Math.floor(steps / all.length) + (i < steps % all.length ? 1 : 0)) * AD_STEP_SECONDS;
    /** @type {import('./ads').Ad[]} */
    const chosen = [];
    let left = seconds;
    for (;;) {
      const next = queue.findIndex((ad) => ad.seconds <= left + 0.1 && !chosen.includes(ad));
      if (next < 0) break;
      const [ad] = queue.splice(next, 1);
      queue.push(ad);
      chosen.push(ad);
      left -= ad.seconds;
    }
    return { at, seconds, ads: chosen };
  });
}

/**
 * Where in the episode, or in which ads, a moment falls.
 * @param {Slot} slot @param {Pod[]} pods @param {number} time
 * @returns {{ at: number, pod: number, into: number }} at: seconds into the episode; pod: -1 outside ads; into: seconds into the ads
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

/** @param {any} item @param {string} file @returns {Episode | null} */
function episodeOf(item, file) {
  const season = Number(item.parentIndex);
  const episode = Number(item.index);
  const ms = Math.round((Number(item.duration) || 0) / 1000) * 1000;
  // Season 0 is extras: trailers, interviews, bloopers.
  if (!(season > 0) || !(episode > 0) || ms < MIN_EPISODE_MS || !/^\d+$/.test(String(item.ratingKey))) return null;
  const show = String(item.grandparentTitle || 'Untitled');
  return {
    id: `${show.toLowerCase()}|${season}|${episode}`,
    key: String(item.ratingKey), show, season, episode, title: String(item.title || ''),
    thumb: String(item.grandparentThumb || item.thumb || ''), ms, file,
  };
}

/**
 * Plex lists the whole episode, with empty pieces up to the point it was asked
 * to start from, and browsers fetch those one by one before showing anything.
 * This keeps the list from the piece that holds that point.
 * @param {string} list @param {number} offset seconds
 * @returns {{ list: string, start: number }} start: seconds into the episode where the list now begins
 */
function trimList(list, offset) {
  const lines = list.split(/\r?\n/);
  const head = lines.slice(0, Math.max(0, lines.findIndex((l) => l.startsWith('#EXTINF:'))));
  let start = 0;
  let skipped = 0;
  for (let i = head.length; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXTINF:')) continue;
    const seconds = parseFloat(lines[i].slice('#EXTINF:'.length));
    if (!(seconds > 0)) break;
    if (start + seconds > offset) {
      const kept = head.filter((l) => !/^#EXT-X-(START|MEDIA-SEQUENCE):/.test(l));
      return { list: [...kept, `#EXT-X-MEDIA-SEQUENCE:${skipped}`, ...lines.slice(i)].join('\n'), start };
    }
    start += seconds;
    skipped += 1;
  }
  return { list, start: 0 }; // not a list we know: leave it alone
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {(files: string[]) => boolean} [deps.isHidden] files on a computer that is off
 * @param {Pick<ReturnType<typeof import('./ads').createAds>, 'list'>} [deps.ads]
 * @param {Pick<ReturnType<typeof import('./adbreaks').createAdBreakScanner>, 'saved' | 'scanEpisode'>} [deps.breaks]
 * @param {() => number} [deps.now]
 * @param {number} [deps.cores]
 */
function createLiveTv({ plex, isHidden = () => false, ads, breaks, now = Date.now, cores = os.cpus().length }) {
  /** @type {{ at: number, items: any[] } | null} */
  let cache = null;
  /** @type {Map<string, { user: string, usedAt: number, list: string }>} */
  const screens = new Map();
  /** Screens still choosing their episode: they count for the limit too. */
  let tuning = 0;
  let scanCheckedAt = -Infinity;
  let scanning = false;

  /** @returns {Promise<Episode[]>} */
  async function episodes() {
    if (!cache || now() - cache.at > EPISODES_MS) {
      const sections = (await plex.json('/library/sections')).Directory || [];
      const lists = await Promise.all(sections
        .filter((/** @type {any} */ s) => s.type === 'show' && /^\d+$/.test(String(s.key)))
        .map(async (/** @type {any} */ s) => (await plex.json(`/library/sections/${s.key}/all?type=4`)).Metadata || []));
      cache = { at: now(), items: lists.flat() };
    }
    /** @type {Map<string, Episode>} */
    const found = new Map();
    for (const item of cache.items) {
      const files = (item.Media || []).flatMap((/** @type {any} */ m) => m.Part || []).map((/** @type {any} */ p) => String(p.file || '')).filter(Boolean);
      const e = isHidden(files) ? null : episodeOf(item, files[0] || '');
      if (e && !found.has(e.id)) found.set(e.id, e); // a second copy is not shown twice
    }
    return [...found.values()];
  }

  /** @param {number} count */
  async function schedule(count) {
    const [list, spots] = await Promise.all([episodes(), ads ? ads.list() : []]);
    return { slots: lineup(list, now(), count, spots.length ? AD_SECONDS * 1000 : 0), spots };
  }

  /**
   * Look for breaks in the coming episodes. Called when someone opens Live TV,
   * so nothing is read from the drive while nobody uses it.
   */
  async function scanAhead() {
    if (!breaks || scanning || now() - scanCheckedAt < SCAN_CHECK_MS) return;
    scanning = true;
    scanCheckedAt = now();
    try {
      const { slots, spots } = await schedule(SCAN_AHEAD);
      if (!spots.length) return;
      for (const { file } of slots) {
        if (screens.size > 1) return; // conversions need the processor more
        // A file that cannot be scanned has its ads at the end.
        if (file) await breaks.scanEpisode(file).catch(() => undefined);
      }
    } finally {
      scanning = false;
    }
  }

  /** Plex keeps one conversion per client name, so each screen is its own client. @param {string} id */
  const headers = (id) => ({
    Accept: '*/*',
    'X-Plex-Client-Identifier': id,
    'X-Plex-Session-Identifier': id,
    'X-Plex-Product': 'Jarvis Media',
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac)',
  });

  /** @param {string} id */
  async function end(id) {
    if (!screens.delete(id)) return;
    await plex.raw(`${TRANSCODER}/stop?session=${id}`, { headers: headers(id), retries: 0 }).then((res) => res.arrayBuffer()).catch(() => undefined);
  }

  /** Stop converting for screens that went away without saying so. */
  async function sweep() {
    await Promise.all([...screens].filter(([, s]) => now() - s.usedAt > IDLE_MS).map(([id]) => end(id)));
  }

  /** @param {string} id @param {string} user */
  function screen(id, user) {
    const s = screens.get(id);
    if (!s || s.user !== user) throw new AppError(404, 'That stream has ended.');
    s.usedAt = now();
    return s;
  }

  return {
    async guide() {
      const { slots } = await schedule(NEXT_SHOWN + 1);
      scanAhead().catch(() => undefined);
      return { time: now(), now: slots[0] || null, next: slots.slice(1) };
    },

    /** Start a stream at the channel's current moment. @param {string} user */
    async tune(user) {
      await sweep();
      if (screens.size + tuning >= MAX_SCREENS) throw new AppError(503, `Live TV is already playing on ${MAX_SCREENS} screens. Close one first.`);
      const id = `jarvis-tv-${crypto.randomBytes(12).toString('hex')}`;
      const mine = { user, usedAt: now(), list: '' };
      let slot, pods, moment;
      tuning += 1;
      try {
        const { slots, spots } = await schedule(2);
        if (!slots.length) throw new AppError(404, 'There are no episodes to show yet. Live TV plays the shows in your library.');
        slot = slots[0].end - now() > SKIP_ENDING_MS ? slots[0] : slots[1];
        pods = planAds(slot, (slot.file && await breaks?.saved(slot.file)) || [], spots);
        moment = momentOf(slot, pods, now());
        // During the ads after an episode there is nothing left of it to convert.
        if (moment.pod >= 0 && moment.at >= slot.ms / 1000) return { id: '', start: 0, slot, pods, moment, time: now() };
        mine.usedAt = now();
        screens.set(id, mine);
      } finally {
        tuning -= 1;
      }
      const offset = Math.max(0, Math.floor(moment.at));
      const small = cores <= SMALL_PC_CORES;
      const query = new URLSearchParams({
        path: `/library/metadata/${slot.key}`, mediaIndex: '0', partIndex: '0', protocol: 'hls', offset: String(offset), fastSeek: '1',
        directPlay: '0', directStream: '1', directStreamAudio: '1', subtitles: 'none', location: 'lan', videoQuality: '100',
        videoResolution: small ? '1280x720' : '1920x1080', maxVideoBitrate: small ? '4000' : '8000', session: id,
      });
      /** @type {number} */
      let start;
      try {
        for (const step of [`decision?${query}`, `start.m3u8?${query}`, `session/${id}/base/index.m3u8`]) {
          const res = await plex.raw(`${TRANSCODER}/${step}`, { headers: headers(id), retries: 0, timeoutMs: PIECE_TIMEOUT_MS });
          mine.list = await res.text();
          if (!res.ok) throw new UpstreamError('Plex', 'Plex could not start that episode');
        }
        ({ list: mine.list, start } = trimList(mine.list, offset));
      } catch (err) {
        await end(id);
        throw err;
      }
      return { id, start, slot, pods, moment, time: now() };
    },

    /** @param {string} id @param {string} user */
    list: (id, user) => screen(id, user).list,

    /** @param {string} id @param {string} user @param {string} file checked by the route */
    async piece(id, user, file) {
      screen(id, user);
      return plex.raw(`${TRANSCODER}/session/${id}/base/${file}`, { headers: headers(id), stream: true, timeoutMs: PIECE_TIMEOUT_MS });
    },

    /** @param {string} id @param {string} user */
    async stop(id, user) {
      if (screens.get(id)?.user === user) await end(id);
    },

    sweep,
    start() {
      setInterval(sweep, IDLE_MS / 3).unref();
    },
  };
}

module.exports = { createLiveTv, lineup, momentOf, planAds, shuffle, trimList };
