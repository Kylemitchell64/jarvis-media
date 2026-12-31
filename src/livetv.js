'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { AppError, UpstreamError } = require('./errors');
const { createTvSchedule, momentOf } = require('./tvSchedule');

/**
 * Live TV: the library as one channel that is always on. What it shows and when
 * is in tvSchedule.js; this turns a moment of it into a stream every browser
 * plays. The graphics chip converts when there is one (tvStream.js), Plex when
 * not. The page only ever sees Jarvis addresses (routes/livetv.js).
 *
 * A screen may ask for an earlier moment, to go back or to go on after a pause.
 *
 * Ads (ads.js) play where the show once cut to commercials (adbreaks.js). The
 * search for those places runs only while somebody watches, for the next few
 * shows, slowly, and stops with the last screen.
 */

const LIBRARY_MS = 10 * 60 * 1000;
const MIN_LENGTH_MS = 60 * 1000;
const NEXT_SHOWN = 5;
/** Each screen can cost a conversion, and the PC has other work. */
const MAX_SCREENS = 3;
/** A player asks for the next piece every few seconds, or says once a minute that it is paused. */
const IDLE_MS = 3 * 60 * 1000;
/** Too close to the end to be worth starting. */
const SKIP_ENDING_MS = 5 * 1000;
/** How far after "now" a screen may ask for: its episode ended a moment early. */
const EARLY_MS = 60 * 1000;
const PIECE_TIMEOUT_MS = 30 * 1000;
/** A small processor cannot convert full HD as fast as it plays, and 4K not at all. */
const SMALL_PC_CORES = 4;
/** The search for breaks waits until the picture has a good start. */
const SEARCH_AFTER_MS = 45 * 1000;
const SEARCH_AHEAD = 2;
const TRANSCODER = '/video/:/transcode/universal';
/** Files another computer shares (deviceMedia.js). Reading one hangs when that computer was just switched off. */
const SHARED = /^\/mnt\/jarvis\/([^/]+)\//;
const READ_WAIT_MS = 4 * 1000;
/** A computer that did not give its file is left alone this long. */
const SILENT_MS = 60 * 1000;
/** Programs passed over in one go before giving up. */
const PASS_OVER = 5;

/** @typedef {import('./tvSchedule').Program} Program */
/** @typedef {import('./tvSchedule').Slot} Slot */

