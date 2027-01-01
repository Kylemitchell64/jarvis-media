'use strict';

/**
 * The holidays Jarvis offers episodes for: when each one is (United States
 * dates), when its season runs, and which episodes are about it. Pure
 * functions; days are "YYYY-MM-DD" on this computer's clock.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** A season, and the first question, start this many days before the day. */
const LEAD_DAYS = 7;

/** The evening of the first candle, by year. */
const HANUKKAH = Object.freeze(/** @type {Record<number, string>} */ ({
  2025: '12-14', 2026: '12-04', 2027: '12-24', 2028: '12-12', 2029: '12-01', 2030: '12-20', 2031: '12-09', 2032: '11-27',
  2033: '12-16', 2034: '12-06', 2035: '12-25', 2036: '12-13', 2037: '12-02', 2038: '12-21', 2039: '12-11', 2040: '11-29',
}));

const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
/** @param {number} year @param {number} month 1-12 @param {number} day */
const iso = (year, month, day) => `${year}-${pad(month)}-${pad(day)}`;

/** The day here, as TMDB writes one. @param {number} time */
function dayOf(time) {
  const d = new Date(time);
  return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/** Days from one day to another. @param {string} from @param {string} to */
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
/** @param {string} day @param {number} days */
const addDays = (day, days) => new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);

/** Western Easter Sunday (the anonymous Gregorian computus). @param {number} year */
function easter(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return iso(year, Math.floor(n / 31), (n % 31) + 1);
}

/** The fourth Thursday of November. @param {number} year */
function thanksgiving(year) {
  const first = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  return iso(year, 11, 1 + ((4 - first + 7) % 7) + 21);
}

/**
 * strong: words that say the holiday by themselves. doubtful: words that often
 * mean something else, so the air date has to agree. icon: the header's line
 * drawing, on a 24x24 grid.
 * @typedef {{ id: string, name: string, day: (year: number) => string | null, from?: string, until?: string,
 *   strong: RegExp, doubtful?: RegExp, icon: string }} Holiday
 */

/** @type {ReadonlyArray<Holiday>} */
const HOLIDAYS = Object.freeze([
  {
    id: 'newyear', name: "New Year's", day: (y) => iso(y, 1, 1),
    strong: /\bnew year'?s\b/i, doubtful: /\bnew year\b/i,
    icon: 'M7 3h10l-1 7a4 4 0 0 1-8 0L7 3zM12 14v7M8 21h8M8 7h8',
  },
  {
    id: 'valentine', name: "Valentine's Day", day: (y) => iso(y, 2, 14),
    strong: /\b(?:valentine'?s|galentine'?s?)\b/i, doubtful: /\bvalentine\b/i,
    icon: 'M12 21C5 16 3 12.500 3 9a4.500 4.500 0 0 1 9-1 4.500 4.500 0 0 1 9 1c0 3.500-2 7-9 12z',
  },
  {
    id: 'stpatrick', name: "St. Patrick's Day", day: (y) => iso(y, 3, 17),
    strong: /\b(?:(?:st\.?|saint) (?:patrick|paddy|patty)'?s day|paddy'?s day)/i, doubtful: /\b(?:leprechauns?|(?:st\.?|saint) (?:patrick|paddy)'?s?)\b/i,
    icon: 'M12 12C7 11 7 3 12 5c5-2 5 6 0 7zM12 12c-1 5-9 5-7 0-2-5 6-5 7 0zM12 12c1 5 9 5 7 0 2-5-6-5-7 0zM12 12c0 4 1 7 3 9',
  },
  {
    id: 'easter', name: 'Easter', day: easter,
    strong: /\beaster\b/i,
    icon: 'M12 3c-4 0-7 7-7 11a7 7 0 0 0 14 0c0-4-3-11-7-11zM6 12l3 2 3-2 3 2 3-2',
  },
  {
    id: 'july4', name: '4th of July', day: (y) => iso(y, 7, 4),
    strong: /\b(?:fourth of july|4th of july|july (?:4th|fourth))\b/i, doubtful: /\bindependence day\b/i,
    icon: 'M12 3v5M12 16v5M3 12h5M16 12h5M6 6l3 3M15 15l3 3M18 6l-3 3M9 15l-3 3',
  },
  {
    id: 'halloween', name: 'Halloween', day: (y) => iso(y, 10, 31), from: '10-01',
    strong: /\b(?:halloween|treehouse of horror|trick[- ]or[- ]treat(?:ing|ers?)?|all hallows'?|jack[- ]o'?[- ]lanterns?)\b/i,
    doubtful: /\b(?:spooky|samhain)\b/i,
    icon: 'M12 7c-6-3-9 1-9 6s3 9 9 7c6 2 9-2 9-7s-3-9-9-6zM12 7c0-2 1-3 3-4M9 12h0.01M15 12h0.01M8 16l2-1 2 1 2-1 2 1',
  },
  {
    id: 'thanksgiving', name: 'Thanksgiving', day: thanksgiving,
    strong: /\b(?:thanksgiving|friendsgiving|franksgiving|slapsgiving|danksgiving)\b/i, doubtful: /\bturkey\b/i,
    icon: 'M20 4C10 4 4 9 4 15a5 5 0 0 0 5 5c7 0 11-6 11-16zM4 21c3-6 7-9 11-11',
  },
  {
    id: 'hanukkah', name: 'Hanukkah', day: (y) => (HANUKKAH[y] ? `${y}-${HANUKKAH[y]}` : null),
    strong: /\b(?:c?hanukk?ah|chrismukkah)\b/i, doubtful: /\b(?:menorah|dreidel)s?\b/i,
    icon: 'M12 4v17M8 21h8M4 5v5a8 8 0 0 0 16 0V5M8 5v5a4 4 0 0 0 8 0V5',
  },
  {
    id: 'christmas', name: 'Christmas', day: (y) => iso(y, 12, 25), from: '12-01', until: '12-26',
    strong: /\b(?:christmas|x-?mas|santa claus|secret santa|chrismukkah|yuletide)\b/i,
    doubtful: /\b(?:santa|noel|mistletoe|scrooge|nativity|north pole|jingle bells?|yule)\b/i,
    icon: 'M4 11h16v10H4zM3 7h18v4H3zM12 7v14M12 7C10 2 5 4 7 7M12 7c2-5 7-3 5 0',
  },
]);

const IDS = HOLIDAYS.map((h) => h.id);

/** @param {string} id */
const holidayById = (id) => HOLIDAYS.find((h) => h.id === id);

/** Phrases that hold a holiday's word and are about something else. */
const NOT_A_HOLIDAY = /\beaster island\b|\bsanta (?:monica|barbara|fe|cruz|clara|ana|maria|rosa|anita)\b|\bchristmas island\b/gi;
/** An "easter egg" that a description means as a hidden reference. A title's always counts. */
const HIDDEN_REFERENCE = /\b(?:an easter egg in|easter eggs from|easter eggs for fans)\b/gi;

/** How far from the day an air date may be and still count for a doubtful word. */
const AIRED_BEFORE_DAYS = 45;
const AIRED_AFTER_DAYS = 10;

/** @param {Holiday} holiday @param {string} airDate */
function airedAround(holiday, airDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(airDate)) return false;
  const year = Number(airDate.slice(0, 4));
  return [year - 1, year, year + 1].some((y) => {
    const day = holiday.day(y) ?? holiday.day(2030);
    if (!day) return false;
    const distance = daysBetween(`${y}${day.slice(4)}`, airDate);
    return distance >= -AIRED_BEFORE_DAYS && distance <= AIRED_AFTER_DAYS;
  });
}

