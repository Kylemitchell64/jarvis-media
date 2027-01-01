// Whether a film can be had yet, decided from TMDB's release dates. The page
// loads this before app.js; the server requires it for the home rows.
(function () {
  const REGION = 'US'; // the country the app reads release dates for
  // TMDB release types. A premiere (1) puts a film within nobody's reach.
  const THEATRICAL = [2, 3];
  const HOME = [4, 5, 6]; // digital, disc, TV
  /** Past this, a film with no digital date is an old one TMDB has little on, not one still in theaters. */
  const THEATERS_MAX_DAYS = 180;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const THEATERS_NOTE = 'In theaters now. Not available yet.';
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  const pad = (n) => String(n).padStart(2, '0');
  /** The day here, as TMDB writes one. */
  const dayOf = (time) => {
    const d = new Date(time);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  /**
   * `upcoming`: not out anywhere. `theaters`: in theaters only. `digital`: can
   * be had at home. `unknown`: the dates do not say, so nothing is claimed.
   * A list item carries only `release_date`, enough to tell `upcoming`; the
   * details' `release_dates` tell the rest.
   *
   * @param {any} movie
   * @param {number} [now]
   * @returns {{ state: 'upcoming' | 'theaters' | 'digital' | 'unknown', date: string, theatrical: boolean, digitalDate: string }}
   */
  function releaseState(movie, now = Date.now()) {
    const today = dayOf(now);
    const entries = [];
    for (const country of movie?.release_dates?.results || []) {
      for (const r of country?.release_dates || []) {
        const date = String(r?.release_date || '').slice(0, 10);
        if (date) entries.push({ date, type: r.type, local: country.iso_3166_1 === REGION });
      }
    }
    // The region's own dates when it has any, else every country's.
    const dates = (types) => {
      const all = entries.filter((e) => types.includes(e.type));
      const local = all.filter((e) => e.local);
      return (local.length ? local : all).map((e) => e.date).sort();
    };
    const digitalDate = dates([4])[0] || '';
    const answer = (state, date = '', theatrical = false) => ({ state, date, theatrical, digitalDate });

    // Out at home in any country counts as out.
    if (entries.some((e) => HOME.includes(e.type) && e.date <= today)) return answer('digital');
    const inTheaters = dates(THEATRICAL)[0];
    if (inTheaters) {
      if (inTheaters > today) return answer('upcoming', inTheaters, true);
      return now - Date.parse(inTheaters) <= THEATERS_MAX_DAYS * DAY_MS ? answer('theaters', inTheaters, true) : answer('unknown');
    }
    const atHome = dates(HOME)[0];
    if (atHome) return answer('upcoming', atHome);
    const first = movie?.release_date;
    if (first === undefined) return answer('unknown');
    if (!first) return answer('upcoming');
    return first > today ? answer('upcoming', first, true) : answer('unknown');
  }

  /**
   * What the title page says about a film that cannot be had yet, or ''.
   * @param {ReturnType<typeof releaseState>} release
   */
  function releaseNotice({ state, date, theatrical }) {
    if (state === 'theaters') return THEATERS_NOTE;
    if (state !== 'upcoming') return '';
    const [year, month, day] = date.split('-').map(Number);
    if (!day) return 'Not out yet. No release date.';
    return `Not out yet. ${theatrical ? 'In theaters on' : 'Out on'} ${day} ${MONTHS[month - 1]} ${year}.`;
  }

  const api = { releaseState, releaseNotice, THEATERS_NOTE };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else window['JarvisRelease'] = api;
}());
