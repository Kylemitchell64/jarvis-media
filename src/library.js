'use strict';

/**
 * Turns Plex API answers into the shapes the UI uses. Everything here is a
 * pure function of its inputs so it can be tested with fixtures.
 */

/**
 * @typedef {{ key: string, index: number, title: string, size: number, watched: boolean, sameFile?: number[] }} Episode
 *   sameFile: the other episodes in the same file, which go when this one is deleted
 * @typedef {{ key: string, index: number, title: string, size: number, episodes: Episode[] }} Season
 * @typedef {{ key: string, title: string, year: number | null, tmdbId: number | null, thumb: string, size: number,
 *   resolution: string, addedAt: number, lastViewedAt: number, watched: boolean, slug: string }} Movie
 * @typedef {{ key: string, title: string, year: number | null, tmdbId: number | null, thumb: string, size: number,
 *   episodeCount: number, watchedCount: number, addedAt: number, lastViewedAt: number, seasons: Season[], slug: string }} Show
 * @typedef {{ type: 'movie' | 'show' | 'season' | 'episode', title: string, size: number, files: string[] }} Deletable
 * @typedef {{ type: 'movie' | 'tv', tmdbId: number, title: string, year: string, value: number, at: number }} Stars
 * @typedef {{ ts: number, movies: Movie[], shows: Show[], index: Map<string, Deletable>, hidden: Set<string>, stars: Map<string, Stars> }} Library
 *   stars: the owner's ratings by ratingKey. Apart from movies and shows, which every person is sent.
 */

/** @param {any} item */
const partsOf = (item) => (item.Media || []).flatMap((/** @type {any} */ media) => media.Part || []);
/** @param {any} item */
const sizeOf = (item) => partsOf(item).reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + (part.size || 0), 0);
/** @param {any} item @returns {string[]} */
const filesOf = (item) => partsOf(item).map((/** @type {any} */ part) => part.file).filter(Boolean);

/**
 * @param {any} item
 * @returns {number | null}
 */