/**
 * Which holidays an episode is about. A match in the title is sure; one only in
 * the description is likely. A doubtful word also needs the air date: without it
 * a title is only likely, and a description says nothing.
 * @param {{ name?: string, overview?: string, air_date?: string }} episode
 * @returns {Record<string, 'sure' | 'likely'>}
 */
function matchEpisode({ name = '', overview = '', air_date: airDate = '' }) {
  const clean = (/** @type {string} */ text) => String(text || '').replace(/\u2019/g, "'").replace(NOT_A_HOLIDAY, ' ');
  const title = clean(name);
  const about = clean(overview).replace(HIDDEN_REFERENCE, ' ');
  /** @type {Record<string, 'sure' | 'likely'>} */
  const found = {};
  for (const holiday of HOLIDAYS) {
    const near = airedAround(holiday, airDate);
    if (holiday.strong.test(title) || (near && holiday.doubtful?.test(title))) found[holiday.id] = 'sure';
    else if (holiday.strong.test(about) || holiday.doubtful?.test(title) || (near && holiday.doubtful?.test(about))) found[holiday.id] = 'likely';
  }
  return found;
}

/**
 * @typedef {{ id: string, name: string, icon: string, date: string, year: number, daysUntil: number,
 *   phase: 'before' | 'day' | null }} Season
 */

/**
 * The seasons running on a day, the next one to come first and any whose day
 * has passed last. `phase` says which of the two questions is due.
 * @param {string} today
 * @returns {Season[]}
 */
function activeSeasons(today) {
  const year = Number(today.slice(0, 4));
  /** @type {Season[]} */
  const seasons = [];
  for (const holiday of HOLIDAYS) {
    for (const y of [year, year + 1]) {
      const date = holiday.day(y);
      if (!date) continue;
      const early = addDays(date, -LEAD_DAYS);
      const named = holiday.from ? `${y}-${holiday.from}` : early;
      const start = named < early ? named : early;
      const end = holiday.until ? `${y}-${holiday.until}` : date;
      if (today < start || today > end) continue;
      const daysUntil = daysBetween(today, date);
      const phase = daysUntil === 0 ? 'day' : daysUntil > 0 && daysUntil <= LEAD_DAYS ? 'before' : null;
      seasons.push({ id: holiday.id, name: holiday.name, icon: holiday.icon, date, year: y, daysUntil, phase });
    }
  }
  const order = (/** @type {Season} */ s) => (s.daysUntil < 0 ? 1000 - s.daysUntil : s.daysUntil);
  return seasons.sort((a, b) => order(a) - order(b));
}

module.exports = { HOLIDAYS, IDS, holidayById, matchEpisode, activeSeasons, easter, thanksgiving, dayOf };
