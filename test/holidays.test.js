'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HOLIDAYS, activeSeasons, easter, thanksgiving, matchEpisode, holidayById } = require('../src/holidays');
const { startApp, json, plexFixture, plexHandler } = require('./helpers');

test('holidays: Easter and Thanksgiving are calculated', () => {
  assert.deepEqual([2024, 2025, 2026, 2027, 2038].map(easter), ['2024-03-31', '2025-04-20', '2026-04-05', '2027-03-28', '2038-04-25']);
  assert.deepEqual([2023, 2024, 2025, 2026, 2029].map(thanksgiving), ['2023-11-23', '2024-11-28', '2025-11-27', '2026-11-26', '2029-11-22']);
});

test('holidays: the Hanukkah table agrees with the Hebrew calendar to 2040', () => {
  const hebrew = new Intl.DateTimeFormat('en-US-u-ca-hebrew', { month: 'long', day: 'numeric', timeZone: 'UTC' });
  for (let year = 2025; year <= 2040; year += 1) {
    const evening = holidayById('hanukkah')?.day(year);
    // The first full day is 25 Kislev; the candle is lit the evening before.
    assert.equal(hebrew.format(Date.parse(String(evening)) + 24 * 60 * 60 * 1000), '25 Kislev', `${year}`);
  }
});

const names = (/** @type {string} */ day) => activeSeasons(day).map((s) => `${s.id}:${s.phase}:${s.year}`);

test('holidays: seasons run a week before to the day, Christmas and Halloween longer', () => {
  assert.deepEqual(names('2026-06-10'), []);
  assert.deepEqual(names('2026-09-30'), []);
  assert.deepEqual(names('2026-10-01'), ['halloween:null:2026']);
  assert.deepEqual(names('2026-10-24'), ['halloween:before:2026']);
  assert.deepEqual(names('2026-10-31'), ['halloween:day:2026']);
  assert.deepEqual(names('2026-11-01'), []);
  assert.deepEqual(names('2026-11-19'), ['thanksgiving:before:2026']);
  assert.deepEqual(names('2026-11-27'), ['hanukkah:before:2026']);
  assert.deepEqual(names('2026-12-18'), ['christmas:before:2026']);
  assert.deepEqual(names('2026-12-17'), ['christmas:null:2026']);
  assert.deepEqual(names('2026-12-25'), ['christmas:day:2026', 'newyear:before:2027']);
  // The next one to come first; the day that has passed last.
  assert.deepEqual(names('2026-12-26'), ['newyear:before:2027', 'christmas:null:2026']);
  assert.deepEqual(names('2027-01-01'), ['newyear:day:2027']);
  assert.deepEqual(names('2027-01-02'), []);
  for (const h of HOLIDAYS) assert.ok(h.icon.startsWith('M'), `${h.id} has an icon`);
});

const about = (/** @type {string} */ name, overview = '', airDate = '2020-05-05') => matchEpisode({ name, overview, air_date: airDate });

test('holidays: a title is sure, a description likely', () => {
  assert.deepEqual(about('A Benihana Christmas'), { christmas: 'sure' });
  assert.deepEqual(about('Secret Santa'), { christmas: 'sure' });
  assert.deepEqual(about('Treehouse of Horror IV'), { halloween: 'sure' });
  assert.deepEqual(about('Slapsgiving'), { thanksgiving: 'sure' });
  assert.deepEqual(about('Valentine\u2019s Day'), { valentine: 'sure' });
  assert.deepEqual(about("St. Patrick's Day"), { stpatrick: 'sure' });
  assert.deepEqual(about('The Delivery', 'Somebody brings up Christmas.'), { christmas: 'likely' });
  assert.deepEqual(about('Pilot', 'A man starts a new job.'), {});
});