function tmdbIdOf(item) {
  const guid = (item.Guid || []).find((/** @type {any} */ g) => typeof g.id === 'string' && g.id.startsWith('tmdb://'));
  if (!guid) return null;
  const id = Number(guid.id.slice('tmdb://'.length));
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** @param {number} n */
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * The name the delete dialog shows and the server re-checks. The browser
 * builds the same strings (public/app.js: delMovie, delSeason, delEpisode); keep them in step.
 */
const deleteTitle = {
  /** @param {string} showTitle @param {string} seasonTitle */
  season: (showTitle, seasonTitle) => `${showTitle} – ${seasonTitle}`,
  /** @param {string} showTitle @param {number} seasonIndex @param {number} episodeIndex */
  episode: (showTitle, seasonIndex, episodeIndex) => `${showTitle} – S${pad2(seasonIndex)}E${pad2(episodeIndex)}`,
};

/**
 * Read every movie and show section and assemble the library.
 *
 * @param {(endpoint: string) => Promise<any>} plexJson Returns a MediaContainer
 * @param {() => number} [now]
 * @param {(files: string[]) => boolean} [isHidden] on a computer that is off (deviceMedia.js)
 * @returns {Promise<Library>}
 */
async function buildLibrary(plexJson, now = Date.now, isHidden = () => false) {
  const sections = (await plexJson('/library/sections')).Directory || [];
  /** @type {Movie[]} */
  const movies = [];
  /** @type {Show[]} */
  const shows = [];
  /** @type {Map<string, Deletable>} */
  const index = new Map();
  /** Plex's keys of what is left out. @type {Set<string>} */
  const hidden = new Set();
  /** @type {Map<string, Stars>} */
  const stars = new Map();
  /** @param {'movie' | 'tv'} type @param {any} item */
  const rated = (type, item) => {
    const tmdbId = tmdbIdOf(item);
    if (typeof item.userRating !== 'number' || !tmdbId) return;
    stars.set(String(item.ratingKey), { type, tmdbId, title: item.title || 'Untitled', year: item.year ? String(item.year) : '', value: item.userRating, at: item.lastRatedAt || 0 });
  };

  for (const section of sections) {
    const sectionKey = String(section.key);
    if (!/^\d+$/.test(sectionKey)) continue;

    if (section.type === 'movie') {
      const items = (await plexJson(`/library/sections/${sectionKey}/all?includeGuids=1`)).Metadata || [];
      for (const m of items) {
        if (isHidden(filesOf(m))) {
          hidden.add(String(m.ratingKey));
          continue;
        }
        const size = sizeOf(m);
        rated('movie', m);
        movies.push({
          key: String(m.ratingKey),
          title: m.title || 'Untitled',
          year: m.year || null,
          tmdbId: tmdbIdOf(m),
          thumb: m.thumb || '',
          size,
          resolution: m.Media?.[0]?.videoResolution || '',
          addedAt: m.addedAt || 0,
          lastViewedAt: m.lastViewedAt || 0,
          watched: (m.viewCount || 0) > 0,
          slug: typeof m.slug === 'string' ? m.slug : '', // watch.plex.tv/movie/<slug>: opens the Plex phone app at the title
        });
        index.set(String(m.ratingKey), { type: 'movie', title: m.title || 'Untitled', size, files: filesOf(m) });
      }
    } else if (section.type === 'show') {
      const [showItems, seasonItems, episodeItems] = (
        await Promise.all([
          plexJson(`/library/sections/${sectionKey}/all?includeGuids=1`),
          plexJson(`/library/sections/${sectionKey}/all?type=3`),
          plexJson(`/library/sections/${sectionKey}/all?type=4`),
        ])
      ).map((container) => container.Metadata || []);

      /** @type {Map<string, Show>} */
      const showMap = new Map();
      for (const s of showItems) {
        rated('tv', s);
        /** @type {Show} */
        const show = {
          key: String(s.ratingKey),
          title: s.title || 'Untitled',
          year: s.year || null,
          tmdbId: tmdbIdOf(s),
          thumb: s.thumb || '',
          size: 0,
          episodeCount: 0,
          watchedCount: 0,
          addedAt: s.addedAt || 0,
          slug: typeof s.slug === 'string' ? s.slug : '',
          lastViewedAt: s.lastViewedAt || 0,
          seasons: [],
        };
        showMap.set(show.key, show);
        shows.push(show);
        index.set(show.key, { type: 'show', title: show.title, size: 0, files: [] });
      }

      /** @type {Map<string, Season>} */
      const seasonMap = new Map();
      for (const sn of seasonItems) {
        const show = showMap.get(String(sn.parentRatingKey));
        if (!show) continue;
        /** @type {Season} */
        const season = {
          key: String(sn.ratingKey),
          index: sn.index ?? 0,
          title: sn.title || `Season ${sn.index ?? 0}`,
          size: 0,
          episodes: [],
        };
        seasonMap.set(season.key, season);
        show.seasons.push(season);
        index.set(season.key, { type: 'season', title: deleteTitle.season(show.title, season.title), size: 0, files: [] });
      }

      /** Shows and seasons with a hidden episode: left out too when no episode remains. @type {Set<string>} */
      const partly = new Set();
      /** @type {Set<string>} */
      const seenFiles = new Set();
      for (const e of episodeItems) {
        const show = showMap.get(String(e.grandparentRatingKey));
        const season = seasonMap.get(String(e.parentRatingKey));
        if (!show || !season) continue;
        const size = sizeOf(e);
        const files = filesOf(e);
        if (isHidden(files)) {
          hidden.add(String(e.ratingKey));
          partly.add(show.key).add(season.key);
          continue;
        }
        const watched = (e.viewCount || 0) > 0;
        const episodeIndex = e.index ?? 0;
        season.episodes.push({ key: String(e.ratingKey), index: episodeIndex, title: e.title || '', size, watched });
        // Two episodes in one file take its space once.
        const counted = files.length > 0 && files.every((f) => seenFiles.has(f));
        for (const f of files) seenFiles.add(f);
        season.size += counted ? 0 : size;
        show.size += counted ? 0 : size;
        show.episodeCount += 1;
        if (watched) show.watchedCount += 1;
        if ((e.lastViewedAt || 0) > show.lastViewedAt) show.lastViewedAt = e.lastViewedAt;
        if ((e.addedAt || 0) > show.addedAt) show.addedAt = e.addedAt;

        index.set(String(e.ratingKey), {
          type: 'episode',
          title: deleteTitle.episode(show.title, season.index, episodeIndex),
          size,
          files,
        });
        for (const parentKey of [season.key, show.key]) {
          const parent = index.get(parentKey);
          if (!parent) continue;
          parent.size += counted ? 0 : size;
          if (!counted) parent.files.push(...files);
        }
      }

      for (const show of showMap.values()) {
        const empty = show.seasons.filter((s) => partly.has(s.key) && !s.episodes.length).map((s) => s.key);
        show.seasons = show.seasons.filter((s) => !empty.includes(s.key));
        if (partly.has(show.key) && !show.episodeCount) empty.push(show.key);
        for (const key of empty) {
          hidden.add(key);
          index.delete(key);
        }
        show.seasons.sort((a, b) => a.index - b.index);
        for (const season of show.seasons) {
          season.episodes.sort((a, b) => a.index - b.index);
          /** @type {Map<string, Episode[]>} */
          const byFile = new Map();
          for (const e of season.episodes) for (const f of index.get(e.key)?.files || []) byFile.set(f, [...(byFile.get(f) || []), e]);
          for (const group of byFile.values()) {
            if (group.length > 1) for (const e of group) e.sameFile = group.filter((o) => o !== e).map((o) => o.index);
          }
        }
      }
    }
  }

  return { ts: now(), movies, shows: shows.filter((s) => !hidden.has(s.key)), index, hidden, stars };
}

/**
 * Number of regular (non-special) episodes that have aired, from a TMDB
 * `/tv/{id}` answer. Null when TMDB does not say.
 *
 * @param {any} tmdbShow
 * @returns {number | null}
 */
function airedEpisodeCount(tmdbShow) {
  const last = tmdbShow?.last_episode_to_air;
  if (!last || !Array.isArray(tmdbShow.seasons)) return null;
  if (!Number.isInteger(last.season_number) || !Number.isInteger(last.episode_number)) return null;
  const earlierSeasons = tmdbShow.seasons
    .filter((/** @type {any} */ s) => s.season_number >= 1 && s.season_number < last.season_number)
    .reduce((/** @type {number} */ n, /** @type {any} */ s) => n + (s.episode_count || 0), 0);
  return earlierSeasons + last.episode_number;
}

/**
 * "What do I already have", keyed by TMDB id, for the browse rows.
 *
 * @param {Library} library
 * @param {(tmdbId: number) => Promise<number | null>} airedLookup
 */
async function buildOwned(library, airedLookup) {
  /** @type {Record<string, { key: string, size: number, resolution: string, slug: string }>} */
  const movies = {};
  for (const m of library.movies) {
    if (m.tmdbId) movies[m.tmdbId] = { key: m.key, size: m.size, resolution: m.resolution, slug: m.slug };
  }

  /** @type {Record<string, { key: string, have: number, aired: number | null, complete: boolean, seasons: Record<string, number[]>, slug: string }>} */
  const shows = {};
  await Promise.all(
    library.shows.map(async (show) => {
      const tmdbId = show.tmdbId;
      if (!tmdbId) return;
      /** @type {Record<string, number[]>} */
      const seasons = {};
      let have = 0;
      for (const season of show.seasons) {
        if (season.index < 1 || !season.episodes.length) continue; // specials do not count
        seasons[season.index] = season.episodes.map((e) => e.index);
        have += season.episodes.length;
      }
      const aired = await airedLookup(tmdbId).catch(() => null);
      shows[tmdbId] = { key: show.key, have, aired, complete: aired !== null && have >= aired, seasons, slug: show.slug };
    })
  );
  return { movies, shows };
}

/**
 * Cards for the "Continue watching" and "Recently added" rows.
 *
 * @param {any[]} items Plex Metadata entries (movie, episode or season)
 * @returns {{ key: string, kind: 'movie' | 'show', libraryKey: string, title: string, subtitle: string, thumb: string, progress: number }[]}
 */
function toHomeCards(items) {
  const cards = [];
  for (const item of items) {
    if (item.type === 'movie') {
      cards.push({
        key: String(item.ratingKey),
        kind: /** @type {const} */ ('movie'),
        libraryKey: String(item.ratingKey),
        title: item.title || 'Untitled',
        subtitle: item.year ? String(item.year) : '',
        thumb: item.thumb || '',
        progress: progressOf(item),
      });
    } else if (item.type === 'episode') {
      cards.push({
        key: String(item.ratingKey),
        kind: /** @type {const} */ ('show'),
        libraryKey: String(item.grandparentRatingKey),
        title: item.grandparentTitle || item.title || 'Untitled',
        subtitle: `S${item.parentIndex ?? '?'} · E${item.index ?? '?'}${item.title ? ` · ${item.title}` : ''}`,
        thumb: item.grandparentThumb || item.thumb || '',
        progress: progressOf(item),
      });
    } else if (item.type === 'season') {
      cards.push({
        key: String(item.ratingKey),
        kind: /** @type {const} */ ('show'),
        libraryKey: String(item.parentRatingKey),
        title: item.parentTitle || item.title || 'Untitled',
        subtitle: item.title || '',
        thumb: item.parentThumb || item.thumb || '',
        progress: 0,
      });
    }
  }
  return cards;
}

/** @param {any} item @returns {number} 0..1 */
function progressOf(item) {
  if (!item.viewOffset || !item.duration) return 0;
  return Math.max(0, Math.min(1, item.viewOffset / item.duration));
}

module.exports = { buildLibrary, buildOwned, airedEpisodeCount, toHomeCards, tmdbIdOf, deleteTitle, filesOf };
