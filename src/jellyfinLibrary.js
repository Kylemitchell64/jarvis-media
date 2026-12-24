'use strict';

/**
 * Jellyfin's movies, shows and episodes in the shapes the Library tab already
 * reads from Plex (see library.js), so the page shows either one unchanged.
 *
 * Jellyfin keeps watch history per user, and Jarvis holds no Jellyfin user, so
 * watched counts stay at zero and "last watched" is never set. The page hides
 * those for Jellyfin. Posters are named by item id; the route turns that into
 * a Jarvis address, so no Jellyfin address reaches the browser.
 */

const ITEM_ID = /^[0-9a-f]{32}$/i;
/**
 * Plex names a picture by its class, not its height: a wide film of 1920x800 is
 * 1080. Either side reaching the class is enough, so tall pictures count too.
 */
const RESOLUTIONS = [
  { name: '4k', width: 3000, height: 1700 },
  { name: '1080', width: 1800, height: 1000 },
  { name: '720', width: 1200, height: 700 },
  { name: '576', width: 10000, height: 540 },
];

/** @param {any} item */
const validId = (item) => typeof item?.Id === 'string' && ITEM_ID.test(item.Id);

/** @param {any} item */
const tmdbOf = (item) => {
  const id = Number(item?.ProviderIds?.Tmdb);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/** @param {any} item */
const sizeOf = (item) => (item.MediaSources || []).reduce((/** @type {number} */ sum, /** @type {any} */ source) => sum + (Number(source?.Size) || 0), 0);

/** @param {any} item */
function resolutionOf(item) {
  const video = (item.MediaSources?.[0]?.MediaStreams || []).find((/** @type {any} */ s) => s?.Type === 'Video');
  const width = Number(video?.Width) || 0;
  const height = Number(video?.Height) || 0;
  if (!width && !height) return '';
  return RESOLUTIONS.find((r) => width >= r.width || height >= r.height)?.name || '480';
}

/** Plex's times are seconds since 1970; Jellyfin's are ISO dates. */
/** @param {any} item */
function addedOf(item) {
  const time = Date.parse(String(item?.DateCreated || ''));
  return Number.isFinite(time) ? Math.floor(time / 1000) : 0;
}

/** The poster is named by item id, only when Jellyfin has one. @param {any} item */
const posterOf = (item) => (item?.ImageTags?.Primary && validId(item) ? item.Id : '');

/**
 * @param {{ movies: any[], series: any[], episodes: any[] }} raw Jellyfin items from listLibrary()
 * @param {(files: string[]) => boolean} [isHidden] on a computer that is off
 * @returns {{ movies: import('./library').Movie[], shows: import('./library').Show[] }}
 */
function buildJellyfinLibrary({ movies, series, episodes }, isHidden = () => false) {
  const off = (/** @type {any} */ item) => isHidden((item?.MediaSources || []).map((/** @type {any} */ s) => String(s?.Path || '')).filter(Boolean));
  /** Shows with a hidden episode: left out too when no episode remains. @type {Set<string>} */
  const partly = new Set();
  /** @type {import('./library').Movie[]} */
  const movieList = movies.filter((m) => validId(m) && !off(m)).map((m) => ({
    key: m.Id,
    title: m.Name || 'Untitled',
    year: m.ProductionYear || null,
    tmdbId: tmdbOf(m),
    thumb: posterOf(m),
    size: sizeOf(m),
    resolution: resolutionOf(m),
    addedAt: addedOf(m),
    lastViewedAt: 0,
    watched: false,
    slug: '',
  }));

  /** @type {Map<string, import('./library').Show>} */
  const showMap = new Map();
  /** @type {import('./library').Show[]} */
  const shows = [];
  for (const s of series.filter(validId)) {
    /** @type {import('./library').Show} */
    const show = {
      key: s.Id,
      title: s.Name || 'Untitled',
      year: s.ProductionYear || null,
      tmdbId: tmdbOf(s),
      thumb: posterOf(s),
      size: 0,
      episodeCount: 0,
      watchedCount: 0,
      addedAt: addedOf(s),
      lastViewedAt: 0,
      seasons: [],
      slug: '',
    };
    showMap.set(s.Id, show);
    shows.push(show);
  }

  /** @type {Map<string, import('./library').Season>} */
  const seasonMap = new Map();
  for (const e of episodes) {
    if (!validId(e)) continue;
    const show = showMap.get(String(e.SeriesId));
    if (!show) continue; // an episode whose show is not in the library
    if (off(e)) {
      partly.add(show.key);
      continue;
    }
    const seasonIndex = Number(e.ParentIndexNumber) || 0;
    const seasonKey = `${show.key}:${seasonIndex}`;
    let season = seasonMap.get(seasonKey);
    if (!season) {
      season = { key: seasonKey, index: seasonIndex, title: seasonIndex === 0 ? 'Specials' : `Season ${seasonIndex}`, size: 0, episodes: [] };
      seasonMap.set(seasonKey, season);
      show.seasons.push(season);
    }
    const size = sizeOf(e);
    season.episodes.push({ key: e.Id, index: Number(e.IndexNumber) || 0, title: e.Name || '', size, watched: false });
    season.size += size;
    show.size += size;
    show.episodeCount += 1;
  }

  for (const show of shows) {
    show.seasons.sort((a, b) => a.index - b.index);
    for (const season of show.seasons) season.episodes.sort((a, b) => a.index - b.index);
  }
  return { movies: movieList, shows: shows.filter((s) => s.episodeCount || !partly.has(s.key)) };
}

module.exports = { buildJellyfinLibrary };