test('holidays: words that mislead', () => {
  assert.deepEqual(about('Easter Island'), {});
  assert.deepEqual(about('Santa Monica', 'A drive to Santa Barbara.', '2020-12-10'), {});
  assert.deepEqual(about('The Hunt', 'He hides an easter egg in the game.'), {});
  assert.deepEqual(about('Level 3', 'Full of easter eggs from the show and easter eggs for fans.'), {});
  assert.deepEqual(about('The Easter Egg Hunt'), { easter: 'sure' });
  assert.deepEqual(about('The Hunt', 'The family hides easter eggs for the kids.'), { easter: 'likely' });
  // A doubtful word needs the air date to be sure.
  assert.deepEqual(about('Independence Day'), { july4: 'likely' });
  assert.deepEqual(about('Independence Day', '', '2020-07-02'), { july4: 'sure' });
  assert.deepEqual(about('Santa', '', '2020-12-10'), { christmas: 'sure' });
  assert.deepEqual(about('The Trip', 'They fly to Turkey.'), {});
  // The air date alone is not enough.
  assert.deepEqual(about('The Dinner', 'A family meal.', '2020-12-23'), {});
});

const SHOW = 1438; // "The Wire" in the Plex fixture
const episode = (/** @type {number} */ season, /** @type {number} */ number, /** @type {string} */ name, overview = '', airDate = '2003-12-01') =>
  ({ season_number: season, episode_number: number, name, overview, air_date: airDate, still_path: '/still1234.jpg' });
const SEASONS = {
  1: [episode(1, 1, 'A Christmas Start'), episode(1, 2, 'The Detail'), episode(1, 3, 'Xmas Again'), episode(1, 4, 'Quiet Week', 'Nobody wants to work on Christmas.'), episode(1, 5, 'Christmas Yet To Come', '', '2090-12-01')],
  2: [episode(2, 1, 'Secret Santa'), episode(2, 2, 'Halloween'), episode(2, 3, 'Ordinary')],
};

/** TMDB, Plex and a qBittorrent whose search finds each single episode asked for, and a season pack. */
function world() {
  const added = [];
  let pattern = '';
  const plex = plexHandler(plexFixture());
  const upstream = (/** @type {any} */ call) => {
    const { url } = call;
    if (url.host === 'api.themoviedb.org') {
      const path = url.pathname.replace(/^\/3/, '');
      const season = /^\/tv\/\d+\/season\/(\d+)$/.exec(path);
      if (season) return json({ episodes: SEASONS[season[1]] || [] });
      if (path === `/tv/${SHOW}`) {
        const appended = (url.searchParams.get('append_to_response') || '').split(',').filter(Boolean);
        return json({
          name: 'The Wire', first_air_date: '2002-06-02', origin_country: ['US'], seasons: [{ season_number: 1 }, { season_number: 2 }],
          ...Object.fromEntries(appended.map((a) => [a, { episodes: SEASONS[a.slice(7)] || [] }])),
        });
      }
      return json({ results: [] });
    }
    if (url.port === '32400') return url.pathname.startsWith('/status/sessions/history') ? json({ MediaContainer: {} }) : plex(call);
    if (url.pathname.endsWith('/search/start')) {
      pattern = String(new URLSearchParams(call.body).get('pattern'));
      return json({ id: 1 });
    }
    if (url.pathname.endsWith('/search/status')) return json([{ status: 'Stopped' }]);
    if (url.pathname.endsWith('/search/results')) {
      const n = Number(/S(\d+)/.exec(pattern)?.[1]);
      const tag = `S${String(n).padStart(2, '0')}`;
      const result = (/** @type {string} */ name, /** @type {number} */ bytes, /** @type {string} */ hash) =>
        ({ fileName: name, fileSize: bytes, nbSeeders: 50, fileUrl: `magnet:?xt=urn:btih:${hash}`, engineName: 'x' });
      return json({ results: [result(`The Wire ${tag} 720p WEB`, 8e9, String(n).repeat(40)), result(`The Wire ${tag}E01 720p WEB`, 1e9, `${n}a`.repeat(20))] });
    }
    if (url.pathname.endsWith('/torrents/info')) return json(added);
    if (url.pathname.endsWith('/torrents/add')) {
      const fields = new URLSearchParams(call.body);
      const hash = /btih:([0-9a-f]{40})/.exec(String(fields.get('urls')))?.[1];
      added.push({ hash, tags: 'jarvis', progress: 0, fields });
      return json({ success_count: 1 });
    }
    return json({});
  };
  return { upstream, added };
}