/** @param {any} item @returns {Program | null} */
function programOf(item) {
  const movie = item.type === 'movie';
  const season = Number(item.parentIndex) || 0;
  const episode = Number(item.index) || 0;
  const ms = Math.round((Number(item.duration) || 0) / 1000) * 1000;
  if (ms < MIN_LENGTH_MS || !/^\d+$/.test(String(item.ratingKey))) return null;
  const common = { key: String(item.ratingKey), title: String(item.title || ''), about: String(item.summary || '').slice(0, 400), ms, file: '', movie };
  if (movie) {
    const id = `movie|${common.title.toLowerCase()}|${item.year || ''}`;
    return { ...common, id, group: id, show: common.title, title: item.year ? String(item.year) : '', season: 0, episode: 0, thumb: String(item.thumb || '') };
  }
  // Season 0 is extras: trailers, interviews, bloopers.
  if (!(season > 0) || !(episode > 0)) return null;
  const show = String(item.grandparentTitle || 'Untitled');
  return { ...common, id: `${show.toLowerCase()}|${season}|${episode}`, group: show.toLowerCase(), show, season, episode, thumb: String(item.grandparentThumb || item.thumb || '') };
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
 * @param {ReturnType<typeof createTvSchedule>} [deps.schedule]
 * @param {(files: string[]) => boolean} [deps.isHidden] files on a computer that is off
 * @param {Pick<ReturnType<typeof import('./ads').createAds>, 'list'>} [deps.ads]
 * @param {Pick<ReturnType<typeof import('./adbreaks').createAdBreakScanner>, 'saved' | 'scanEpisode'>} [deps.breaks]
 * @param {Pick<ReturnType<typeof import('./tvStream').createTvStream>, 'open' | 'clean' | 'device'>} [deps.converter]
 * @param {() => number} [deps.now]
 * @param {number} [deps.cores]
 * @param {number} [deps.searchAfterMs]
 * @param {(file: string) => Promise<unknown>} [deps.read] fails when the file cannot be read
 * @param {number} [deps.readWaitMs]
 */
function createLiveTv({ plex, isHidden = () => false, ads, breaks, converter, now = Date.now, schedule = createTvSchedule({ now }), cores = os.cpus().length, searchAfterMs = SEARCH_AFTER_MS, read = (file) => fs.promises.access(file, fs.constants.R_OK), readWaitMs = READ_WAIT_MS }) {
  const small = cores <= SMALL_PC_CORES;
  /** @type {{ at: number, items: any[] } | null} */
  let cache = null;
  /** @type {Map<string, { user: string, usedAt: number, list: string, own: import('./tvStream').Stream | null }>} */
  const screens = new Map();
  /** Screens still choosing what to show: they count for the limit too. */
  let tuning = 0;
  /** @type {AbortController | null} */
  let search = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let searchTimer;

  /** Computers that did not give a file, and until when they are passed over. @type {Map<string, number>} */
  const silent = new Map();
  /** @param {string} file */
  const isAway = (file) => (silent.get(SHARED.exec(file)?.[1] || '') || 0) > now() || isHidden([file]);

  /** Jarvis hears only after a while that a computer went off. @param {string} file */
  async function canRead(file) {
    const from = SHARED.exec(file)?.[1];
    if (!from) return true;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), readWaitMs); });
    const ok = await Promise.race([read(file).then(() => true, () => false), late]);
    clearTimeout(timer);
    if (!ok) silent.set(from, now() + SILENT_MS);
    return ok;
  }

  /** Everything Plex has that this computer can show. @returns {Promise<Program[]>} */
  async function library() {
    if (!cache || now() - cache.at > LIBRARY_MS) {
      const sections = (await plex.json('/library/sections')).Directory || [];
      const lists = await Promise.all(sections
        .filter((/** @type {any} */ s) => (s.type === 'show' || s.type === 'movie') && /^\d+$/.test(String(s.key)))
        .map(async (/** @type {any} */ s) => ((await plex.json(`/library/sections/${s.key}/all?type=${s.type === 'show' ? 4 : 1}`)).Metadata || [])
          .map((/** @type {any} */ item) => ({ ...item, type: s.type === 'show' ? 'episode' : 'movie' }))));
      cache = { at: now(), items: lists.flat() };
    }
    /** @type {Map<string, Program>} */
    const found = new Map();
    for (const item of cache.items) {
      const media = (item.Media || []).filter((/** @type {any} */ m) => !small || m.videoResolution !== '4k');
      if (item.Media?.length && !media.length) continue;
      const files = media.flatMap((/** @type {any} */ m) => m.Part || []).map((/** @type {any} */ p) => String(p.file || '')).filter(Boolean);
      const here = files.filter((/** @type {string} */ f) => !isAway(f));
      const p = files.length && !here.length ? null : programOf(item);
      if (!p) continue;
      // Its own copy before one that has to come from another computer.
      const file = here.find((/** @type {string} */ f) => !SHARED.test(f)) || here[0] || '';
      const known = found.get(p.id); // a second copy is not shown twice
      if (!known || (SHARED.test(known.file) && file && !SHARED.test(file))) found.set(p.id, { ...p, file });
    }
    return [...found.values()];
  }

  async function lineup() {
    const [programs, spots] = await Promise.all([library(), ads ? ads.list() : []]);
    return { slots: schedule.line(programs, spots), spots, programs };
  }

  /** Look for breaks in what comes next, while somebody watches. */
  async function searchAhead() {
    if (!breaks || search || !screens.size || !schedule.settings().ads) return;
    // Plex converts on the processor, and a small one has nothing to spare then.
    if (small && [...screens.values()].some((s) => !s.own)) return;
    const mine = new AbortController();
    search = mine;
    try {
      const { slots, spots } = await lineup();
      if (!spots.length) return;
      // What is on first: its ads can still move from the end to its breaks.
      for (const { id, file, movie } of slots.slice(0, SEARCH_AHEAD + 1)) {
        if (mine.signal.aborted) return;
        if (!file) continue;
        // One that cannot be read has its ads at the end.
        await breaks.scanEpisode(file, { signal: mine.signal }).catch(() => undefined);
        const found = await breaks.saved(file, movie);
        if (found) schedule.found(id, found);
      }
    } finally {
      if (search === mine) search = null;
    }
  }
  function searchSoon() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchAhead().catch(() => undefined); }, searchAfterMs);
    searchTimer.unref();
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
    const s = screens.get(id);
    if (!screens.delete(id)) return;
    if (!screens.size && !tuning) {
      clearTimeout(searchTimer);
      search?.abort();
      search = null;
    }
    if (s?.own) await s.own.close();
    else await plex.raw(`${TRANSCODER}/stop?session=${id}`, { headers: headers(id), retries: 0 }).then((res) => res.arrayBuffer()).catch(() => undefined);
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

  /** What was on at a moment, with its ads fixed. @param {number | undefined} asked */
  async function find(asked) {
    let { slots, spots, programs } = await lineup();
    const nothing = () => new AppError(404, 'There is nothing to show yet. Live TV plays the shows in your library; the owner chooses which in Settings.');
    if (!slots.length) throw nothing();
    let time = Math.min(Number.isFinite(asked) ? Number(asked) : now(), now() + EARLY_MS);
    // Twice: the first one may be about to end.
    for (let tries = 0, passed = 0; ; tries++) {
      const on = schedule.at(time) || slots[0];
      const program = programs.find((p) => p.id === on.id);
      if (!program || !(await canRead(program.file))) {
        // It is on a computer that is off: the channel moves on for everybody.
        if (++passed > PASS_OVER) throw nothing();
        if (on.start <= now() && on.end > now()) schedule.skip();
        ({ slots, spots, programs } = await lineup());
        if (!slots.length) throw nothing();
        time = now();
        tries = -1;
        continue;
      }
      time = Math.max(time, on.start);
      const slot = on.pods ? on : schedule.pin(on, on.file && breaks ? await breaks.saved(on.file, on.movie) : [], spots);
      if (slot.end - time > SKIP_ENDING_MS || tries) return { slot, pods: slot.pods || [], time };
      time = slot.end;
    }
  }

  return {
    async guide() {
      converter?.device().catch(() => undefined); // tried once, so Watch does not have to wait for it
      const { slots } = await lineup();
      return { time: now(), now: slots[0] || null, next: slots.slice(1, NEXT_SHOWN + 1) };
    },

    /** Start a stream at the channel's current moment, or at an earlier one. @param {string} user @param {number} [asked] */
    async tune(user, asked) {
      await sweep();
      if (screens.size + tuning >= MAX_SCREENS) throw new AppError(503, `Live TV is already playing on ${MAX_SCREENS} screens. Close one first.`);
      const id = `jarvis-tv-${crypto.randomBytes(12).toString('hex')}`;
      const mine = { user, usedAt: now(), list: '', own: /** @type {import('./tvStream').Stream | null} */ (null) };
      tuning += 1;
      try {
        const { slot, pods, time } = await find(asked);
        const moment = momentOf(slot, pods, time);
        const next = (await lineup()).slots.filter((s) => s.start >= slot.end).slice(0, NEXT_SHOWN);
        const answer = { id: '', start: 0, slot, pods, moment, next, time: now() };
        // During the ads after an episode there is nothing left of it to convert.
        if (moment.pod >= 0 && moment.at >= slot.ms / 1000) return answer;
        const offset = Math.max(0, Math.floor(moment.at));
        const own = slot.file && converter ? await converter.open({ id, file: slot.file, offset, height: small ? 720 : 1080, kbits: small ? 4000 : 8000 }) : null;
        mine.usedAt = now();
        mine.own = own;
        screens.set(id, mine);
        if (own) mine.list = own.list;
        const start = own ? offset : await startPlex(id, mine, slot, offset);
        searchSoon();
        return { ...answer, id, start, time: now() };
      } finally {
        tuning -= 1;
      }
    },

    /** @param {string} id @param {string} user */
    list: (id, user) => screen(id, user).list,

    /**
     * A piece of the stream: the path of a file, or Plex's answer.
     * @param {string} id @param {string} user @param {string} file checked by the route
     * @returns {Promise<string | Response>}
     */
    async piece(id, user, file) {
      const s = screen(id, user);
      if (s.own) return s.own.piece(file);
      return plex.raw(`${TRANSCODER}/session/${id}/base/${file}`, { headers: headers(id), stream: true, timeoutMs: PIECE_TIMEOUT_MS });
    },

    /**
     * A screen that is still there, paused or not. Answers with the ads of what it shows, which may have moved.
     * @param {string} id @param {string} user @param {number} [asked]
     */
    alive(id, user, asked) {
      screen(id, user);
      const slot = schedule.at(Number.isFinite(asked) ? Number(asked) : now());
      return { slot, pods: slot?.pods || [] };
    },

    /** @param {string} id @param {string} user */
    async stop(id, user) {
      if (screens.get(id)?.user === user) await end(id);
    },

    /**
     * On to what comes next. A screen that is behind goes to what was shown next; for one
     * that is live, the channel itself moves on.
     * @param {number} [asked] @returns {Promise<number>} the moment to tune in to
     */
    async skip(asked) {
      await lineup();
      const slot = schedule.at(Math.min(Number.isFinite(asked) ? Number(asked) : now(), now()));
      if (slot && slot.end <= now()) return slot.end;
      schedule.skip();
      return now();
    },

    /** The settings, and what there is to choose from. */
    async options() {
      const [programs, spots] = await Promise.all([library(), ads ? ads.list() : []]);
      /** @type {Map<string, { id: string, name: string, movie: boolean, count: number }>} */
      const groups = new Map();
      for (const p of programs) {
        const g = groups.get(p.group) || { id: p.group, name: p.movie && p.title ? `${p.show} (${p.title})` : p.show, movie: p.movie, count: 0 };
        g.count += 1;
        groups.set(p.group, g);
      }
      /** @type {Map<string, number>} */
      const kinds = new Map();
      for (const ad of spots) kinds.set(ad.kind, (kinds.get(ad.kind) || 0) + 1);
      const byName = (/** @type {{ name: string }} */ a, /** @type {{ name: string }} */ b) => a.name.localeCompare(b.name);
      return { settings: schedule.settings(), kinds: [...kinds].map(([name, count]) => ({ name, count })).sort(byName), titles: [...groups.values()].sort(byName) };
    },

    /** @param {unknown} changes */
    change: (changes) => schedule.change(changes),

    /** Whether a screen is on. */
    watching: () => screens.size + tuning > 0,

    sweep,
    start() {
      converter?.clean().catch(() => undefined);
      setInterval(sweep, IDLE_MS / 3).unref();
    },
  };

  /** @param {string} id @param {{ list: string }} mine @param {Slot} slot @param {number} offset @returns {Promise<number>} where the list begins */
  async function startPlex(id, mine, slot, offset) {
    const query = new URLSearchParams({
      path: `/library/metadata/${slot.key}`, mediaIndex: '0', partIndex: '0', protocol: 'hls', offset: String(offset), fastSeek: '1',
      directPlay: '0', directStream: '1', directStreamAudio: '1', subtitles: 'none', location: 'lan', videoQuality: '100',
      videoResolution: small ? '1280x720' : '1920x1080', maxVideoBitrate: small ? '4000' : '8000', session: id,
    });
    try {
      for (const step of [`decision?${query}`, `start.m3u8?${query}`, `session/${id}/base/index.m3u8`]) {
        const res = await plex.raw(`${TRANSCODER}/${step}`, { headers: headers(id), retries: 0, timeoutMs: PIECE_TIMEOUT_MS });
        mine.list = await res.text();
        if (!res.ok) throw new UpstreamError('Plex', 'Plex could not start that episode');
      }
      const trimmed = trimList(mine.list, offset);
      mine.list = trimmed.list;
      return trimmed.start;
    } catch (err) {
      await end(id);
      throw err;
    }
  }
}

module.exports = { createLiveTv, programOf, trimList };