const at = (/** @type {string} */ day) => () => Date.parse(`${day}T12:00:00`);
const post = (/** @type {Awaited<ReturnType<typeof startApp>>} */ app, /** @type {string} */ path, /** @type {unknown} */ body) => app.api(path, { method: 'POST', body });

/** Ask until the shows have been read. @param {Awaited<ReturnType<typeof startApp>>} app @param {string} path */
async function settled(app, path) {
  for (let i = 0; i < 100; i += 1) {
    const { data } = await app.api(path);
    if (!data.scanning) return data;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('still reading the shows');
}

test('holidays: the list is right, says what is there, and corrections are remembered', async (t) => {
  const app = await startApp({ upstream: world().upstream, now: at('2026-12-10') });
  t.after(() => app.close());
  const list = await settled(app, '/api/holidays/christmas/episodes');
  const [show] = list.shows;
  assert.equal(show.title, 'The Wire');
  // The unaired one and the ordinary ones are left out.
  assert.deepEqual(show.episodes.map((e) => [e.season, e.episode, e.sure, e.key]), [[1, 1, true, '31'], [1, 3, true, null], [1, 4, false, null], [2, 1, true, null]]);

  const put = (/** @type {string} */ path, /** @type {boolean} */ holiday) => app.api(`/api/holidays/christmas/episodes/${SHOW}/${path}`, { method: 'PUT', body: { holiday } });
  assert.equal((await put('1/3', false)).status, 200);
  assert.equal((await put('2/3', true)).status, 200);
  const after = (await app.api(`/api/holidays/christmas/episodes?show=${SHOW}`)).data.shows[0];
  assert.deepEqual(after.episodes.map((e) => `${e.season}.${e.episode}${e.byHand ? '+' : ''}`), ['1.1', '1.4', '2.1', '2.3+']);
  assert.deepEqual(after.removed.map((e) => e.episode), [3]);

  const buttons = (await app.api(`/api/holidays/shows/${SHOW}`)).data.holidays;
  assert.deepEqual(buttons.map((h) => h.id), HOLIDAYS.map((h) => h.id), 'the owner can add by hand to any');
  assert.deepEqual(buttons.filter((h) => h.count).map((h) => [h.id, h.inSeason]), [['halloween', false], ['christmas', true]]);
});

test('holidays: adding brings only the chosen missing episodes, after the size is shown', async (t) => {
  const { upstream, added } = world();
  const app = await startApp({ upstream, now: at('2026-12-10') });
  t.after(() => app.close());
  await settled(app, '/api/holidays/christmas/episodes');
  const pick = (/** @type {number} */ season, /** @type {number} */ number) => ({ tmdbId: SHOW, season, episode: number });
  // 1.1 is in the library and 1.2 is no Christmas episode: neither is searched for.
  const planned = await post(app, '/api/holidays/christmas/plan', { episodes: [pick(1, 1), pick(1, 2), pick(1, 3), pick(2, 1)] });
  assert.equal(planned.status, 202);
  assert.equal(planned.data.episodes, 2);
  await app.services.holidayQueue.idle();
  const ready = (await app.api(`/api/holidays/plan/${planned.data.id}`)).data;
  assert.equal(ready.state, 'ready');
  assert.equal(added.length, 0, 'nothing is added before it is confirmed');
  assert.deepEqual(ready.ids, [`${SHOW}.1.3`, `${SHOW}.2.1`]);
  // Season 1 has no single of episode 3, so its pack: a fourth of it (one of four aired). Season 2 the single.
  assert.equal(ready.bytes, 2e9 + 1e9);
  assert.equal(ready.found, 2);

  assert.equal((await post(app, `/api/holidays/plan/${planned.data.id}/add`, {})).status, 202);
  await app.services.holidayQueue.idle();
  const done = (await app.api(`/api/holidays/plan/${planned.data.id}`)).data;
  assert.match(done.message, /^Added 2 downloads/);
  assert.deepEqual(done.added, [`${SHOW}.1.3`, `${SHOW}.2.1`]);
  // Both wait for their file list, so that the other episodes can be switched off first.
  assert.deepEqual(added.map((a) => a.fields.get('stopCondition')), ['MetadataReceived', 'MetadataReceived']);
  assert.equal((await post(app, '/api/holidays/christmas/plan', { episodes: [pick(1, 1)] })).status, 400);
});

test('holidays: asked once a week before and once on the day, per holiday and year', async (t) => {
  let day = '2026-12-18';
  const app = await startApp({ upstream: world().upstream, now: () => at(day)() });
  t.after(() => app.close());
  const before = await settled(app, '/api/holidays');
  assert.equal(before.current.id, 'christmas');
  assert.deepEqual([before.question.id, before.question.have, before.question.missing], ['christmas:2026:before', 1, 2]);
  assert.deepEqual(before.rows[0].episodes.map((e) => [e.showTitle, e.key]), [['The Wire', '31']]);

  assert.equal((await post(app, '/api/holidays/asked', { id: before.question.id })).data.ask, true);
  assert.equal((await post(app, '/api/holidays/asked', { id: before.question.id })).data.ask, false, 'another device');
  assert.equal((await app.api('/api/holidays')).data.question, null);
  // Not one that is not due: it must not use up a later question.
  assert.equal((await post(app, '/api/holidays/asked', { id: 'christmas:2026:day' })).data.ask, false);

  day = '2026-12-25';
  const onDay = (await app.api('/api/holidays')).data;
  assert.equal(onDay.question.id, 'christmas:2026:day');
  assert.equal((await post(app, '/api/holidays/asked', { id: onDay.question.id })).data.ask, true);
  assert.equal((await app.api('/api/holidays')).data.question?.holiday === 'christmas', false);

  day = '2026-06-10';
  const june = (await app.api('/api/holidays')).data;
  assert.deepEqual([june.current, june.question, june.rows], [null, null, []]);
});

test('holidays: switched off altogether or per holiday', async (t) => {
  const app = await startApp({ upstream: world().upstream, now: at('2026-12-18') });
  t.after(() => app.close());
  const set = (/** @type {boolean} */ off, /** @type {string[]} */ offHolidays) => app.api('/api/holidays/settings', { method: 'PUT', body: { off, offHolidays } });
  assert.equal((await set(false, ['christmas'])).status, 200);
  assert.equal((await app.api('/api/holidays')).data.current, null);
  await set(true, []);
  assert.equal((await app.api('/api/holidays')).data.current, null);
  assert.equal((await set(false, ['nonsense'])).status, 400);
});

test('holidays: a member is asked too, may not add, and asks for the show instead', async (t) => {
  const env = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
  const app = await startApp({ upstream: world().upstream, env, now: at('2026-12-18') });
  t.after(() => app.close());
  const as = (/** @type {string} */ login) => (/** @type {string} */ path, /** @type {any} */ options = {}) =>
    app.api(path, { ...options, headers: { 'tailscale-user-login': login, 'x-forwarded-for': '100.64.0.9' } });
  const member = as('member@example.com');
  const owner = as('owner@example.com');
  for (let i = 0; i < 100 && (await member('/api/holidays')).data.scanning; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const { question } = (await member('/api/holidays')).data;
  assert.equal((await member('/api/holidays/asked', { method: 'POST', body: { id: question.id } })).data.ask, true);
  // Each person's own.
  assert.equal((await owner('/api/holidays/asked', { method: 'POST', body: { id: question.id } })).data.ask, true);
  assert.equal((await member('/api/holidays/christmas/plan', { method: 'POST', body: { episodes: [] } })).status, 403);
  assert.equal((await member(`/api/holidays/christmas/episodes/${SHOW}/1/3`, { method: 'PUT', body: { holiday: false } })).status, 403);

  const ask = (/** @type {any} */ body) => member(`/api/requests/tv/${SHOW}`, { method: 'PUT', body: { title: 'The Wire', ...body } });
  await ask({});
  await owner(`/api/requests/tv/${SHOW}/decision`, { method: 'POST', body: { approve: true } });
  // Already asked for the show: its Christmas episodes are a new ask.
  assert.equal((await ask({ holiday: 'christmas' })).data.request.status, 'pending');
  const notices = (await owner('/api/notifications')).data;
  assert.match(JSON.stringify(notices), /asked for The Wire, including Christmas episodes/);
});

test('holidays: an ask repeats only while it waits, or within the same year', async (t) => {
  let day = '2026-12-10';
  const app = await startApp({ upstream: world().upstream, now: () => at(day)() });
  t.after(() => app.close());
  const ask = async (/** @type {string} */ holiday) => (await app.api(`/api/requests/tv/${SHOW}`, { method: 'PUT', body: { title: 'The Wire', holiday } })).data.request.status;
  const approve = () => post(app, `/api/requests/tv/${SHOW}/decision`, { approve: true });
  await ask('christmas');
  await ask('halloween');
  day = '2027-01-05';
  assert.equal(await ask('christmas'), 'pending');
  day = '2026-12-11';
  await approve();
  assert.equal(await ask('christmas'), 'approved', 'decided this year');
  day = '2027-12-10';
  assert.equal(await ask('christmas'), 'pending', 'next year');
  assert.match(JSON.stringify((await app.api('/api/notifications')).data), /Approved: The Wire, including Halloween and Christmas episodes/);

  day = '2026-12-28';
  await ask('newyear');
  await approve();
  day = '2027-02-10';
  assert.equal(await ask('newyear'), 'pending', 'the New Year after');
});

test('holidays: Christmas leads December, and Hanukkah still has its own row', async (t) => {
  const app = await startApp({ upstream: world().upstream, now: at('2027-12-20') });
  t.after(() => app.close());
  const data = await settled(app, '/api/holidays');
  assert.equal(data.current.id, 'christmas');
  assert.ok(data.active.some((s) => s.id === 'hanukkah'));
  assert.deepEqual(data.rows.map((r) => r.holiday), ['christmas'], 'no Hanukkah episodes, so no row for it');
});

test('holidays: Plex not answering still leaves the icon and the settings', async (t) => {
  const { upstream } = world();
  const app = await startApp({ upstream: (call) => (call.url.port === '32400' ? json({}, 500) : upstream(call)), now: at('2026-12-18') });
  t.after(() => app.close());
  const { status, data } = await app.api('/api/holidays');
  assert.equal(status, 200);
  assert.deepEqual([data.current.id, data.question, data.rows, data.settings.off], ['christmas', null, [], false]);
});

test('holidays: shows known only from the watch history are the owner\'s', async (t) => {
  const { upstream } = world();
  const env = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
  const app = await startApp({
    env,
    now: at('2026-12-18'),
    upstream: (call) => {
      if (call.url.pathname.startsWith('/status/sessions/history')) return json({ MediaContainer: { Metadata: [{ type: 'episode', grandparentTitle: 'Gone Show' }] } });
      if (call.url.pathname === '/3/search/tv') return json({ results: [{ id: 999, name: 'Gone Show' }] });
      if (call.url.pathname === '/3/tv/999') {
        return json({ name: 'Gone Show', seasons: [{ season_number: 1 }], 'season/1': { episodes: [episode(1, 1, 'A Christmas Goodbye')] } });
      }
      return upstream(call);
    },
  });
  t.after(() => app.close());
  const titles = async (/** @type {string} */ login) => {
    const headers = { 'tailscale-user-login': login, 'x-forwarded-for': '100.64.0.9' };
    for (let i = 0; i < 100; i += 1) {
      const { data } = await app.api('/api/holidays/christmas/episodes', { headers });
      if (!data.scanning) return data.shows.map((s) => s.title);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('still reading the shows');
  };
  assert.deepEqual(await titles('owner@example.com'), ['Gone Show', 'The Wire']);
  assert.deepEqual(await titles('member@example.com'), ['The Wire']);
});
