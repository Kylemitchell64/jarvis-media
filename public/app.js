const { createApp, ref, reactive, computed, onMounted, nextTick, watch } = Vue;

const CATCHUP_POLL_MS = 2500; // how often an open show checks on its Add whole show / Catch up
const SEARCH_DELAY_MS = 400; // the pause in typing after which a search is sent

// Every change this page makes carries X-Requested-With. Another web site
// cannot add that header without permission, so the server refuses changes
// that arrive without it (or an Origin) from older browsers and WebViews.
const nativeFetch = window.fetch.bind(window);
// A request that gets no answer at all means the server cannot be reached; the
// offline banner is set from here (markOffline, in setup).
let markOffline = () => {};
window.fetch = (input, init = {}) => {
  const method = String(init.method || 'GET').toUpperCase();
  const options = method === 'GET' || method === 'HEAD' ? init : { ...init, headers: { 'X-Requested-With': 'jarvis', ...(init.headers || {}) } };
  return nativeFetch(input, options).catch((err) => {
    if (err instanceof TypeError) markOffline();
    throw err;
  });
};

// The hero's titles: the first five trending movies with a backdrop, minus any
// already in Plex. The server warms exactly these five backdrops (src/warmup.js),
// so the hero never fetches a picture nobody has cached.
const HERO_TITLES = 5;
const HERO_ROTATE_MS = 10000;
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function heroTitles(trending, isOwned) {
  return trending.filter(m => m.backdrop_path).slice(0, HERO_TITLES).filter(m => !isOwned(m)).map(m => ({ ...m, media_type: 'movie' }));
}

/** A part of the page with its own script and style, fetched the first time it is opened. */
const loadPart = (name, made) => new Promise((resolve, reject) => {
  const style = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: `/${name}.css` });
  const script = Object.assign(document.createElement('script'), { src: `/${name}.js`, onload: () => resolve(window[made]), onerror: reject });
  document.head.append(style, script);
});
const LiveTv = Vue.defineAsyncComponent(() => loadPart('livetv', 'JarvisLiveTv'));
const Holidays = Vue.defineAsyncComponent(() => loadPart('holidays', 'JarvisHolidays'));

// v-hold="title" lets a title be held (nav.js); .out marks a suggestion, which leaves when turned down.
const holdTitle = (el, { value, modifiers }) => {
  el.jarvisTitle = value;
  el.toggleAttribute('data-hold', !!value);
  el.toggleAttribute('data-out', !!modifiers.out);
};
const LEAVE_MS = 250;

createApp({
  components: { LiveTv, Holidays },
  directives: { hold: holdTitle },
  setup() {
    const liveOn = ref(false);
    function watchLive() {
      liveOn.value = true;
      pushLayer();
    }
    const tab = ref('home');
    const scrolled = ref(false);
    const searchOpen = ref(false);
    const searchQuery = ref('');
    const searchResults = ref([]);
    const searchInput = ref(null);

    const trendingMovies = ref([]);
    const trendingTV = ref([]);
    const popularMovies = ref([]);
    const recommendations = ref([]);

    const detail = ref(null);
    const detailRating = ref('');
    const detailLoading = ref(false); // the title's details are still on their way

    // message: shown in place of results when a search fails or finds nothing.
    // more: results are showing but slower sites are still being asked.
    // season/want: a "Get missing" search for one season of a show; showLow: show below-1080p movie results anyway.
    // total: aired episodes in that season (for the episode chips); want empty = every episode.
    // showSingles: show single-episode results of a season search as well as full-season packs.
    const sources = reactive({ loading: false, results: [], searchId: null, message: '', more: false, season: null, want: [], total: 0, showLow: false, showSingles: false });
    const torrents = ref([]);
    // Every computer running Jarvis that a download can go to; empty when there is only this one.
    const computers = ref([]);
    const downloadTo = ref('this'); // starts at this computer on every visit
    const qbt = reactive({ connected: false, version: '' });
    // The WARP tunnel for torrents and searches: 'on', 'off', 'unconfigured' (no dot), or '' (not checked yet).
    const vpn = reactive({ state: '' });
    const toast = reactive({ show: false, message: '', error: false, undo: null });
    const loading = reactive({ trendingMovies: true, trendingTV: true, popularMovies: true });

    const hotPicks = ref([]);
    const hotPicksLoading = ref(false);
    const extraRows = ref([]);
    const browseMovies = ref([]);
    const browsePage = ref(0);
    const browseLoading = ref(false);
    const browseHasMore = ref(true);
    const showBrowse = ref(false);

    // What Plex already has, keyed by TMDB id (see /api/plex/owned).
    const owned = reactive({ movies: {}, shows: {} });
    const library = reactive({
      loading: false, loaded: false, error: '', canDelete: false,
      movies: [], shows: [], view: 'movies', sort: 'added',
      onlyFinished: false, // Storage: only titles watched and untouched for a while
      filter: '', // the Library's own search box: titles in Plex only
      place: '', // one computer or drive, by the value of its choice; '' is all
    });
    const disk = ref(null);
    const libItem = ref(null);
    const openSeasons = reactive({});
    const del = reactive({ show: false, target: null, pin: '', busy: false, error: '' });
    const pinInput = ref(null);

    const isTV = JarvisNav.isTV;
    const health = ref(null);

    // Who this is and what the page may offer them (GET /api/me). Until it
    // answers, assume the owner: in LAN mode that is everyone, and the server
    // refuses anything a member may not do regardless.
    const me = ref({ name: '', login: '', role: 'owner', can: { download: true, delete: true, manage: true, watchlist: true, libraryChoice: true, request: false }, library: 'plex', access: { mode: 'lan' } });
    const can = computed(() => me.value.can);
    // The Library tab reads Plex, or Jellyfin for a person who chose it. Jellyfin's
    // choice is shown only while Jellyfin answers (health); if it does not, the
    // Library says so and offers Plex.
    const librarySource = computed(() => (me.value.library === 'jellyfin' ? 'jellyfin' : 'plex'));
    const LIBRARY_SOURCE_LABEL = { plex: 'Plex', jellyfin: 'Jellyfin' };
    const librarySourceName = computed(() => LIBRARY_SOURCE_LABEL[librarySource.value]);
    const jellyfinUp = computed(() => health.value?.services?.jellyfin === 'ok');
    const accessError = ref('');
    const notif = reactive({ open: false, items: [], unread: 0, view: 'notifications' });

    // Theme: theme.js owns the choices and applies them; this mirrors them for Settings.
    const appearance = window.JarvisAppearance;
    const look = reactive({ choice: appearance.get(), themes: appearance.themes, accents: appearance.accents });
    appearance.onChange((choice) => { look.choice = { ...choice }; });
    function setLook(changes) { appearance.set(changes); }

    // Settings (owner): server numbers that apply at once and are saved to jarvis-config.json.
    const settingsPanel = reactive({ open: false, page: '', loaded: false, saving: false, error: '' }); // and what /api/settings answers
    // Services: the connections health checks, the programs the stack keeps running, the log.
    const serverStatus = reactive({ programs: [], log: [], crashes: [], drives: [], pc: null, alerts: null, copies: [], warningsOnly: true, loading: false });
    const SERVICE_NAMES = { tmdb: 'TMDB', plex: 'Plex', qbt: 'qBittorrent', jellyfin: 'Jellyfin' };
    async function loadServices() {
      serverStatus.loading = true;
      try {
        // Each part by itself: one that fails keeps what was shown and is named, the others still arrive.
        const failures = [];
        const part = (name, url, show) => getJson(url).then(show).catch(() => { failures.push(name); });
        await Promise.all([
          part('programs', '/api/stack', d => { serverStatus.programs = d.services || []; }),
          part('server log', `/api/logs?lines=150${serverStatus.warningsOnly ? '&level=warn' : ''}`, d => { serverStatus.log = (d.lines || []).slice().reverse(); }), // newest first
          part('crashes', '/api/crashes', d => { serverStatus.crashes = d.crashes || []; }),
          part('drives', '/api/drives', d => { serverStatus.drives = d.disks || []; }),
          part('memory', '/api/system', d => { serverStatus.pc = d; }),
          part('needs attention', '/api/alerts', d => { serverStatus.alerts = d; }),
          part('copies', '/api/copies', d => { serverStatus.copies = d.copies || []; }),
          loadHealth(),
        ]);
        failed.status = failures;
      } finally {
        serverStatus.loading = false;
      }
    }
    const week = reactive({ box: null, busy: false, error: '' });
    async function showWeek() {
      Object.assign(week, { busy: true, error: '' });
      try {
        const [part, res] = await Promise.all([window.JarvisHistory || loadPart('history', 'JarvisHistory'), fetch('/api/history')]);
        if (!res.ok) throw new Error();
        part.draw(week.box, await res.json());
      } catch { week.error = 'That could not be loaded. Try again.'; }
      week.busy = false;
    }
    // The copy kept here of another computer's lists and watch history.
    function copyNote(id) {
      const c = serverStatus.copies.find(x => x.id === id);
      return c?.last ? ` · data copied ${timeAgo(c.last)}` : '';
    }
    function toggleWarningsOnly() {
      serverStatus.warningsOnly = !serverStatus.warningsOnly;
      loadServices();
    }

    /** How often the page looks for a computer that is being set up. */
    const NEW_COMPUTER_MS = 5000;
    // Devices (owner): the other computers downloads can go to, and ones that could be added.
    const devices = reactive({ found: [], self: '', setup: false, looking: false, busy: '', removing: '', message: '' });
    async function deviceCall(path, body) {
      const res = await fetch(`/api/computers/${path}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'That did not work. Try again.');
      return data;
    }
    async function findDevices() {
      Object.assign(devices, { looking: true, removing: '', message: '' });
      try {
        Object.assign(devices, await deviceCall('found'));
        if (!devices.found.length) devices.message = 'No other computers found. To set up a new one, tap Add a computer.';
      } catch (err) { devices.message = err.message; }
      devices.looking = false;
    }
    async function changeDevice(id, path, body, done) {
      Object.assign(devices, { busy: id, removing: '', message: '' });
      try {
        const data = await deviceCall(path, body);
        await Promise.all([loadComputers(), findDevices()]);
        devices.message = done(data);
      } catch (err) { devices.message = err.message; }
      devices.busy = '';
    }
    // What to run on a new Linux computer. The script ends by adding itself here,
    // so the page only has to notice.
    const setupSteps = computed(() => [
      { id: 'setup-tailscale', text: 'On the new computer, open a terminal and run this. It installs Tailscale and shows a link: sign in there with your own account.', address: 'sudo apt install -y curl && curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up' },
      { id: 'setup-jarvis', text: `Then run this. To copy it there, open https://${devices.self} on the new computer.`, address: `curl -fsSo jarvis.sh https://${devices.self}/api/setup/linux.sh && sudo bash jarvis.sh https://${devices.self}` },
    ]);
    let setupTimer = 0;
    function toggleSetup() {
      devices.setup = !devices.setup;
      copied.value = '';
      clearTimeout(setupTimer);
      if (devices.setup) setupTimer = setTimeout(watchForNew, NEW_COMPUTER_MS);
    }
    async function watchForNew() {
      const before = new Set(computers.value.map(c => c.id));
      await loadComputers();
      if (!devices.setup || !settingsPanel.open) { devices.setup = false; return; }
      const added = computers.value.find(c => c.id !== 'this' && !before.has(c.id));
      if (!added) { setupTimer = setTimeout(watchForNew, NEW_COMPUTER_MS); return; }
      devices.setup = false;
      await findDevices();
      devices.message = `${added.name} was added. You can send downloads to it now.`;
    }
    const addDevice = (f) => changeDevice(f.host, 'add', { host: f.host }, d => `${d.name} was added${d.saved ? '' : ' until the next restart: there is no config file to save to'}.`);
    function removeDevice(c) {
      if (devices.removing !== c.id) { devices.removing = c.id; return; } // the second tap removes
      changeDevice(c.id, 'forget', { id: c.id }, d => `${d.name} was removed. Its files are untouched.${d.told ? '' : ` It did not answer, so remove this computer in its own Settings too.`}`);
    }

    const SETTINGS_PAGES = {
      storage: ['Storage', 'Drives, backups and free space'],
      downloads: ['Downloads', 'What happens when one is done'],
      livetv: ['Live TV', 'Shows, movies and ads on the channel'],
      devices: ['Devices', 'Your computers running Jarvis'],
      turned: ['Turned down', 'Titles that are not suggested again'],
      holidays: ['Holidays', 'Holiday episodes, and when to ask'],
      theme: ['Theme', 'Colors, effects and text size'],
      status: ['Server status', 'Services, crashes and the log'],
    };
    function openSettingsPage(id) {
      settingsPanel.page = id;
      pushLayer();
      nextTick(async () => {
        document.querySelector('[data-layer] .notif-list')?.scrollTo(0, 0);
        if (id === 'livetv') (window.JarvisLiveTvSettings || (await loadPart('livetv', 'JarvisLiveTv'), window.JarvisLiveTvSettings))(document.getElementById('livetv-settings'));
      });
    }

    // Restarting Jarvis or the computer: the second press does it.
    const restart = reactive({ ask: '' });
    async function loadRestart() {
      const res = await fetch('/api/restart').catch(() => null);
      if (res?.ok) Object.assign(restart, await res.json());
    }
    function restartNote(what) {
      if (what === 'computer' && restart.ask === what && restart.watching) return 'Somebody is watching now: that would stop.';
      if (what === 'jarvis') return 'Takes a few seconds. Plex and Jellyfin go on.';
      return `Plex, Jellyfin and downloads stop for a few minutes.${restart.needsSignIn ? ' It is back once somebody signs in to Windows.' : ''}`;
    }
    async function restartNow(what) {
      if (restart.ask !== what) {
        restart.ask = what;
        setTimeout(() => { if (restart.ask === what) restart.ask = ''; }, 10000);
        loadRestart();
        return;
      }
      restart.ask = '';
      const res = await fetch('/api/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what }) }).catch(() => null);
      if (!res?.ok) { showToast((await res?.json().catch(() => null))?.error || 'It could not be restarted.'); return; }
      showToast('Restarting. This page comes back by itself.');
      let down = false;
      const timer = setInterval(async () => {
        const up = await fetch('/api/health').then(r => r.ok, () => false);
        if (!up) down = true;
        else if (down) { clearInterval(timer); location.reload(); }
      }, 1000);
    }

    async function openSettings() {
      settingsPanel.open = true;
      settingsPanel.page = can.value.manage ? '' : 'theme';
      settingsPanel.error = '';
      pushLayer();
      if (!can.value.manage) return; // the rest is for the owner
      loadRestart();
      loadServices();
      loadUpdate();
      loadComputers().then(findDevices);
      try {
        const res = await fetch('/api/settings');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load settings');
        Object.assign(settingsPanel, data, { loaded: true });
        await storagePart('settings');
      } catch (err) {
        settingsPanel.error = err.message;
      }
    }
    async function saveSettings() {
      if ([settingsPanel.lowDiskGB, settingsPanel.seedRemoveMinutes].includes('')) { // an empty field would be saved as 0
        settingsPanel.error = 'Fill in both numbers.';
        return;
      }
      settingsPanel.saving = true;
      settingsPanel.error = '';
      try {
        const res = await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lowDiskGB: Number(settingsPanel.lowDiskGB), seedRemoveMinutes: Number(settingsPanel.seedRemoveMinutes) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not save');
        Object.assign(settingsPanel, data);
        showToast(data.saved ? 'Saved.' : 'Applied until the next restart (no config file to save to).');
      } catch (err) {
        settingsPanel.error = err.message;
      } finally {
        settingsPanel.saving = false;
      }
    }

    // Connect: copy a service's address for its app, or open it.
    const connectOpen = ref(false);
    const copied = ref('');
    const isTvApp = Boolean(window.JarvisTVBridge);
    const isAndroid = /Android/i.test(navigator.userAgent);
    const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
    const playStore = (id) => `https://play.google.com/store/apps/details?id=${id}`;
    // How to install Jarvis as an app, in the words each browser uses.
    const installHow = () => {
      if (isIOS) return 'Open this in Safari, tap Share, then Add to Home Screen.';
      if (isAndroid) return 'Open this in Chrome, then menu > Install app.';
      return 'Open this in Chrome or Edge, then Install app in the address bar.';
    };
    const connectServices = computed(() => {
      const c = health.value?.connect || {};
      const list = [];
      // Without a public address (LAN mode) there is no Tailscale to set up.
      const remote = Boolean(c.jarvis);
      // First, because nothing else works on a device until Tailscale is on.
      if (remote) {
        const login = me.value.tailscaleAccount || (me.value.via === 'tailscale' ? me.value.login : '');
        const tailscale = { id: 'tailscale', name: 'Tailscale (do this first)',
          how: 'Every phone, tablet, computer or TV needs it before Jarvis, Jellyfin or go links will open.'
            + (c.tailnet ? ` Your network is ${c.tailnet}: the Tailscale app shows it once you are in.` : ''),
          steps: [
            'Scan the code with the new device and install the Tailscale app.',
            login ? 'Open it and sign in with this account (copy it below).' : 'Open it and sign in with the account the owner uses for Tailscale, or accept their invite.',
            'Turn the switch on (Connected), then scan the Jarvis code.',
          ],
          address: login, addressLabel: 'Sign in as', open: '', app: playStore('com.tailscale.ipn'), links: [],
          qr: '/api/connect/qr/tailscale', qrAlt: 'QR code for the Tailscale download page' };
        if (me.value.role === 'owner') {
          tailscale.links = [
            { label: 'Invite someone', url: 'https://login.tailscale.com/admin/users' },
            { label: 'Your devices', url: 'https://login.tailscale.com/admin/machines' },
          ];
        }
        list.push(tailscale);
      }
      if (c.jellyfin) {
        list.push({ id: 'jellyfin', name: 'Jellyfin', how: 'In the Jellyfin app: Add server, paste this address, then sign in.',
          address: c.jellyfin, open: c.jellyfin, app: playStore('org.jellyfin.mobile') });
      }
      list.push({ id: 'plex', name: 'Plex', how: 'The Plex app finds this server by itself: sign in with your Plex account.',
        address: '', open: 'https://app.plex.tv/desktop', app: playStore('com.plexapp.android') });
      // The address is the public one, or the one this page is open on in LAN mode.
      list.push(remote
        ? { id: 'jarvis', name: 'Jarvis', how: installHow(), address: c.jarvis, open: '', app: '',
          qr: '/api/connect/qr/jarvis', qrAlt: 'QR code for the Jarvis address' }
        : { id: 'jarvis', name: 'Jarvis', how: installHow(), address: location.origin, open: '', app: '' });
      list.push({ id: 'go', name: 'Go links', how: 'Type go/jarvis, go/plex or go/jellyfin in any browser.',
        address: 'http://go/', open: 'http://go/', app: '' });
      return list;
    });
    function openConnect() {
      copied.value = '';
      connectOpen.value = true;
      pushLayer();
    }
    async function copyAddress(service) {
      try {
        await navigator.clipboard.writeText(service.address);
      } catch {
        // Older browsers: copy through a hidden text box.
        const box = document.createElement('textarea');
        box.value = service.address;
        box.setAttribute('readonly', '');
        box.style.position = 'fixed';
        box.style.opacity = '0';
        document.body.appendChild(box);
        box.select();
        document.execCommand('copy');
        box.remove();
      }
      copied.value = service.id;
      showToast(service.addressLabel ? 'Account copied' : service.id.startsWith('setup-') ? 'Command copied' : `${service.name} address copied`);
    }
    function openLink(url) {
      if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener');
    }
    function resetLook() { appearance.reset(); }
    // About: the version and uptime from /api/health, and the TV app's version inside the TV app.
    const about = reactive({ open: false });
    const tvAppVersion = isTvApp ? window.JarvisTVBridge.version() : '';
    const versionLabel = computed(() => {
      const h = health.value;
      return h?.version ? `Jarvis Media ${h.version}${h.commit ? ` (${h.commit})` : ''}` : 'Jarvis Media';
    });
    // "2 d 4 h", "3 h 5 min" or "5 min": uptime as a person reads it.
    const uptimeText = computed(() => {
      const s = health.value?.uptimeSec;
      if (typeof s !== 'number') return 'Unknown';
      const d = Math.floor(s / 86400);
      const h = Math.floor((s % 86400) / 3600);
      const m = Math.floor((s % 3600) / 60);
      if (d) return `${d} d ${h} h`;
      if (h) return `${h} h ${m} min`;
      return m ? `${m} min` : 'Under a minute';
    });
    function openAbout() {
      about.open = true;
      pushLayer();
      loadHealth(); // the uptime is from the last 60-second poll otherwise
      loadUpdate();
    }

    // Update available (owner): a newer green commit on main. Shown in Settings and
    // About; the button starts the same deploy the PC runs by hand.
    const updateInfo = reactive({ state: '', reason: '', current: '', target: '', behind: 0, titles: [], canStart: false, log: '' });
    const updateRun = reactive({ busy: false, watching: false, message: '' });
    const UPDATE_POLL_MS = 5000;
    // A deploy takes a minute or two, or several when packages changed; past this, say so instead of waiting on.
    const UPDATE_GIVE_UP_MS = 10 * 60 * 1000;
    let updateTimer = 0;
    const updateShown = computed(() => can.value.manage && (updateInfo.state === 'available' || updateInfo.state === 'updating'));
    const updateLine = computed(() => {
      if (updateInfo.state === 'updating') return 'Updating, the site will be back in a minute.';
      const n = updateInfo.behind;
      return `Update available: ${n} change${n === 1 ? '' : 's'} on main.`;
    });
    // Why this computer offers no update, for the two reasons its owner can act on.
    const UPDATE_NOTES = {
      'local-changes': 'Updates wait until this folder has no local changes.',
      'no-updater': 'Updates are done by hand: see docs/DEVICES.md.',
    };
    const updateNote = computed(() => (updateInfo.state === 'unsupported' && UPDATE_NOTES[updateInfo.reason]) || '');
    async function loadUpdate() {
      if (!can.value.manage) return;
      try {
        const res = await fetch('/api/update');
        if (!res.ok) return;
        Object.assign(updateInfo, await res.json());
        if (updateInfo.state === 'updating') watchUpdate();
      } catch {
        // Quiet by design: without an answer the offer simply does not show.
      }
    }
    async function startUpdate() {
      if (updateRun.busy || !updateInfo.canStart) return;
      updateRun.busy = true;
      updateRun.message = '';
      try {
        const res = await fetch('/api/update', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not start the update.');
        Object.assign(updateInfo, data);
        watchUpdate();
      } catch (err) {
        updateRun.message = err instanceof TypeError ? 'Could not reach Jarvis. Try again.' : err.message;
      } finally {
        updateRun.busy = false;
      }
    }
    // Follows the update until the server answers with a new commit, then reloads the page.
    // The server is down for a moment while it restarts: those errors just mean "keep waiting".
    function watchUpdate() {
      if (updateRun.watching) return;
      updateRun.watching = true;
      const from = updateInfo.current;
      const started = Date.now();
      updateTimer = setInterval(async () => {
        if (Date.now() - started > UPDATE_GIVE_UP_MS) {
          stopWatching();
          updateRun.message = `This is taking longer than a few minutes. Check ${updateInfo.log}.`;
          return;
        }
        let data;
        try {
          const res = await fetch('/api/update');
          if (!res.ok) return;
          data = await res.json();
        } catch {
          return;
        }
        if (data.current && data.current !== from) {
          location.reload();
          return;
        }
        Object.assign(updateInfo, data);
        if (data.state !== 'updating') {
          stopWatching();
          updateRun.message = `The update did not go through. Jarvis is still on the previous version; see ${updateInfo.log}.`;
        }
      }, UPDATE_POLL_MS);
    }
    function stopWatching() {
      clearInterval(updateTimer);
      updateRun.watching = false;
    }

    // Welcome guide: once per person on each device, shown only after the role is known.
    // Never on the TV, and not when the page was opened on a link (a deep link must not be covered).
    const guide = reactive({ open: false, step: 0 });
    const guideBtn = ref(null);
    const GUIDE_START = [
      { title: 'Welcome to Jarvis Media', text: 'Browse what is on Plex and what is trending. For a title Plex has, press Play in Plex to watch it.' },
      { title: 'My List', text: 'Save titles to My List to watch later. Only you see your list.' },
    ];
    const guideSteps = computed(() => (can.value.manage ? [
      ...GUIDE_START,
      { title: 'Find downloads', text: 'For a title Plex does not have, press Find Downloads on its page to search for a 1080p copy.' },
      { title: 'Alerts and Settings', text: 'The bell lists alerts and the titles people ask for. Settings holds the disk and download limits.' },
      { title: 'Connect a device', text: 'Connect shows the address for each app. Sign a new phone or TV in to Tailscale first.' },
    ] : [
      ...GUIDE_START,
      { title: 'Ask for a title', text: 'If a title is not here yet, press Request on its page. The owner sees the ask and decides.' },
    ]));
    const guideStep = computed(() => guideSteps.value[guide.step] || guideSteps.value[0]);
    const guideLast = computed(() => guide.step >= guideSteps.value.length - 1);
    // Storage can be blocked (some private modes). Then the guide is treated as seen, so it never shows by itself.
    const guideKey = () => `jarvis-guide-seen:${me.value.id}`;
    function guideSeen() {
      try { return localStorage.getItem(guideKey()) === '1'; } catch { return true; }
    }
    function maybeShowGuide() {
      if (isTV || guide.open || guideSeen()) return;
      if (location.pathname !== '/' || location.search || location.hash) return;
      openGuide();
    }
    function openGuide() {
      guide.step = 0;
      guide.open = true;
      pushLayer();
      nextTick(() => guideBtn.value?.focus({ preventScroll: true }));
    }
    function guideStepBy(delta) {
      guide.step = Math.min(Math.max(guide.step + delta, 0), guideSteps.value.length - 1);
      nextTick(() => guideBtn.value?.focus({ preventScroll: true }));
    }
    function guideForward() {
      if (guideLast.value) goBack();
      else guideStepBy(1);
    }
    // Every way out of the guide runs through closeTop(), so this is the one place that marks it seen.
    function closeGuide() {
      guide.open = false;
      try { localStorage.setItem(guideKey(), '1'); } catch { /* blocked: it may show again */ }
    }

    /** How long "Play in Plex" waits for Jarvis to answer. */
    const PLEX_LINK_MS = 4000;
    /** Shown when the phone app cannot be sent to a title. */
    const plexNote = reactive({ show: false, web: '' });
    const plexHome = reactive({ continueWatching: [], recentlyAdded: [], machineId: '' });
    const myList = ref([]);
    const trailer = ref(null);
    const catalogError = ref('');

    let searchTimeout = null;

    // TMDB images come through Jarvis: resized, WebP where supported, cached on the PC.
    const poster = (path) => path ? `/api/img/poster${path}` : '';
    const backdrop = (path) => path ? `/api/img/backdrop${path}` : '';
    const plexThumb = (path) => path ? `/api/plex/thumb?w=240&path=${encodeURIComponent(path)}` : '';

    // Thumbs up and down, each person's own. A thumb down keeps a title out of
    // every suggestion; search and what you have still show it.
    const ratings = ref([]);
    const thumbOf = (item, type) => (item && ratings.value.find(r => r.id === item.id && r.media_type === type)?.rating) || '';
    const turnedDown = computed(() => ratings.value.filter(r => r.rating === 'down'));
    // Plex's keys of those, for the rows that come from Plex.
    const turnedDownKeys = computed(() => new Set(turnedDown.value.map(r => owned[r.media_type === 'tv' ? 'shows' : 'movies'][r.id]?.key)));
    async function loadRatings() {
      try {
        ratings.value = (await getJson('/api/ratings')).items || [];
      } catch (err) {
        console.error('Ratings error:', err);
      }
    }
    /** A Library or Plex card has no TMDB artwork or date of its own, which a saved list needs. */
    const withArtwork = async (item, type) => (item.poster_path ? item : { ...item, ...await getJson(`/api/details/${type}/${item.id}`) });
    // The same thumb again takes it back.
    const rate = (item, type, value) => once(`rate:${type}:${item.id}`, async () => {
      const again = thumbOf(item, type) === value;
      try {
        const what = again ? item : await withArtwork(item, type).catch(() => item);
        const res = await fetch(`/api/ratings/${type}/${item.id}`, again ? { method: 'DELETE' } : {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rating: value,
            title: what.title || what.name,
            poster_path: what.poster_path,
            year: (what.release_date || what.first_air_date || what.year || '').slice(0, 4),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not save that');
        await loadRatings();
        // Taking a thumb down back brings the title into the rows again. A new one
        // only hides it: reading the rows now would move them under the selection.
        if (again && value === 'down') loadHome();
        loadRecommended();
      } catch (err) {
        showToast(err.message);
      }
    });

    // A movie you have is hidden from the browse rows. A show is hidden only
    // when you have every aired episode; otherwise it stays, with a count.
    function hideOwned(item, type) {
      if (!item) return false;
      if (thumbOf(item, type) === 'down') return true;
      if (type === 'tv') return owned.shows[item.id]?.complete === true;
      return !!owned.movies[item.id];
    }

    function ownedLabel(item, type) {
      if (!item) return '';
      if (type === 'tv') {
        const s = owned.shows[item.id];
        if (s) return s.complete || !s.aired ? 'In library' : `Have ${s.have}/${s.aired}`;
      } else if (owned.movies[item.id]) {
        return 'In library';
      }
      // Not in Plex yet, but maybe in qBittorrent.
      const t = torrentsFor(item, type)[0];
      if (!t) return '';
      return torrentDone(t) ? 'Downloaded' : `Downloading ${Math.floor(t.progress * 100)}%`;
    }

    // --- Films that are not out yet (release.js) ---
    const releaseText = (item) => JarvisRelease.releaseNotice(JarvisRelease.releaseState(item));
    const notOut = (item, type) => type === 'movie' && JarvisRelease.releaseState(item).state === 'upcoming';
    // The one label a poster has room for.
    const posterLabel = (item, type) => ownedLabel(item, type) || (notOut(item, type) ? 'Not out yet' : '');

    // --- Matching qBittorrent torrents to a title ---
    // Release names start with the title and usually carry the year, which tells two films of one name apart.
    const normName = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
    // What may follow a show's title. Any other word makes it another show.
    const AFTER_SHOW = /^((the )?(complete|final)\b|s\d|e\d|\d|(season|series|ep|part|vol|us|uk|web|multi|dual|uncut|proper)\b|blu|hd|dvd|$)/;

    function torrentMatches(t, item, type) {
      const title = normName(item.title || item.name);
      if (!title) return false;
      const name = ` ${normName(t.name)} `;
      if (!name.startsWith(` ${title} `)) return false;
      const year = Number((item.release_date || item.first_air_date || '').slice(0, 4));
      if (type === 'tv') return AFTER_SHOW.test(name.slice(title.length + 2).trim());
      if (/ s\d\d?(e\d+)? | season \d/.test(name)) return false; // a show with the film's name
      if (!year) return true;
      const years = (name.match(/ (19|20)\d\d(?= )/g) || []).map(Number);
      return !years.length || years.some(y => Math.abs(y - year) <= 1);
    }

    function torrentsFor(item, type) {
      if (!item || !torrents.value.length) return [];
      return torrents.value.filter(t => torrentMatches(t, item, type));
    }

    const torrentDone = (t) => t.progress >= 1 || /UP$/.test(t.state || '');
    function torrentLabel(t) {
      const s = t.state || '';
      if (s === 'error' || s === 'missingFiles') return 'Error';
      if (/^checking/.test(s) || s === 'moving') return 'Checking';
      if (torrentDone(t)) return /^(uploading|stalledUP|forcedUP)$/.test(s) ? 'Downloaded · seeding' : 'Downloaded';
      if (s === 'metaDL') return 'Getting file info';
      if (s === 'stalledDL') return 'Waiting for peers';
      if (/^(paused|stopped)DL$/.test(s)) return 'Paused';
      if (s === 'queuedDL') return 'Queued';
      return 'Downloading';
    }
    // "38 seeds (of 4114) · 12 peers": how many seeds it is actually connected to,
    // out of how many exist, so a stalled download is obvious.
    function seedsText(t) {
      const connected = Number(t.num_seeds) || 0;
      const total = Number(t.num_complete) || 0;
      const peers = Number(t.num_leechs) || 0;
      if (!connected) return total ? `No seeds connected yet (${total} exist)` : 'No seeds found';
      return `${connected} seed${connected === 1 ? '' : 's'}${total > connected ? ` (of ${total})` : ''} · ${peers} peer${peers === 1 ? '' : 's'}`;
    }
    // A site counts the seeds that exist; behind a VPN without port forwarding
    // this PC reaches only some. Once a download has had time to connect, say
    // when that leaves it slow.
    const SLOW_CHECK_AFTER_SEC = 120;
    const SLOW_MIN_TOTAL_SEEDS = 10;
    const SLOW_REACHABLE_SHARE = 0.3;
    const SLOW_ETA_SEC = 30 * 60;
    function slowText(t) {
      if (torrentDone(t) || !/^(downloading|stalledDL|forcedDL)$/.test(t.state || '')) return '';
      if (Date.now() / 1000 - (Number(t.added_on) || 0) < SLOW_CHECK_AFTER_SEC) return '';
      const connected = Number(t.num_seeds) || 0;
      const total = Number(t.num_complete) || 0;
      const eta = Number(t.eta) || 0;
      const long = !eta || eta >= SLOW_ETA_SEC; // 0 or 8640000 = qBittorrent has no estimate
      if (total < SLOW_MIN_TOTAL_SEEDS || connected / total >= SLOW_REACHABLE_SHARE || !long) return '';
      return `Slow: only ${connected} of ${total} seeds can be reached from here, so this may take a while. Another release with more seeds may be faster.`;
    }
    function formatEta(sec) {
      if (!sec || sec >= 8640000) return '';
      if (sec < 60) return `${sec}s left`;
      const m = Math.round(sec / 60);
      return m < 60 ? `${m} min left` : `${Math.floor(m / 60)}h ${m % 60}m left`;
    }

    // The search result is already in qBittorrent (same name, or same info-hash in its magnet link).
    function resultTorrent(r) {
      const hash = r.hash || (/btih:([0-9a-f]{40})/i.exec(r.fileUrl || '') || [])[1]?.toLowerCase();
      const name = normName(r.fileName);
      return torrents.value.find(t => t.computer === downloadTo.value && ((hash && t.hash === hash) || normName(t.name) === name));
    }
    const resultInDownloads = (r) => !!resultTorrent(r);

    // Hero: the title on screen. It stands still while the pointer or focus is in
    // it, a sheet is open or the tab is hidden, and never rotates on the TV or with
    // reduced motion. The dots pick a title by hand.
    const heroPool = computed(() => heroTitles(trendingMovies.value, m => hideOwned(m, 'movie')));
    const heroIndex = ref(0);
    const hero = computed(() => (heroPool.value.length ? heroPool.value[heroIndex.value % heroPool.value.length] : null));
    const heroLoading = computed(() => loading.trendingMovies && !trendingMovies.value.length);
    const homeFailed = computed(() => !!catalogError.value && !trendingMovies.value.length && !loading.trendingMovies);
    const heroHold = ref(false);
    const pageHidden = ref(document.hidden);
    /** The held title while its menu is up. */
    const holding = ref(null);
    const sheetOpen = computed(() => !!(holding.value || liveOn.value || detail.value || libItem.value || trailer.value || holidayView.open || del.show || rm.show || notif.open || settingsPanel.open || storage.open || connectOpen.value || about.open || guide.open));
    const heroAuto = computed(() => !isTV && !REDUCED_MOTION && !pageHidden.value && !sheetOpen.value && !heroHold.value && heroPool.value.length > 1);
    function heroGo(i) {
      const n = heroPool.value.length;
      if (n) heroIndex.value = ((i % n) + n) % n;
    }
    let heroTimer = 0;
    // The timer exists only while the hero should move, so nothing ticks behind a sheet.
    function heroAutoplay(on) {
      clearInterval(heroTimer);
      heroTimer = on ? setInterval(() => heroGo(heroIndex.value + 1), HERO_ROTATE_MS) : 0;
    }
    // The next backdrop is fetched while the current one is still showing, so the fade never waits for it.
    watch([heroIndex, () => heroPool.value.length], () => {
      const pool = heroPool.value;
      if (pool.length > 1) new Image().src = backdrop(pool[(heroIndex.value + 1) % pool.length].backdrop_path);
    });

    const detailTorrents = computed(() => (detail.value ? torrentsFor(detail.value, detail.value.media_type) : []));

    const detailOwned = computed(() => {
      const d = detail.value;
      if (!d) return null;
      if (d.media_type === 'tv') {
        const s = owned.shows[d.id];
        return s ? { type: 'tv', ...s } : null;
      }
      const m = owned.movies[d.id];
      return m ? { type: 'movie', ...m } : null;
    });

    // [5,6,7,9] -> "E5–7, E9"
    function episodeRanges(nums) {
      const out = [];
      for (let i = 0; i < nums.length; i++) {
        let j = i;
        while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
        out.push(i === j ? `E${nums[i]}` : `E${nums[i]}–${nums[j]}`);
        i = j;
      }
      return out.join(', ');
    }

    // Minutes in a typical episode of a show: TMDB's list is often empty now,
    // so fall back to the latest episode's runtime.
    function episodeRuntime(d) {
      const listed = Array.isArray(d?.episode_run_time) ? d.episode_run_time.find(n => n > 0) : 0;
      return Math.round(listed || d?.last_episode_to_air?.runtime || 0);
    }

    // Seasons of the open show that have aired, with how many episodes have aired in each.
    const airedSeasons = computed(() => {
      const d = detail.value;
      if (!d || d.media_type !== 'tv' || !Array.isArray(d.seasons)) return [];
      // TMDB lists a running season's future episodes too: only aired ones count.
      const last = d.last_episode_to_air;
      const airedIn = (s) => {
        if (!last) return s.episode_count;
        if (s.season_number > last.season_number) return 0;
        return s.season_number === last.season_number ? Math.min(s.episode_count, last.episode_number) : s.episode_count;
      };
      return d.seasons
        .filter(s => s.season_number >= 1 && airedIn(s) > 0)
        .map(s => ({ number: s.season_number, total: airedIn(s) }));
    });

    // Per season of the open show: how many episodes Plex has, and which are missing.
    const detailSeasons = computed(() => {
      const mine = detailOwned.value;
      if (!mine || mine.type !== 'tv') return [];
      return airedSeasons.value.map(({ number, total }) => {
        const have = new Set(mine.seasons[number] || []);
        const missing = [];
        for (let n = 1; n <= total; n++) if (!have.has(n)) missing.push(n);
        return {
          number,
          have: total - missing.length,
          total,
          missing: missing.length === total ? '' : episodeRanges(missing),
          missingList: missing,
        };
      });
    });

    // Why the open film cannot be had yet. Not said of one that is here or on its way.
    const detailNotice = computed(() => (detail.value?.media_type === 'movie' && !detailOwned.value && !libItem.value && !detailJellyfin.value && !detailTorrents.value.length
      ? releaseText(detail.value) : ''));

    const detailMissing = computed(() => detailSeasons.value.filter(s => s.missingList.length));

    // Movies: hide anything below 1080p while a 1080p or 4K release exists. When
    // none does yet (a new movie), say so, and keep the lower ones behind a tap.
    const isHigh = (r) => r.quality?.resolution === '1080p' || r.quality?.resolution === '4K';
    // Only once every site has answered: the fastest often sends its lower-quality copies first.
    const lowQualityMovie = computed(() => detail.value?.media_type === 'movie' && !sources.loading && !sources.more
      && sources.results.length > 0 && !sources.results.some(isHigh));
    // A season search: full-season packs first; single episodes only on request,
    // or when no pack exists. Results for other seasons are dropped.
    const seasonResults = computed(() => {
      if (sources.season === null) return { packs: [], singles: [] };
      const packs = [];
      const singles = [];
      const chosen = sources.want.length ? new Set(sources.want) : null;
      for (const r of sources.results) {
        const eps = r.eps; // worked out by the server (src/episodes.js)
        if (!eps || eps.season !== sources.season) continue;
        if (!eps.episodes.length) packs.push(r);
        else if (!chosen || eps.episodes.every(e => chosen.has(e))) singles.push(r);
      }
      return { packs, singles };
    });
    const visibleSources = computed(() => {
      if (sources.season !== null) {
        const { packs, singles } = seasonResults.value;
        if (!packs.length) return singles;
        return sources.showSingles ? [...packs, ...singles] : packs;
      }
      if (detail.value?.media_type !== 'movie' || sources.showLow) return sources.results;
      return sources.results.filter(isHigh);
    });
    // A show: complete packages, then several seasons, one season, episodes;
    // within each, the server's one ranking (src/quality.js).
    const SCOPE_ORDER = { complete: 0, seasons: 1, season: 2, episode: 3 };
    const scopeGroup = (r) => detail.value?.media_type === 'tv' ? (SCOPE_ORDER[r.scope?.kind] ?? 4) : 0;
    const byRank = (a, b) => scopeGroup(a) - scopeGroup(b) || (b.rank ?? 0) - (a.rank ?? 0);
    // The best of the rows on screen, wherever it sits: while sites are still
    // answering, a better one can arrive below the first.
    // A file far too small for the film's length is listed, but never recommended.
    const fullSize = computed(() => visibleSources.value.filter(r => !r.tooSmall));
    const bestSource = computed(() => fullSize.value.reduce((best, r) => (!best || byRank(r, best) < 0 ? r : best), null));
    const mostSeeds = computed(() => Math.max(...fullSize.value.map(r => r.nbSeeders)));
    const topScore = computed(() => Math.max(...fullSize.value.map(r => r.quality.score)));
    const hiddenSources = computed(() => sources.season !== null ? 0 : sources.results.length - visibleSources.value.length);
    const hiddenSingles = computed(() => {
      const { packs, singles } = seasonResults.value;
      return packs.length && !sources.showSingles ? singles.length : 0;
    });

    // A full-season pack with some episodes left out: about that share of its size
    // (the real file sizes are only known once the torrent is added).
    const isPack = (r) => sources.season !== null && r.eps && r.eps.season === sources.season && !r.eps.episodes.length;
    const partialPack = (r) => isPack(r) && sources.want.length > 0 && sources.total > 0;
    // For a title first made in another language, a release that names no audio
    // may hold only the original or a dub: say so.
    const audioUnstated = (r) => !r.quality.audio && !r.quality.language
      && !!detail.value?.original_language && detail.value.original_language !== 'en';
    const shownSizeGB = (r) => {
      const full = Number(r.quality?.sizeGB) || 0;
      if (!partialPack(r)) return full;
      return +(full * sources.want.length / sources.total).toFixed(1);
    };

    // Episode chips of a season search: tap to leave an episode out of the pack.
    const episodeChosen = (n) => !sources.want.length || sources.want.includes(n);
    function toggleEpisode(n) {
      const all = Array.from({ length: sources.total }, (_, i) => i + 1);
      const current = sources.want.length ? sources.want : all;
      const next = current.includes(n) ? current.filter(e => e !== n) : [...current, n].sort((a, b) => a - b);
      if (!next.length) return; // at least one episode
      sources.want = next.length === sources.total ? [] : next;
    }
    const qualityNotice = computed(() => {
      if (!lowQualityMovie.value) return '';
      const name = detail.value.title || 'This movie';
      // 1080p copies appear once a movie is out digitally, so judge "new" by that
      // date; without one, by its first release.
      const release = JarvisRelease.releaseState(detail.value);
      const digital = Date.parse(release.digitalDate);
      const first = Date.parse(detail.value.release_date || '');
      const day = 24 * 3600 * 1000;
      const soon = release.state === 'upcoming' || release.state === 'theaters'
        || (release.state !== 'digital' && Number.isNaN(digital) && Date.now() - first < 150 * day);
      if (soon) {
        return `No 1080p release of ${name} yet. It isn't out on digital yet; 1080p copies usually appear within days of its streaming or digital release. Check back later.`;
      }
      if (Date.now() - digital < 45 * day) {
        return `No 1080p release of ${name} yet. It came out on digital recently, and higher quality usually turns up within a few weeks. Check back later.`;
      }
      return `No 1080p release of ${name} on the search sources Jarvis can reach right now. A better copy may exist on sites that aren't available, so try again in a few days.`;
    });

    // Case, accents and punctuation don't matter.
    const foldTitle = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); // "It's" -> "its", not "it s"

    // Import folder (owner): own rips dropped next to the Movies folder, each
    // matched to a movie and moved into the library.
    const imports = reactive({ folder: '', files: [], picking: '', query: '', results: [], searching: false });
    async function loadImports() {
      if (!can.value.manage) return;
      try {
        const res = await fetch('/api/import');
        if (res.ok) Object.assign(imports, await res.json());
      } catch { /* the box just stays hidden */ }
    }
    // "The.Movie.2009.1080p.mkv" -> "The Movie 2009", a starting point for the search.
    const guessTitle = (name) => name.split('/').pop().replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ')
      .replace(/\b(1080p|2160p|720p|480p|bluray|remux|web[- ]?dl|x26[45]|hevc|title\d+)\b.*$/i, '').trim();
    let importSeq = 0;
    let importTimeout = null;
    // The title box searches as you type, with the same pause as the header search.
    function typeImport(text) {
      imports.query = text;
      clearTimeout(importTimeout);
      importSeq += 1; // the answer for the old text is out of date
      imports.results = [];
      imports.searching = !!text.trim();
      if (imports.searching) importTimeout = setTimeout(searchImport, SEARCH_DELAY_MS);
    }
    async function searchImport() {
      clearTimeout(importTimeout);
      const seq = ++importSeq; // an answer to an older search, or for another file, is not wanted any more
      const q = imports.query.trim();
      imports.searching = !!q;
      if (!q) return;
      try {
        const data = await getJson(`/api/search?q=${encodeURIComponent(q)}`);
        if (seq === importSeq) imports.results = (data.results || []).filter(r => r.media_type === 'movie' && r.release_date).slice(0, 6);
      } catch (err) { showToast(err.message); } finally {
        if (seq === importSeq) imports.searching = false;
      }
    }
    function pickImport(file) {
      imports.picking = file.name;
      imports.query = guessTitle(file.name);
      imports.results = [];
      searchImport();
    }
    const importMovie = (file, movie) => once(`import:${file.name}`, async () => {
      try {
        const res = await fetch('/api/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: file.name, title: movie.title, year: Number(movie.release_date.slice(0, 4)) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not import it');
        showToast(`Moved into the library as ${data.title}. Plex is scanning it.`);
        imports.picking = '';
        await loadImports();
      } catch (err) {
        showToast(err.message);
      }
    });

    // The header search also looks in Plex: titles there come first, including
    // ones TMDB does not know (home videos, own rips).
    const LIBRARY_MATCHES_MAX = 12;
    const libraryMatches = computed(() => {
      const want = foldTitle(searchQuery.value);
      if (!want || !library.loaded) return [];
      const hit = (x) => foldTitle(x.title).includes(want);
      return [
        ...library.movies.filter(hit).map(item => ({ item, kind: 'movie' })),
        ...library.shows.filter(hit).map(item => ({ item, kind: 'show' })),
      ].slice(0, LIBRARY_MATCHES_MAX);
    });

    const sortedLibrary = computed(() => {
      const fold = foldTitle;
      const want = fold(library.filter);
      const source = library.onlyFinished ? canFree.value : library;
      const list = (library.view === 'movies' ? source.movies : source.shows)
        .filter(x => (!want || fold(x.title).includes(want)) && (!library.place || onPlace(x, library.place)));
      const untouched = (x) => x.lastViewedAt || x.addedAt || 0;
      if (library.sort === 'title') list.sort((a, b) => a.title.localeCompare(b.title));
      else if (library.sort === 'size') list.sort((a, b) => b.size - a.size);
      else if (library.sort === 'stale') list.sort((a, b) => untouched(a) - untouched(b));
      else list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      return list;
    });

    // Which computer and drive each title is on (/api/places). The filter shows
    // only when there is more than one to choose from.
    const places = reactive({ choices: [], titles: {} });
    const onPlace = (item, value) => places.titles[item.key]?.[value] || 0;
    const placeOptions = computed(() => {
      const list = library.view === 'movies' ? library.movies : library.shows;
      return places.choices.map((c) => {
        const count = list.filter(x => onPlace(x, c.value)).length;
        return { ...c, count, text: `${c.part ? '\u2003' : ''}${c.label}${c.off ? ' (off)' : ''} \u00b7 ${count}` };
      });
    });
    async function loadPlaces(fresh = false) {
      const source = librarySource.value;
      let data = null;
      try {
        const res = await fetch(`/api/places?source=${source}${fresh ? '&fresh=1' : ''}`);
        if (res.ok) data = await res.json();
      } catch { /* the filter just stays hidden */ }
      if (source !== librarySource.value) return;
      places.choices = data?.choices || [];
      places.titles = data?.titles || {};
      if (!places.choices.some(c => c.value === library.place)) library.place = '';
    }

    // Storage: what has been watched and left alone for a while, and so could
    // go to free space. Only a suggestion; deleting stays one title at a time.
    const STALE_DAYS = 90;
    const fullyWatched = (x) => (x.episodeCount !== undefined ? x.episodeCount > 0 && x.watchedCount >= x.episodeCount : !!x.watched);
    const canFree = computed(() => {
      const cutoff = Date.now() / 1000 - STALE_DAYS * 86400; // Plex times are in seconds
      const pick = (list) => list.filter(x => fullyWatched(x) && (x.lastViewedAt || x.addedAt || 0) < cutoff);
      const movies = pick(library.movies);
      const shows = pick(library.shows);
      return { movies, shows, count: movies.length + shows.length, bytes: [...movies, ...shows].reduce((s, x) => s + x.size, 0) };
    });
    function showCanFree() {
      library.onlyFinished = true;
      library.sort = 'size';
      library.view = canFree.value.movies.length || !canFree.value.shows.length ? 'movies' : 'shows';
    }

    const libraryTotals = computed(() => ({
      movies: library.movies.reduce((s, m) => s + m.size, 0),
      shows: library.shows.reduce((s, m) => s + m.size, 0),
    }));

    const formatRes = (r) => !r ? '' : /^\d+$/.test(r) ? `${r}p` : r.toUpperCase();
    const formatDate = (unix) => unix ? new Date(unix * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'Never';

    // Actions in progress, by key ("add:<link>", "pause:<hash>", ...). A second
    // tap while one runs is ignored, and the button shows as disabled.
    const busy = reactive(new Set());
    async function once(key, fn) {
      if (busy.has(key)) return undefined;
      busy.add(key);
      try {
        return await fn();
      } finally {
        busy.delete(key);
      }
    }

    // One toast at a time: a new one restarts the timer instead of being hidden
    // early by the previous one's. Failures get the error style.
    let toastTimer = null;
    /** On a TV, where the remote goes back to from a message with Undo. */
    let afterToast = null;
    const onMessage = () => !!document.activeElement?.closest('.toast');
    function closeToast() {
      clearTimeout(toastTimer);
      toast.show = false;
      if (onMessage()) {
        document.activeElement.blur();
        afterToast?.();
      }
      afterToast = null;
    }
    const FAILURE = /^(failed|error|could not|couldn't|not enough|too many|wrong pin)|refused|expired|offline/i;
    function showToast(msg, undo = null) {
      closeToast();
      toast.undo = undo;
      toast.message = msg;
      toast.error = FAILURE.test(msg);
      toast.show = true;
      toastTimer = setTimeout(closeToast, undo ? 8000 : toast.error ? 5000 : 3000);
      if (undo && isTV) {
        afterToast = JarvisNav.bookmark();
        nextTick(() => document.querySelector('.toast button')?.focus({ preventScroll: true }));
      }
    }

    function formatBytes(bytes) {
      if (!bytes || bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
    }

    // --- Holding a title ---
    // What a Library or Plex card is, as the rest of the page names a title.
    // Without a TMDB match its menu has Details only.
    const held = (item, type, more) => ({ ...item, media_type: type, ...more });
    const heldCopy = (item, kind) => ({ id: item.tmdbId, media_type: kind === 'show' ? 'tv' : 'movie', title: item.title, release_date: item.year ? String(item.year) : '' });
    const heldCard = (card) => {
      const type = card.kind === 'show' ? 'tv' : 'movie';
      const id = Object.entries(owned[type === 'tv' ? 'shows' : 'movies']).find(([, mine]) => mine.key === card.libraryKey)?.[0];
      return { id: Number(id) || null, media_type: type, title: card.title };
    };
    let afterHold = null;
    document.addEventListener('jarvis-hold', (event) => {
      const el = event.target;
      if (holding.value) return;
      el.focus({ preventScroll: true }); // where Back returns to
      holding.value = { el, item: el.jarvisTitle, type: el.jarvisTitle.media_type };
      pushLayer();
    });
    function closeHold() {
      holding.value = null;
      if (afterHold) setTimeout(afterHold); // once the card has the focus again
      afterHold = null;
    }
    function holdThen(run) {
      const what = holding.value;
      if (!what || afterHold) return;
      afterHold = () => run(what);
      goBack();
    }
    const holdList = () => holdThen(({ item, type }) => toggleMyList(item, type));
    const holdUp = () => holdThen(({ item, type }) => rate(item, type, 'up'));
    const holdDetails = () => holdThen(({ el }) => el.click());
    const holdDislike = () => holdThen(async ({ el, item, type }) => {
      if (thumbOf(item, type) === 'down') return rate(item, type, 'down'); // "Recommend again"
      const leaves = el.hasAttribute('data-out');
      const row = leaves ? [...el.parentElement.querySelectorAll(':scope > [data-hold]')] : [];
      const next = row[row.indexOf(el) + 1] || row[row.indexOf(el) - 1];
      if (leaves) {
        el.classList.add('card-leaving');
        await new Promise((resolve) => setTimeout(resolve, LEAVE_MS));
      }
      await rate(item, type, 'down');
      el.classList.remove('card-leaving'); // still there when saving failed
      if (thumbOf(item, type) !== 'down') return;
      await nextTick();
      if (leaves) {
        if (next?.isConnected) next.focus();
        else if (isTV) JarvisNav.focusFirst();
      }
      showToast('Not recommended any more', () => rate(item, type, 'down'));
    });

    // --- Back handling ---
    // Every sheet, dialog and non-home tab is a "layer". Opening one adds a
    // browser history entry, so the phone's Back button, Escape, and the TV
    // remote's Back key all close the top layer instead of leaving the site.
    const FOCUS_AFTER_RENDER_MS = 80;
    let layers = 0;
    let ignorePops = 0;
    const focusStack = [];

    // focusInto: false for the search box, which takes the focus itself.
    function pushLayer(focusInto = true) {
      focusStack.push(JarvisNav.bookmark());
      layers += 1;
      history.pushState({ jarvisLayer: layers }, '');
      if (focusInto) focusLayer();
    }
    function focusLayer() {
      // The layer is rendered after this call returns, so wait a beat before focusing into it.
      // A phone focuses a sheet only, so a tab change neither scrolls nor opens a keyboard.
      setTimeout(() => { if (isTV || document.querySelector('[data-layer]')) JarvisNav.focusFirst(); }, FOCUS_AFTER_RENDER_MS);
    }

    function restoreFocus() {
      const back = focusStack.pop();
      nextTick(() => {
        if (back) back();
        else if (isTV) JarvisNav.focusFirst();
      });
    }

    // Close whatever is on top. Returns false when there was nothing to close.
    function closeTop() {
      if (window.JarvisStorage?.close());
      else if (holding.value) closeHold();
      else if (liveOn.value) liveOn.value = false;
      else if (guide.open) closeGuide();
      else if (about.open) about.open = false;
      else if (connectOpen.value) connectOpen.value = false;
      else if (settingsPanel.open && settingsPanel.page && (can.value.manage || settingsPanel.page === 'holidays')) settingsPanel.page = can.value.manage ? '' : 'theme';
      else if (settingsPanel.open) settingsPanel.open = false;
      else if (storage.open) storage.open = false;
      else if (notif.open) notif.open = false;
      else if (plexNote.show) plexNote.show = false;
      else if (rm.show) closeRemove();
      else if (del.show) cancelDelete();
      else if (holidayView.open) holidayView.open = false;
      else if (trailer.value) trailer.value = null;
      else if (detail.value) closeDetail();
      else if (searchOpen.value) closeSearch();
      else if (tab.value !== 'home') { tab.value = 'home'; window.scrollTo(0, 0); }
      else return false;
      restoreFocus();
      return true;
    }

    // What every close button and the Back key call.
    function goBack() {
      if (onMessage()) { closeToast(); return true; }
      if (layers > 0) { history.back(); return true; }
      return closeTop();
    }

    // Forget n layers that the code has already closed itself.
    function dropLayers(n, moveFocus = true) {
      const count = Math.min(n, layers);
      if (count <= 0) return;
      // Focus goes back to what the first closed layer was opened from, as closeTop does.
      const [opener] = focusStack.splice(-count, count);
      layers -= count;
      ignorePops += 1;
      history.go(-count);
      if (!moveFocus) return;
      nextTick(() => {
        if (opener) opener();
        else if (isTV) JarvisNav.focusFirst();
      });
    }

    window.addEventListener('popstate', () => {
      if (ignorePops) { ignorePops -= 1; return; }
      // A delete that is under way keeps its dialog, so it keeps its history entry too.
      if ((del.show && del.busy) || (rm.show && rm.busy)) { history.pushState({ jarvisLayer: layers }, ''); return; }
      if (layers > 0) layers -= 1;
      closeTop();
    });

    function goHome() {
      setTab('home');
    }

    function setTab(name) {
      const searching = searchOpen.value;
      closeSearch();
      if (name === 'home') {
        tab.value = name;
        window.scrollTo(0, 0);
        dropLayers(layers);
        return;
      }
      // One entry for the tab, whatever was open: from Home, the search box's becomes the tab's.
      if (tab.value !== 'home') { if (searching) dropLayers(1, false); }
      else if (searching) focusLayer();
      else pushLayer();
      if (name === tab.value) { window.scrollTo(0, 0); return; }
      tab.value = name;
      window.scrollTo(0, 0);
      if (name === 'downloads') loadTorrents();
      if (name === 'library') { loadLibrary(); loadDisk(); loadComputers(); loadImports(); }
      if (name === 'mylist') loadMyList();
    }

    // --- Server status, Plex home rows, My List ---

    // TV app update prompt: the PC serves a newer build than the one installed.
    const tvUpdate = ref('');
    const buildNumber = (v) => Number(String(v || '').split('.')[1]) || 0;
    async function checkTvApp() {
      if (!window.JarvisTVBridge?.version) return;
      try {
        const info = await (await fetch('/api/tv')).json();
        const installed = window.JarvisTVBridge.version();
        tvUpdate.value = info.available && buildNumber(info.version) > buildNumber(installed) ? info.version : '';
      } catch { /* no prompt */ }
    }

    // --- Offline: a slim banner while the server cannot be reached ---
    // It goes up when a request gets no answer at all, or the browser reports no
    // network. It comes down once /api/health answers; until then it retries.
    const OFFLINE_RETRY_MS = 5000;
    const offline = ref(false);
    let offlineTimer = 0;
    function setOffline(on) {
      offline.value = on;
      clearInterval(offlineTimer);
      offlineTimer = on ? setInterval(checkServer, OFFLINE_RETRY_MS) : 0;
    }
    markOffline = () => {
      if (offline.value) return;
      setOffline(true);
      window.JarvisTVBridge?.serverLost?.(); // the TV app finds out why
    };
    // The TV app has its own screen for this.
    const tailscaleLink = !window.JarvisTVBridge && /Android/.test(navigator.userAgent)
      ? 'intent://navigate#Intent;scheme=tailscale;package=com.tailscale.ipn;end' : '';

    // Artwork behind the pages. Small copies, which look soft when stretched.
    const softOf = (src) => (src || '')
      .replace('/api/img/poster/', '/api/img/softposter/')
      .replace('/api/img/backdrop/', '/api/img/soft/')
      .replace(/thumb\?w=\d+/, 'thumb?w=60');
    const picked = ref('');
    let pickTimer = 0;
    // The selected title's, once the selection rests on it.
    function pickArt(event) {
      const src = event.target.closest?.('.card, .dl-card, .lib-card')?.querySelector('img')?.getAttribute('src');
      if (!src) return;
      clearTimeout(pickTimer);
      pickTimer = setTimeout(() => { picked.value = softOf(src); }, 500);
    }
    watch([tab, searchQuery], () => { clearTimeout(pickTimer); picked.value = ''; });
    const pageArt = computed(() => {
      if (picked.value) return picked.value;
      let first = backdrop(hero.value?.backdrop_path);
      if (searchQuery.value) first = poster(searchResults.value[0]?.poster_path);
      else if (tab.value === 'library' && library.movies[0]?.thumb) first = libThumb(library.movies[0]);
      else if (tab.value === 'mylist') first = poster(myList.value[0]?.poster_path) || first;
      return softOf(first);
    });
    // A title page: its backdrop, else its poster, stretched.
    const titleArt = computed(() => {
      const t = detail.value;
      if (!t) return '';
      return backdrop(t.backdrop_path) || softOf(poster(t.poster_path) || (libItem.value ? libThumb(libItem.value) : ''));
    });

    // Something else is down (status.js). Closed stays closed until it changes.
    const CLOSED_KEY = 'jarvis-down-closed';
    const closedDown = ref((() => {
      try { return JSON.parse(localStorage.getItem(CLOSED_KEY)) || []; } catch { return []; }
    })());
    const down = computed(() => JarvisStatus.statusLine({ services: health.value?.services, tunnel: vpn.state, computers: computers.value }, closedDown.value));
    function keepClosed(ids) {
      closedDown.value = ids;
      try { localStorage.setItem(CLOSED_KEY, JSON.stringify(ids)); } catch { /* closed until the next reload */ }
    }
    const closeDown = () => keepClosed(down.value.ids);
    watch(() => down.value.closed.join(), () => keepClosed(down.value.closed));
    watch(() => down.value.here && can.value.manage, (here) => { if (here) loadRestart(); });
    async function checkServer() {
      try {
        await nativeFetch('/api/health');
      } catch {
        return; // still unreachable: the banner stays and the next try is in five seconds
      }
      setOffline(false);
      // What failed while the server was away is loaded again now.
      loadHealth();
      refreshHome();
      if (library.error) loadLibrary();
      loadTorrents();
      loadNotifications({ announce: true });
      loadRequests();
    }

    async function loadHealth() {
      try {
        const res = await fetch('/api/health');
        if (res.ok) health.value = await res.json();
      } catch {
        health.value = null;
      }
      // Who this is was never answered: until then the page offers what the owner may do.
      if (meFailed && health.value) loadMe();
      reloadIfUpdated();
    }

    // After an update the server reports a new page build. Reload to pick it
    // up, but only while nothing is open, so nobody loses what they were doing.
    let loadedBuild = '';
    function reloadIfUpdated() {
      const build = health.value?.build;
      if (!build) return;
      if (!loadedBuild) { loadedBuild = build; return; }
      if (build === loadedBuild) return;
      if (!inUse()) location.reload();
    }
    const inUse = () => sheetOpen.value || searchOpen.value || sources.loading || busy.size || (tab.value === 'library' && imports.picking);

    let meFailed = false;
    async function loadMe() {
      meFailed = false;
      try {
        const res = await fetch('/api/me');
        const data = await res.json().catch(() => ({}));
        if (res.ok) { me.value = data; accessError.value = ''; maybeShowGuide(); }
        else if (res.status === 401 || res.status === 403) accessError.value = data.error || 'This account cannot open Jarvis Media.';
        else meFailed = true;
      } catch {
        meFailed = true;
        // Offline: keep what we had; loadHealth reports the outage, and asks again.
      }
    }

    // --- Notifications (the bell) ---

    let lastSeenNotification = 0;
    async function loadNotifications({ announce = false } = {}) {
      try {
        const data = await getJson('/api/notifications?limit=50');
        failed.notices = false;
        const newest = data.items[0];
        // A new unread message while the panel is closed also shows as a toast.
        if (announce && newest && !newest.read && newest.id > lastSeenNotification && lastSeenNotification) {
          showToast(newest.summary || newest.message);
        }
        if (newest) lastSeenNotification = Math.max(lastSeenNotification, newest.id);
        notif.items = data.items;
        notif.unread = data.unread;
        // Anything arriving while the panel is open has been seen.
        if (notif.open && notif.unread) markNotificationsRead();
      } catch {
        failed.notices = true; // the bell keeps its last state
      }
    }

    async function openNotifications() {
      notif.open = true;
      notif.view = 'notifications';
      pushLayer();
      await loadNotifications();
    }
    // The owner's activity feed: who added, deleted, asked for or changed what.
    const activity = ref([]);
    async function showActivity() {
      notif.view = 'activity';
      try {
        activity.value = (await getJson('/api/activity?limit=50')).items || [];
        failed.activity = false;
      } catch { failed.activity = true; }
    }

    function markNotificationsRead() {
      notif.unread = 0;
      fetch('/api/notifications/read', { method: 'POST' }).catch(() => undefined);
    }

    async function sendTestNotification() {
      busy.add('notif-test');
      try {
        const res = await fetch('/api/notifications/test', { method: 'POST' });
        if (!res.ok) showToast((await res.json().catch(() => ({}))).error || 'Could not send a test');
        await loadNotifications();
      } finally {
        busy.delete('notif-test');
      }
    }

    function timeAgo(ms) {
      const minutes = Math.round((Date.now() - ms) / 60000);
      if (minutes < 1) return 'just now';
      if (minutes < 60) return `${minutes} min ago`;
      const hours = Math.round(minutes / 60);
      if (hours < 24) return `${hours} h ago`;
      return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    }

    const notice = computed(() => {
      if (accessError.value) return accessError.value;
      if (catalogError.value && trendingMovies.value.length) return 'Some of the home screen could not be refreshed.';
      const services = health.value?.services;
      if (services?.plex === 'down') return 'Plex is not answering, so your library is hidden for now.';
      if (disk.value?.low) return `Low disk space: ${disk.value.freeGB} GB free.`;
      if (tvUpdate.value) return `A newer TV app (${tvUpdate.value}) is ready: open Downloader on the TV and enter ${location.origin}/tv.apk to install it.`;
      return '';
    });

    // A page left open for days shows today's rows: refreshed when it is looked at again, and now and then while idle.
    const HOME_STALE_MS = 15 * 60 * 1000;
    let homeLoadedAt = 0;
    function refreshHome() {
      homeLoadedAt = Date.now();
      loadOwned();
      loadPlexHome();
      loadUpcoming();
      loadRecommended();
      loadMyList();
      loadRatings();
      loadDisk();
      return loadHome();
    }
    const refreshOldHome = () => { if (Date.now() - homeLoadedAt >= HOME_STALE_MS) refreshHome(); };

    async function loadPlexHome() {
      try {
        const res = await fetch('/api/plex/home');
        if (!res.ok) return;
        const data = await res.json();
        plexHome.continueWatching = data.continueWatching || [];
        plexHome.recentlyAdded = data.recentlyAdded || [];
        plexHome.machineId = data.machineId || '';
      } catch (err) {
        console.error('Plex home error:', err);
      }
    }

    // For lists: a failure is an error, never an empty list.
    async function getJson(url) {
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'The server could not answer. Try again in a minute.');
      return data;
    }
    /** Lists whose last load failed, so an empty one can say so. */
    const failed = reactive({ myList: false, hotPicks: false, notices: false, activity: false, status: [] });

    async function loadMyList() {
      try {
        myList.value = (await getJson('/api/watchlist')).items || [];
        failed.myList = false;
      } catch (err) {
        failed.myList = true;
        console.error('My List error:', err);
      }
    }

    const inMyList = (item, type) => !!item && myList.value.some(w => w.id === item.id && w.media_type === type);

    // --- Recommended for you: from what was watched in Plex ---

    const recommended = ref([]);
    async function loadRecommended() {
      try {
        const res = await fetch('/api/plex/recommendations');
        if (res.ok) recommended.value = (await res.json()).items || [];
      } catch (err) {
        console.error('Recommendations error:', err);
      }
    }

    // --- A film's series (TMDB collection), on its page ---

    const collection = ref(null);
    async function loadCollection(id, request) {
      collection.value = null;
      if (!id) return;
      try {
        const res = await fetch(`/api/collection/${id}`);
        const data = await res.json();
        // Only if the same title is still open.
        if (res.ok && request === detailRequest && (data.parts || []).length > 1) collection.value = data;
      } catch { /* no series row */ }
    }

    // --- Now playing (owner): what Plex is streaming right now ---

    const nowPlaying = ref([]);
    const NOW_PLAYING_MS = 20000;
    async function loadNowPlaying() {
      if (!can.value.manage || document.hidden || tab.value !== 'home') return;
      try {
        const res = await fetch('/api/plex/playing');
        if (res.ok) nowPlaying.value = (await res.json()).items || [];
      } catch { /* keep the last answer */ }
    }
    const playingNote = (p) => [p.user, p.player, p.state === 'playing' ? '' : p.state,
      p.transcode === 'video' ? 'converting video' : p.transcode === 'audio' ? 'converting audio' : ''].filter(Boolean).join(' \u00b7 ');

    // --- Coming up: new episodes of shows in Plex in the next three weeks ---

    const upcoming = ref([]);
    async function loadUpcoming() {
      try {
        const res = await fetch('/api/plex/upcoming');
        if (res.ok) upcoming.value = (await res.json()).items || [];
      } catch (err) {
        console.error('Coming up error:', err);
      }
    }
    const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
    const MONTH_DAY = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
    const DAYS_SHOWN_AS_WEEKDAY = 6;
    // "Today", "Tomorrow", a weekday this week, else the date; with the episode.
    function airLabel(u) {
      const [y, m, d] = u.airDate.split('-').map(Number);
      const day = new Date(y, m - 1, d);
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const inDays = Math.round((day - today) / 86400000);
      const when = inDays === 0 ? 'Today' : inDays === 1 ? 'Tomorrow' : inDays > 0 && inDays <= DAYS_SHOWN_AS_WEEKDAY ? WEEKDAY.format(day) : MONTH_DAY.format(day);
      return `${when} \u00b7 S${u.season} E${u.episode}`;
    }

    // --- Holiday episodes (holidays.js) ---

    const holidayStatus = ref(null);
    const holidayView = reactive({ open: false, mode: 'page', holiday: '', show: 0, auto: false, question: null });
    const showHolidays = ref([]); // the open show's
    const holidayMenu = ref(false);
    let holidayTimer = 0;
    let dueQuestion = null; // claimed, and waiting for a clear screen
    let claiming = false;

    async function loadHolidays() {
      clearTimeout(holidayTimer);
      try {
        const res = await fetch('/api/holidays');
        if (!res.ok) return;
        holidayStatus.value = await res.json();
        if (holidayStatus.value.scanning) holidayTimer = setTimeout(loadHolidays, 5000);
        tryAsk();
      } catch { /* no icon until the server answers */ }
    }

    // Never over something playing, another dialog or what somebody is doing.
    const mayAsk = () => !document.hidden && tab.value === 'home' && !sheetOpen.value && !searchOpen.value && !busy.size && !document.querySelector('[data-layer]');

    async function tryAsk() {
      const question = dueQuestion || holidayStatus.value?.question;
      if (!question || claiming || !mayAsk()) return;
      claiming = true;
      try {
        if (!dueQuestion) {
          const res = await fetch('/api/holidays/asked', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: question.id }) });
          // Another device asked it first.
          if (!res.ok || !(await res.json()).ask) { if (holidayStatus.value) holidayStatus.value.question = null; return; }
          dueQuestion = question;
        }
        if (!mayAsk()) return;
        dueQuestion = null;
        holidayView.question = question; // as it was asked: the next look at the server has none
        openHoliday('ask', question.holiday);
      } catch { /* asked again at the next look */ } finally {
        claiming = false;
      }
    }

    function openHoliday(mode, holiday = holidayStatus.value?.current?.id, show = 0, auto = false) {
      const wasOpen = holidayView.open;
      Object.assign(holidayView, { open: true, mode, holiday, show, auto });
      if (!wasOpen) pushLayer();
    }
    // From the question, or from one holiday to another: the same layer.
    const holidayGo = ({ holiday, auto }) => openHoliday('page', holiday || holidayView.holiday, holidayView.show, Boolean(auto));

    async function loadShowHolidays(id) {
      const res = await fetch(`/api/holidays/shows/${id}`).catch(() => null);
      const found = res?.ok ? (await res.json()).holidays : [];
      if (detail.value?.id === id && detail.value.media_type === 'tv') showHolidays.value = found;
    }
    // In season first and on the page; the others, and any without episodes, behind a menu.
    const seasonHolidays = computed(() => showHolidays.value.filter(h => h.inSeason && h.count));
    const otherHolidays = computed(() => showHolidays.value.filter(h => !h.inSeason || !h.count));
    function holidaysChanged() {
      loadHolidays();
      if (detail.value?.media_type === 'tv') loadShowHolidays(detail.value.id);
    }

    // --- Requests: members ask for a title, the owner approves or declines ---

    const requests = ref([]);
    async function loadRequests() {
      if (!can.value.request && !can.value.manage) return;
      try {
        const res = await fetch('/api/requests');
        if (res.ok) requests.value = (await res.json()).items || [];
      } catch (err) {
        console.error('Requests error:', err);
      }
    }
    const requestFor = (item, type) => (item ? requests.value.find(r => r.id === item.id && r.media_type === type) : undefined);
    const titleRequest = computed(() => (detail.value ? requestFor(detail.value, detail.value.media_type) : undefined));
    // The owner's row is what still needs an answer; a member's row is everything they asked for.
    const requestRow = computed(() => (can.value.manage ? requests.value.filter(r => r.status === 'pending') : requests.value));
    const REQUEST_LABELS = { pending: 'Asked', approved: 'Approved', declined: 'Not this time' };
    const requestLabel = (r) => REQUEST_LABELS[r.status] || '';
    const requestButton = computed(() => {
      const r = titleRequest.value;
      if (!r) return 'Request';
      return r.status === 'pending' ? '\u2713 Requested' : r.status === 'approved' ? '\u2713 Approved' : 'Not this time';
    });
    const askers = (r) => r.askers.map(a => a.name).join(', ');
    // The holidays whose episodes were asked for and not yet answered.
    function holidayAsk(r) {
      const names = (holidayStatus.value?.settings.holidays || []).filter(h => r.askers.some(a => a.holidays?.[h.id] > (r.decidedAt || 0))).map(h => h.name);
      return names.length ? `incl. ${names.join(', ')} episodes` : '';
    }

    async function sendRequest(url, options, done) {
      try {
        const res = await fetch(url, options);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'That did not work');
        showToast(done);
        await loadRequests();
      } catch (err) {
        showToast(err.message);
      }
    }
    // A member taps once to ask and again to take the ask back.
    const toggleRequest = (item, type) => once(`request:${type}:${item.id}`, () => (requestFor(item, type)
      ? sendRequest(`/api/requests/${type}/${item.id}`, { method: 'DELETE' }, 'Request taken back')
      : sendRequest(`/api/requests/${type}/${item.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: item.title || item.name,
          poster_path: item.poster_path,
          year: (item.release_date || item.first_air_date || '').slice(0, 4),
        }),
      }, 'Asked. You will get a notice when it is decided.')));
    const decideRequest = (r, approve) => once(`decide:${r.media_type}:${r.id}`, () => sendRequest(
      `/api/requests/${r.media_type}/${r.id}/decision`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approve }) },
      approve ? 'Approved. Whoever asked has been told.' : 'Declined. Whoever asked has been told.'));
    const clearRequest = (r) => once(`clear:${r.media_type}:${r.id}`, () => sendRequest(
      `/api/requests/${r.media_type}/${r.id}`, { method: 'DELETE' }, 'Request cleared'));

    const toggleMyList = (item, type) => once(`list:${type}:${item.id}`, () => saveMyList(item, type));
    async function saveMyList(item, type) {
      if (!item) return;
      const saved = inMyList(item, type);
      try {
        const what = saved ? item : await withArtwork(item, type);
        const res = await fetch(`/api/watchlist/${type}/${item.id}`, saved ? { method: 'DELETE' } : {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: what.title || what.name,
            poster_path: what.poster_path,
            backdrop_path: what.backdrop_path,
            year: (what.release_date || what.first_air_date || '').slice(0, 4),
            vote_average: what.vote_average,
            release_date: what.release_date,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not update My List');
        showToast(saved ? 'Removed from My List' : 'Added to My List');
        await loadMyList();
      } catch (err) {
        showToast(err.message);
      }
    }

    /** What Plex says about a title when "Play in Plex" is pressed; null when Jarvis did not answer. */
    async function plexLink(key) {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), PLEX_LINK_MS);
      let res;
      try {
        res = await fetch(`/api/plex/playable/${encodeURIComponent(key)}`, { signal: abort.signal });
      } catch {
        return null;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || 'Could not open that title in Plex');
      return data;
    }

    /** Runs when this page is on the screen, which it is not while Plex is. */
    let whenSeen = null;
    function onceVisible(run) {
      if (whenSeen) document.removeEventListener('visibilitychange', whenSeen);
      whenSeen = null;
      if (!document.hidden) return run();
      whenSeen = () => { if (!document.hidden) onceVisible(run); };
      document.addEventListener('visibilitychange', whenSeen);
    }

    /** Ask the server to bring Plex on this TV to the title, and pass on why it could not. */
    async function showOnTv(key) {
      let message = '';
      try {
        const res = await fetch('/api/plex/show', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // The TV app sets its network addresses on the page: Plex lists its players by address.
          body: JSON.stringify({ key: String(key), addresses: window.JarvisTVAddresses || [] }),
        });
        const data = await res.json();
        message = res.ok ? data.message || '' : data.error || 'Could not open that title in Plex';
      } catch {
        message = 'Could not check that Plex opened the title';
      }
      if (message) onceVisible(() => showToast(message));
    }

    // Phones open the Plex app at the title; computers (and phones without the
    // app) get Plex's web app. The TV app hands off through its own bridge.
    async function openInPlex(key) {
      const ua = navigator.userAgent;
      const android = /Android/i.test(ua);
      const ios = /iPhone|iPad|iPod/i.test(ua);
      const known = plexHome.machineId || health.value?.plexMachineId;
      const webPage = (id) => `https://app.plex.tv/desktop/#!/server/${id}/details?key=${encodeURIComponent(`/library/metadata/${key}`)}`;
      // Asked only where the answer is used: a computer's new tab must open at once.
      let link = null;
      if (window.JarvisTVBridge || android || ios) {
        try {
          link = await plexLink(key);
        } catch (err) {
          return showToast(err.message);
        }
      }
      // The TV needs the key to play and the phone app the title's page: both come from Jarvis.
      if (!link && (window.JarvisTVBridge || android)) return showToast('Jarvis did not answer, so Plex was not opened. Try again.');
      const machineId = link?.machineId || known;
      if (!machineId) return showToast('Plex is not connected');
      if (window.JarvisTVBridge) {
        // The TV's Plex app plays what it's given, and a show or season isn't
        // playable ("This format isn't supported"): hand it the next episode.
        // It ignores the link when it is already running, so the server follows up.
        showOnTv(key);
        return window.JarvisTVBridge.openPlex(machineId, String(link.key));
      }
      const web = webPage(machineId);
      if (android) {
        // The Plex phone app ignores the item in plex:// links (they only work
        // on Android TV) but opens watch.plex.tv links at that title, with Play
        // for your own copy. Chrome falls back to the website when the app is
        // not installed.
        if (!link.watch) {
          plexNote.web = web;
          plexNote.show = true;
          pushLayer();
          return;
        }
        const path = link.watch.split('/').map(encodeURIComponent).join('/');
        location.href = `intent://watch.plex.tv/${path}#Intent;scheme=https;package=com.plexapp.android;S.browser_fallback_url=${encodeURIComponent(web)};end`;
        return;
      }
      if (ios) {
        // iOS has no fallback in the link itself: try the app, and open the
        // website only if the page is still showing a moment later.
        const fallback = setTimeout(() => { if (!document.hidden) location.href = web; }, 1500);
        document.addEventListener('visibilitychange', () => clearTimeout(fallback), { once: true });
        location.href = `plex://preplay/?metadataKey=${encodeURIComponent(`/library/metadata/${key}`)}&metadataType=1&server=${machineId}`;
        return;
      }
      window.open(web, '_blank', 'noopener');
    }

    // A "Continue watching" or "Recently added" card: open its library sheet.
    // The home rows are Plex's, so the title is looked up in Plex even when the
    // Library tab shows Jellyfin.
    function openHomeCard(card) {
      openPlexItem(card.libraryKey, card.kind, 'That title is no longer in the library');
    }
    async function findPlexItem(key, kind) {
      let data = library;
      if (librarySource.value !== 'plex') data = tagLibrary('plex', await getJson('/api/plex/library'));
      else if (!library.loaded) {
        await loadLibrary();
        if (!library.loaded) throw new Error(library.error || 'Could not reach Plex');
      }
      const find = () => (kind === 'movie' ? data.movies : data.shows).find(x => x.key === key);
      let item = find();
      if (!item && data === library) { // the home rows are newer than a Library opened a while ago
        await loadLibrary();
        if (library.error) throw new Error(library.error);
        item = find();
      }
      return item;
    }
    const openPlexItem = (key, kind, goneText) => once(`open:${key}`, async () => {
      try {
        const item = await findPlexItem(key, kind);
        if (item) openLibItem(item, kind);
        else showToast(goneText);
      } catch (err) {
        showToast(err.message);
      }
    });

    // A poster in the Library: Plex's through Plex, Jellyfin's through Jellyfin's route.
    const libThumb = (item) => (item.source === 'jellyfin' ? (item.thumb ? `/api/jellyfin/thumb?w=240&id=${encodeURIComponent(item.thumb)}` : '') : plexThumb(item.thumb));

    const trailerKey = computed(() => {
      const videos = detail.value?.videos?.results || [];
      const pick = videos.find(v => v.site === 'YouTube' && v.type === 'Trailer' && v.official)
        || videos.find(v => v.site === 'YouTube' && v.type === 'Trailer')
        || videos.find(v => v.site === 'YouTube');
      return pick && /^[\w-]{6,20}$/.test(pick.key) ? pick.key : '';
    });

    function openTrailer() {
      if (!trailerKey.value) return;
      trailer.value = trailerKey.value;
      pushLayer();
    }

    // Where the title can be streamed in the US (TMDB data from JustWatch).
    const providers = computed(() => {
      const us = detail.value?.['watch/providers']?.results?.US;
      return (us?.flatrate || []).slice(0, 6).map(p => p.provider_name);
    });
    // Where it can be watched for nothing (free, or free with ads): worth
    // knowing before downloading it.
    const freeProviders = computed(() => {
      const us = detail.value?.['watch/providers']?.results?.US;
      const seen = new Set();
      return [...(us?.free || []).map(p => p.provider_name), ...(us?.ads || []).map(p => `${p.provider_name} (with ads)`)]
        .filter(name => !seen.has(name) && seen.add(name)).slice(0, 4);
    });

    async function loadOwned() {
      try {
        const res = await fetch('/api/plex/owned');
        if (!res.ok) return;
        const data = await res.json();
        owned.movies = data.movies || {};
        owned.shows = data.shows || {};
      } catch (err) {
        console.error('Owned load error:', err);
      }
    }

    // Every title carries where it came from and whether the page may delete it:
    // deleting is Plex's only.
    function tagLibrary(source, data) {
      const canDelete = source === 'plex' && !!data.canDelete;
      const tag = (list) => (list || []).map(x => ({ ...x, source, canDelete }));
      return { movies: tag(data.movies), shows: tag(data.shows), canDelete };
    }

    // Keep an open sheet pointing at fresh data (or close it if the item is gone).
    function renewLibItem(source, data) {
      if (libItem.value?.source !== source) return;
      const fresh = (libItem.value.kind === 'movie' ? data.movies : data.shows).find(x => x.key === libItem.value.key);
      if (fresh) libItem.value = { ...fresh, kind: libItem.value.kind, jellyfinUrl: libItem.value.jellyfinUrl };
      else if (!del.show) {
        libItem.value = null;
        if (!detail.value?.id) { closeDetail(); dropLayers(1); } // nothing else to show about it
      }
    }

    let librarySeq = 0;
    let libraryShown = 0; // the newest request whose answer is on the page
    async function loadLibrary({ fresh: skipCache = false } = {}) {
      const source = librarySource.value;
      const seq = ++librarySeq;
      const base = source === 'jellyfin' ? '/api/jellyfin/library' : '/api/plex/library';
      library.loading = true;
      library.error = '';
      try {
        const res = await fetch(skipCache ? `${base}?fresh=1` : base);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Could not reach ${LIBRARY_SOURCE_LABEL[source]}`);
        // The person may have switched while this was loading: drop the old answer.
        // So is one that was asked for before the answer already shown.
        if (source !== librarySource.value || seq < libraryShown) return;
        libraryShown = seq;
        const next = tagLibrary(source, data);
        library.movies = next.movies;
        library.shows = next.shows;
        library.canDelete = next.canDelete;
        library.loaded = true;
        renewLibItem(source, library);
        loadPlaces(skipCache);
      } catch (err) {
        if (source === librarySource.value && seq > libraryShown) library.error = err.message;
      } finally {
        if (source === librarySource.value) library.loading = false;
      }
    }

    // The Library's Plex / Jellyfin choice, saved for this person.
    async function chooseLibrary(value) {
      if (value === librarySource.value) return;
      try {
        const res = await fetch('/api/me/library', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ library: value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not change the library');
        me.value = { ...me.value, library: data.library };
        library.movies = [];
        library.shows = [];
        library.loaded = false;
        library.error = '';
        places.choices = [];
        library.place = '';
        showToast(`Library now comes from ${LIBRARY_SOURCE_LABEL[value]}`);
        loadLibrary();
      } catch (err) {
        showToast(err.message);
      }
    }

    async function loadDisk() {
      try {
        const res = await fetch('/api/disk');
        if (res.ok) disk.value = await res.json();
      } catch (err) {
        console.error('Disk load error:', err);
      }
    }

    // A title from the Library or the Plex rows: the same page as anywhere else.
    // Without a TMDB match it says what Plex or Jellyfin says about it.
    function openLibItem(item, kind) {
      openDetail({
        id: item.tmdbId || null, media_type: kind === 'show' ? 'tv' : 'movie',
        title: item.title, name: item.title, release_date: item.year ? String(item.year) : '',
      }, { ...item, kind });
    }

    // What the title's page says about the copy on disk.
    const copy = reactive({ place: '', info: null });
    function showCopy(item, request) {
      libItem.value = item;
      if (item.source === 'jellyfin') findLibraryInJellyfin(item.key);
      else loadStorage(item.key);
      const api = item.source === 'jellyfin' ? '/api/jellyfin' : '/api/plex';
      getJson(`${api}/info/${encodeURIComponent(item.key)}`).then((info) => { if (request === detailRequest) copy.info = info; }).catch(() => {});
      getJson(`/api/places?source=${item.source}`).then(({ choices, titles }) => {
        if (request !== detailRequest) return;
        const counts = titles[item.key] || {};
        const on = choices.filter(c => counts[c.value] && !c.value.includes('+'));
        copy.place = on.map(c => (item.kind === 'show' && on.length > 1 ? `${c.label} (${counts[c.value]} episodes)` : c.label)).join(', ');
      }).catch(() => {});
    }
    async function findCopy(type, id, request) {
      const mine = owned[type === 'tv' ? 'shows' : 'movies'][id];
      if (!mine) return;
      const kind = type === 'tv' ? 'show' : 'movie';
      const item = await findPlexItem(mine.key, kind).catch(() => null);
      if (item && request === detailRequest && detail.value) showCopy({ ...item, kind }, request);
    }
    const plexKey = computed(() => (libItem.value?.source === 'plex' ? libItem.value.key : detailOwned.value?.key));
    // Opened from the Jellyfin library, so Play in Jellyfin leads. The TV app has no such button.
    const fromJellyfin = computed(() => !isTvApp && libItem.value?.source === 'jellyfin');
    // Its address arrives after the page has opened: the focus moves to it then.
    watch(() => fromJellyfin.value && !!(libItem.value.jellyfinUrl || detailJellyfin.value), (ready) => {
      if (ready) nextTick(() => JarvisNav.focusFirst());
    });

    const storage = reactive({ open: false });
    async function loadStorage(key) {
      storage.where = '';
      if (!can.value.manage) return;
      const data = await fetch(`/api/storage/${key}`).then(res => res.json()).catch(() => ({}));
      if (libItem.value?.key === key) storage.where = data.where;
    }
    async function storagePart(show, key) {
      await nextTick();
      await (window.JarvisStorage || await loadPart('storage', 'JarvisStorage'))[show](storage.box, { push: pushLayer, back: goBack }, key);
    }
    function openStorage() {
      storage.open = true;
      pushLayer();
      storagePart('load', libItem.value.key).catch(() => showToast('Could not load.'));
    }

    // "Play in Jellyfin" for a title from the Library tab: the item's page in Jellyfin.
    async function findLibraryInJellyfin(key) {
      if (isTvApp || health.value?.services?.jellyfin !== 'ok') return;
      try {
        const res = await fetch(`/api/jellyfin/item/${encodeURIComponent(key)}`);
        if (!res.ok) return;
        const data = await res.json();
        const stillOpen = libItem.value && libItem.value.key === key;
        if (stillOpen && /^https?:\/\//.test(data.url || '')) libItem.value = { ...libItem.value, jellyfinUrl: data.url };
      } catch { /* no button */ }
    }

    // "Get missing" on one season of the open show.
    function getMissing(s) {
      findSources({ season: s.number, want: s.missingList });
    }

    // The season picker under Find Downloads: search one season of any show.
    // Episodes already in Plex are skipped unless the whole season is.
    function findSeason(number) {
      const missing = detailSeasons.value.find(s => s.number === number)?.missingList || [];
      const total = airedSeasons.value.find(s => s.number === number)?.total || 0;
      findSources({ season: number, want: missing.length && missing.length < total ? missing : [] });
    }

    // "Catch up": the server finds and adds the best download for every season with missing episodes.
    // Every aired season, each with all its episodes (or only the missing ones
    // when the show is partly in Plex): the "All seasons" bundle.
    const allSeasonsWanted = computed(() => {
      if (detailOwned.value?.type === 'tv') return detailMissing.value.map(s => ({ season: s.number, missing: s.missingList }));
      return airedSeasons.value.map(s => ({ season: s.number, missing: Array.from({ length: s.total }, (_, i) => i + 1) }));
    });
    // Offer the bundle on every whole-show search of a show with several seasons:
    // at the top when no single download has every season, else below the list.
    const showBundle = computed(() => detail.value?.media_type === 'tv' && sources.season === null && sources.results.length > 0
      && airedSeasons.value.length > 1 && allSeasonsWanted.value.length > 0);
    const hasComplete = computed(() => sources.results.some(r => r.scope?.kind === 'complete'));

    // What the server's catch-up / Add whole show is doing for the open show.
    const catchUpState = reactive({ id: 0, active: false, message: '' });
    let catchUpTimer = 0;
    async function pollCatchUp(id) {
      if (!id || !can.value.download || detail.value?.id !== id) return; // another show is open: its timer goes on
      clearTimeout(catchUpTimer);
      try {
        const res = await fetch(`/api/library/catchup/${id}`);
        const data = await res.json().catch(() => ({}));
        if (detail.value?.id !== id) return;
        const wasActive = catchUpState.active && catchUpState.id === id;
        Object.assign(catchUpState, { id, active: Boolean(data.active), message: data.message || '' });
        if (data.active) catchUpTimer = setTimeout(() => pollCatchUp(id), CATCHUP_POLL_MS);
        else if (wasActive) loadTorrents(); // just finished: show the new download's progress
      } catch {
        catchUpTimer = setTimeout(() => pollCatchUp(id), CATCHUP_POLL_MS * 2);
      }
    }

    // The shows being added right now, listed on the Downloads page.
    const addingShows = ref([]);
    let addingInFlight = false;
    async function loadAdding() {
      if (addingInFlight || !can.value.download) return;
      addingInFlight = true;
      try {
        const list = await getJson('/api/library/catchup');
        if (Array.isArray(list)) addingShows.value = list;
      } catch {
        // Kept as it was; the next poll asks again.
      } finally {
        addingInFlight = false;
      }
    }

    const cancelAdding = (tmdbId) => once('cancel-adding', async () => {
      try {
        const res = await fetch(`/api/library/catchup/${tmdbId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Couldn't cancel (${res.status})`);
        addingShows.value = addingShows.value.filter(j => j.tmdbId !== tmdbId);
        showToast(data.message);
        pollCatchUp(tmdbId);
        loadTorrents();
      } catch (err) {
        showToast(err.message);
      }
    });

    const catchUp = (opts) => once('catchup', async () => {
      const d = detail.value;
      const seasons = opts?.all ? allSeasonsWanted.value : detailMissing.value.map(s => ({ season: s.number, missing: s.missingList }));
      if (!d || !seasons.length) return;
      try {
        const res = await fetch('/api/library/catchup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tmdbId: d.id,
            title: d.name || d.title,
            country: d.origin_country?.[0],
            year: Number(String(d.first_air_date || '').slice(0, 4)) || undefined,
            seasons,
            computer: downloadTo.value,
            // Not in Plex at all: one complete package of the show is preferred to a download per season.
            whole: Boolean(opts?.all && !detailOwned.value),
          }),
        });
        const data = await res.json().catch(() => ({}));
        // Already running (a second tap): just show what it's doing.
        if (res.status === 409) { pollCatchUp(d.id); return; }
        if (!res.ok) throw new Error(data.error || `Catch up failed (${res.status})`);
        if (detail.value?.id === d.id) Object.assign(catchUpState, { id: d.id, active: true, message: 'Starting…' });
        pollCatchUp(d.id);
        for (const ms of [20000, 45000, 90000, 150000]) setTimeout(loadTorrents, ms);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Delete targets. The title strings mirror the names server.js builds for each key.
    const pad2 = (n) => String(n).padStart(2, '0');
    const delMovie = (m) => askDelete({ key: m.key, title: m.title, size: m.size, what: 'movie' });
    const delShow = (s) => askDelete({ key: s.key, title: s.title, size: s.size, what: `whole show, ${s.episodeCount} episodes` });
    const delSeason = (s, sn) => askDelete({
      key: sn.key, title: `${s.title} – ${sn.title}`, size: sn.size, what: `season, ${sn.episodes.length} episodes`,
    });
    const delEpisode = (s, sn, e) => askDelete({
      key: e.key, title: `${s.title} – S${pad2(sn.index)}E${pad2(e.index)}`, size: e.size,
      what: e.sameFile ? `one file, which also holds episode ${e.sameFile.join(' and ')}` : 'episode', sameFile: !!e.sameFile,
    });

    // target: { key, title, size, what } where title must match the server's name for that key.
    function askDelete(target) {
      del.target = target;
      del.pin = '';
      del.error = '';
      del.busy = false;
      const wasOpen = del.show;
      del.show = true;
      if (!wasOpen) pushLayer();
      nextTick(() => pinInput.value?.focus());
    }

    function cancelDelete() {
      if (del.busy) return;
      del.show = false;
      del.target = null;
      del.pin = '';
    }

    // A download (and its file), from the Downloads tab or a title's progress card.
    const openTorrent = ref('');
    function askDeleteTorrent(t) {
      askDelete({ kind: 'torrent', hash: t.hash, computer: t.computer, title: t.name, size: t.size, what: torrentDone(t) ? 'Downloaded file' : 'Unfinished download' });
    }

    async function confirmDeleteTorrent() {
      const res = await fetch(torrentApi(del.target, 'delete'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: del.target.hash, pin: del.pin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        del.error = data.error || 'Delete failed';
        del.pin = '';
        return;
      }
      del.show = false;
      del.target = null;
      del.pin = '';
      openTorrent.value = '';
      dropLayers(1);
      showToast(`Deleted "${data.name}" · freed ${formatBytes(data.freedBytes)}`);
      loadTorrents(); // not waited for: the next delete may start before it is in
      loadDisk();
      // Plex rescans that folder once the file is gone; the server caches the
      // library for a minute, so look again after that too.
      const refreshOwned = () => { loadOwned(); loadPlexHome(); if (library.loaded) loadLibrary(); };
      setTimeout(refreshOwned, 5000);
      setTimeout(refreshOwned, 65000);
    }

    const torrentPaused = (t) => /^(paused|stopped)(DL|UP)$/.test(t.state || '');
    const togglePause = (t) => once(`pause:${t.key}`, () => pauseOrResume(t));
    async function pauseOrResume(t) {
      const pause = !torrentPaused(t);
      try {
        const res = await fetch(torrentApi(t, 'pause'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash: t.hash, paused: pause }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) return showToast(data.error || 'Could not change it');
        t.state = pause ? 'stoppedDL' : 'downloading'; // show it at once; the next poll confirms
        showToast(pause ? 'Paused' : 'Resumed');
        setTimeout(loadTorrents, 800);
      } catch (err) {
        showToast('Error: ' + err.message);
      }
    }

    // Take it out of qBittorrent. Finished: stops seeding, the file stays (and
    // so does Plex's copy). Unfinished: warn first, because the partial file
    // is deleted too.
    const rm = reactive({ show: false, torrent: null, busy: false, error: '' });
    function removeTorrent(t) {
      if (torrentDone(t)) return doRemoveTorrent(t, false);
      rm.torrent = t;
      rm.error = '';
      rm.busy = false;
      rm.show = true;
      pushLayer();
    }
    function closeRemove() {
      if (rm.busy) return;
      rm.show = false;
      rm.torrent = null;
    }
    async function confirmRemove() {
      if (rm.busy || !rm.torrent) return;
      rm.busy = true;
      const ok = await doRemoveTorrent(rm.torrent, true);
      rm.busy = false;
      if (ok) {
        rm.show = false;
        rm.torrent = null;
        dropLayers(1);
      }
    }
    const doRemoveTorrent = (t, confirmPartial) => once(`rm:${t.key}`, () => removeNow(t, confirmPartial));
    async function removeNow(t, confirmPartial) {
      try {
        const res = await fetch(torrentApi(t, 'remove'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash: t.hash, confirmPartial }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          if (rm.show) rm.error = data.error || 'Could not remove it';
          else showToast(data.error || 'Could not remove it');
          return false;
        }
        openTorrent.value = '';
        showToast(data.partialDeleted
          ? `Stopped "${data.name}" and deleted the partial download`
          : `Removed "${data.name}" from qBittorrent · file kept`);
        loadTorrents();
        loadDisk();
        if (!data.partialDeleted) onDownloadFinished(); // the server just asked Plex to scan it in
        return true;
      } catch (err) {
        if (rm.show) rm.error = err.message;
        else showToast('Error: ' + err.message);
        return false;
      }
    }

    // "Leaves qBittorrent in 12 min" for a finished torrent, from the server's SEED_REMOVE_MINUTES.
    function autoRemoveText(t) {
      const minutes = health.value?.seedRemoveMinutes;
      if (!minutes || !torrentDone(t) || !t.completion_on || t.computer !== 'this') return ''; // the setting is this computer's
      const left = Math.ceil((t.completion_on + minutes * 60 - Date.now() / 1000) / 60);
      const shared = health.value?.stopSeedingWhenDone ? 'Not shared. ' : '';
      return left > 0 ? `${shared}Leaves qBittorrent in ${left} min (file kept)` : `${shared}Leaving qBittorrent shortly (file kept)`;
    }

    // The Downloads tab's "When a download finishes" choice.
    const setSeeding = (stop) => once('seeding', async () => {
      if (!health.value) return;
      try {
        const res = await fetch('/api/settings/seeding', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stopSeedingWhenDone: stop }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Couldn't change it (${res.status})`);
        health.value = { ...health.value, stopSeedingWhenDone: data.stopSeedingWhenDone };
        showToast(stop ? 'Finished downloads now stop sharing right away' : `Finished downloads now share for ${data.seedRemoveMinutes} min`);
      } catch (err) {
        showToast(err.message);
      }
    });
    // The same choice from the Settings panel.
    async function toggleStopSharing() {
      await setSeeding(!settingsPanel.stopSeedingWhenDone);
      settingsPanel.stopSeedingWhenDone = !!health.value?.stopSeedingWhenDone;
    }

    async function toggleCaptions() {
      settingsPanel.error = '';
      try {
        const res = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cleanCaptions: !settingsPanel.cleanCaptions }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not save');
        settingsPanel.cleanCaptions = data.cleanCaptions;
        settingsPanel.captionStatus = '';
      } catch (err) {
        settingsPanel.error = err.message;
      }
    }

    async function refreshLibrary() {
      if (library.loading) return;
      library.loading = true; // disables Refresh right away, so a double tap cannot scan twice
      // Jellyfin is told about new folders as they arrive, so only Plex is asked to scan.
      if (librarySource.value === 'plex') {
        try {
          const res = await fetch('/api/plex/scan', { method: 'POST' });
          if (res.ok) showToast('Asked Plex to look for new files…');
        } catch { /* the reload below still shows what Plex has */ }
      }
      await Promise.all([loadLibrary({ fresh: true }), loadDisk(), loadComputers()]);
      // Plex adds new files a second or two after a scan starts.
      setTimeout(() => { loadLibrary({ fresh: true }); loadOwned(); loadPlexHome(); }, 3000);
    }

    // A download just finished: the server asks Plex to scan within ~5 s and
    // Plex adds it a moment later, so refresh Recently Added a few times.
    function onDownloadFinished() {
      // The server forgets its own copy of the library after a scan, so this need not ask Plex for all of it.
      for (const ms of [4000, 9000, 16000]) {
        setTimeout(() => { loadOwned(); loadPlexHome(); if (library.loaded && librarySource.value === 'plex') loadLibrary(); }, ms);
      }
    }

    async function confirmDelete() {
      if (del.busy || !del.target || !del.pin) return;
      del.busy = true;
      del.error = '';
      try {
        if (del.target.kind === 'torrent') return await confirmDeleteTorrent();
        const res = await fetch('/api/plex/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: del.target.key, title: del.target.title, pin: del.pin, sameFile: del.target.sameFile }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          del.error = data.error || 'Delete failed';
          del.pin = '';
          return;
        }
        const closeSheet = libItem.value?.key === del.target.key;
        if (closeSheet) closeDetail();
        del.show = false;
        del.target = null;
        del.pin = '';
        dropLayers(closeSheet ? 2 : 1);
        showToast(data.filesLeft
          ? `Removed "${data.title}" from Plex, but ${data.filesLeft} file(s) are still on disk`
          : `Deleted "${data.title}" · freed ${formatBytes(data.freedBytes)}`);
        // Not waited for: the next delete may start before these are in.
        loadLibrary();
        loadOwned();
        loadDisk();
        // A Plex sheet opened from Home by someone whose Library shows Jellyfin.
        if (librarySource.value !== 'plex' && libItem.value?.source === 'plex') {
          getJson('/api/plex/library').then(fresh => renewLibItem('plex', tagLibrary('plex', fresh))).catch(() => {});
        }
      } catch (err) {
        del.error = err.message;
      } finally {
        del.busy = false;
      }
    }

    function toggleSearch() {
      if (searchOpen.value) { goBack(); return; }
      searchOpen.value = true;
      pushLayer(false);
      // A microtask, so still inside the press that opened it: a TV shows its
      // keyboard only then. The box is full width by now (style.css).
      nextTick(() => searchInput.value?.focus());
    }

    function closeSearch() {
      clearTimeout(searchTimeout);
      searchSeq += 1; // an answer still on its way is not wanted any more
      searchState.value = '';
      searchOpen.value = false;
      searchQuery.value = '';
      searchResults.value = [];
    }

    // searchState: '' (idle), 'searching', 'done' or an error message. Each
    // search is numbered so a slow earlier answer cannot replace a newer one.
    const searchState = ref('');
    let searchSeq = 0;
    function onSearch() {
      clearTimeout(searchTimeout);
      const seq = ++searchSeq; // from the first keystroke on, the last answer is out of date
      const query = searchQuery.value.trim();
      if (!query) {
        searchResults.value = [];
        searchState.value = '';
        return;
      }
      searchState.value = 'searching';
      if (!library.loaded && !library.loading) loadLibrary();
      searchTimeout = setTimeout(async () => {
        try {
          const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
          const data = await res.json();
          if (seq !== searchSeq) return;
          if (!res.ok) throw new Error(data.error || 'Search failed');
          searchResults.value = (data.results || []).filter(
            r => (r.media_type === 'movie' || r.media_type === 'tv') && r.poster_path
          );
          searchState.value = 'done';
        } catch (err) {
          if (seq === searchSeq) searchState.value = `Couldn't search right now: ${err.message}`;
        }
      }, SEARCH_DELAY_MS);
    }

    // Guards against answers arriving out of order when titles are opened quickly.
    let detailRequest = 0;

    // "Play in Jellyfin" on phones and computers, when Jellyfin has the title.
    // The TV uses the Jellyfin app itself, so the button stays off there.
    const detailJellyfin = ref('');
    async function findInJellyfin(type, id, request) {
      if (window.JarvisTVBridge || health.value?.services?.jellyfin !== 'ok') return;
      try {
        const res = await fetch(`/api/jellyfin/${type}/${encodeURIComponent(id)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (request === detailRequest && data.found && typeof data.url === 'string' && /^https?:\/\//.test(data.url)) {
          detailJellyfin.value = data.url;
        }
      } catch { /* no button */ }
    }
    function openInJellyfin(url) {
      if (url) window.open(url, '_blank', 'noopener');
    }

    async function openDetail(item, onDisk) {
      for (const k of Object.keys(openSeasons)) delete openSeasons[k];
      libItem.value = null;
      Object.assign(copy, { place: '', info: null });
      sourcesRequest += 1;
      sources.results = [];
      sources.loading = false;
      sources.searchId = null;
      sources.message = '';
      sources.season = null;
      sources.want = [];
      sources.showLow = false;
      detailRating.value = '';
      detailJellyfin.value = '';
      collection.value = null;
      showHolidays.value = [];
      holidayMenu.value = false;
      loadTorrents(); // so a title that is downloading shows its progress at once

      const type = item.media_type === 'tv' ? 'tv' : 'movie';
      Object.assign(catchUpState, { id: 0, active: false, message: '' });
      if (type === 'tv') setTimeout(() => pollCatchUp(item.id), 0); // a show being added shows what it's doing
      if (type === 'tv' && item.id) loadShowHolidays(item.id);
      const request = ++detailRequest;
      const wasOpen = !!detail.value;
      // Show what we already know at once; the full details replace it below.
      detail.value = { ...item, media_type: type };
      detailLoading.value = true;
      document.body.style.overflow = 'hidden';
      if (onDisk) showCopy(onDisk, request);
      if (!wasOpen) pushLayer();
      if (!item.id) { detailLoading.value = false; return; }
      if (!onDisk) findCopy(type, item.id, request);
      findInJellyfin(type, item.id, request);
      try {
        const res = await fetch(`/api/details/${type}/${item.id}`);
        const data = await res.json();
        if (request !== detailRequest || !detail.value) return;
        if (!res.ok) throw new Error(data.error || 'Could not load details');
        data.media_type = type;
        detail.value = data;
        detailLoading.value = false;
        loadCollection(data.belongs_to_collection?.id, request);

        if (type === 'movie' && data.release_dates?.results) {
          const us = data.release_dates.results.find(r => r.iso_3166_1 === 'US');
          if (us?.release_dates?.[0]?.certification) {
            detailRating.value = us.release_dates[0].certification;
          }
        } else if (type === 'tv' && data.content_ratings?.results) {
          const us = data.content_ratings.results.find(r => r.iso_3166_1 === 'US');
          if (us?.rating) detailRating.value = us.rating;
        }

        if (data.recommendations?.results) {
          recommendations.value = data.recommendations.results
            .filter(r => r.poster_path)
            .slice(0, 12);
        }
      } catch (err) {
        if (request === detailRequest) { showToast(err.message); detailLoading.value = false; }
      }
    }

    function closeDetail() {
      detailRequest += 1;
      sourcesRequest += 1;
      detail.value = null;
      libItem.value = null;
      sources.results = [];
      sources.loading = false;
      sources.searchId = null; // stops any poll still running for this title
      sources.message = '';
      document.body.style.overflow = '';
    }

    // Raised whenever the open title or the search changes, so a slow answer cannot land on another title.
    let sourcesRequest = 0;

    // opts.season / opts.want: search one season of a show for its missing episodes.
    async function findSources(opts) {
      if (!detail.value) return;
      const request = ++sourcesRequest;
      sources.searchId = null;
      sources.loading = true;
      sources.results = [];
      sources.message = '';
      sources.more = false;
      sources.showLow = false;
      sources.showSingles = false;
      sources.season = Number.isInteger(opts?.season) ? opts.season : null;
      sources.want = sources.season !== null && Array.isArray(opts?.want) ? opts.want : [];
      sources.total = sources.season !== null ? (airedSeasons.value.find(s => s.number === sources.season)?.total || 0) : 0;

      const title = detail.value.title || detail.value.name;
      const year = (detail.value.release_date || detail.value.first_air_date || '').slice(0, 4);
      // Season releases are named "Show.S18...", without the year.
      // A whole show: the title alone, since complete packs ("S01-S03") rarely carry the year.
      const query = sources.season !== null
        ? `${title} S${String(sources.season).padStart(2, '0')}`
        : (detail.value.media_type === 'tv' || !year ? title : `${title} ${year}`);
      if (sources.season !== null) nextTick(() => document.querySelector('.quality-section')?.scrollIntoView({ behavior: JarvisNav.motion, block: 'start' }));

      try {
        const startRes = await fetch('/api/library/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        const startData = await startRes.json().catch(() => ({}));
        if (request !== sourcesRequest) return;
        if (!startRes.ok || (!startData.id && startData.id !== 0)) {
          throw new Error(startData.error || `Search failed (${startRes.status})`);
        }
        sources.searchId = startData.id;
        pollResults(startData.id);
      } catch (err) {
        if (request !== sourcesRequest) return;
        console.error('Search error:', err);
        sources.loading = false;
        sources.message = searchErrorText(err);
      }
    }

    // Say why a search failed.
    function searchErrorText(err) {
      const msg = err && err.message ? err.message : '';
      if (/qbittorrent/i.test(msg)) {
        return "Can't reach qBittorrent on the PC. Make sure it's running, then try again.";
      }
      if (err instanceof TypeError) return "Can't reach the Jarvis server. Check the PC is on.";
      return msg || 'Search failed. Try again.';
    }

    const statusIsStopped = (statusData) => {
      const status = Array.isArray(statusData) ? statusData[0]?.status : statusData?.status;
      return status === 'Stopped' || status === 'stopped';
    };

    function pollResults(searchId) {
      let attempts = 0;
      const maxAttempts = 30;

      const poll = async () => {
        if (attempts >= maxAttempts || sources.searchId !== searchId) {
          if (sources.searchId === searchId) {
            // One slow site can keep a search running past this point, so the
            // order is settled here as it is when every site has answered.
            sources.results = [...sources.results].sort(byRank);
            sources.loading = false;
            sources.more = false;
            if (!sources.results.length) sources.message = 'No downloads found for this title.';
          }
          return;
        }
        attempts++;

        try {
          // A movie's runtime lets the server work out each file's bitrate. For a
          // season, an episode's runtime and the aired count do the same (a
          // whole-show search mixes seasons, so there it would mislead).
          const runtime = detail.value?.media_type === 'movie' ? (detail.value.runtime || 0) : 0;
          const epRuntime = sources.season !== null ? episodeRuntime(detail.value) : 0;
          // The title (and a movie's year) let the server drop results for other titles.
          const params = new URLSearchParams();
          if (runtime) params.set('runtime', runtime);
          const name = detail.value?.title || detail.value?.name || '';
          if (name) params.set('title', name);
          const movieYear = detail.value?.media_type === 'movie' ? Number(String(detail.value.release_date || '').slice(0, 4)) : 0;
          if (movieYear) params.set('year', movieYear);
          if (detail.value?.media_type === 'movie') params.set('type', 'movie');
          if (sources.season !== null) params.set('season', sources.season);
          if (epRuntime && sources.total) {
            params.set('epRuntime', epRuntime);
            params.set('episodes', sources.total);
          }
          else if (detail.value?.media_type === 'tv') params.set('seasons', airedSeasons.value.length);
          const [statusRes, res] = await Promise.all([
            fetch(`/api/library/search/${searchId}/status`),
            fetch(`/api/library/search/${searchId}/processed${params.toString() ? `?${params}` : ''}`),
          ]);
          if (sources.searchId !== searchId) return;
          const statusData = await statusRes.json().catch(() => ({}));
          const data = await res.json().catch(() => ({}));
          if (!statusRes.ok || !res.ok) {
            throw new Error(data.error || statusData.error || `Search failed (${res.status})`);
          }

          if (data.results && data.results.length > 0) {
            // The list keeps updating while slower sites answer: update rows in
            // place, so an open row, an Add or an audio check in progress is kept.
            const prev = new Map(sources.results.map(r => [r.fileUrl, r]));
            const merged = data.results.map(r => {
              const old = prev.get(r.fileUrl);
              return old ? Object.assign(old, r) : { ...r, added: false, expanded: false };
            });
            const finished = statusIsStopped(statusData);
            if (finished || !sources.results.length) {
              sources.results = merged.sort(byRank);
            } else {
              // Still searching: rows already shown keep their place (no jumping
              // under a finger about to tap Add); new ones go below, best first.
              const shown = sources.results.map(r => merged.find(m => m.fileUrl === r.fileUrl)).filter(Boolean);
              const fresh = merged.filter(m => !prev.has(m.fileUrl)).sort(byRank);
              sources.results = [...shown, ...fresh];
            }
          }

          const stopped = statusIsStopped(statusData);
          // Sites answer in 1 to 25 s: show what has arrived, but keep collecting
          // until every site has answered or the time runs out.
          if (sources.results.length) sources.loading = false;
          sources.more = !stopped;
          if (stopped) {
            sources.loading = false;
            if (!sources.results.length) sources.message = 'No downloads found for this title.';
            return;
          }

          setTimeout(poll, 800);
        } catch (err) {
          console.error('Poll error:', err);
          if (sources.searchId !== searchId) return;
          sources.loading = false;
          sources.more = false;
          if (!sources.results.length) sources.message = searchErrorText(err);
        }
      };

      setTimeout(poll, 500);
    }

    function toggleSourceDetail(result) {
      result.expanded = !result.expanded;
    }

    const download = (result) => once(`add:${result.fileUrl}`, () => addResult(result));
    // Read the audio tracks from the file itself: the server fetches the first
    // few MB of the first episode and lists its tracks. Takes up to a minute.
    async function checkAudio(result) {
      if (result.audioCheck?.state === 'busy') return;
      result.audioCheck = { state: 'busy' };
      try {
        const res = await fetch('/api/library/check-audio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: result.fileUrl, title: detail.value?.title || detail.value?.name, engine: result.engineName }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not check the audio');
        result.audioCheck = { state: 'done', summary: data.summary, tracks: data.tracks || [], file: data.file };
      } catch (e) {
        result.audioCheck = { state: 'error', error: e.message };
      }
    }
    // The same release listed by another site: "Show.S01.1080p-NPMS [SomeSite]" and
    // "Show S01 1080p NPMS [Torrent Downloads]" are one release.
    const releaseKey = (name) => String(name || '').toLowerCase().replace(/\[[^[\]]*\]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
    function sameReleaseElsewhere(result, tried) {
      const key = releaseKey(result.fileName);
      return sources.results.find(r => r !== result && !tried.has(r.fileUrl) && !r.added && releaseKey(r.fileName) === key);
    }
    async function addResult(result, tried = new Set()) {
      if (result.added) return;
      tried.add(result.fileUrl);
      const title = detail.value?.title || detail.value?.name || 'Unknown';
      const where = computers.value.length ? ` on ${computerName(downloadTo.value)}` : '';
      try {
        const res = await fetch('/api/library/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // engine: lets the server turn a site's page link into a magnet with that site's plugin
          // tmdbId/mediaType/year: lets the server fix the Plex match once it's downloaded
          body: JSON.stringify({
            url: result.fileUrl, title, engine: result.engineName, releaseName: result.fileName, computer: downloadTo.value,
            // From "Get missing": only the missing episodes of that season are downloaded.
            season: sources.season ?? undefined, wantEpisodes: sources.season !== null ? sources.want : undefined,
            tmdbId: detail.value?.id, mediaType: detail.value?.media_type,
            year: Number(String(detail.value?.release_date || detail.value?.first_air_date || '').slice(0, 4)) || undefined,
          }),
        });
        const data = await res.json();
        // The site didn't hand over the torrent: try the same release from another site first.
        const twin = !data.success && res.status === 422 ? sameReleaseElsewhere(result, tried) : null;
        if (twin) {
          showToast('That site didn\'t respond, so Jarvis is trying the same release from another site…');
          await addResult(twin, tried);
          if (twin.added) { result.added = true; result.hash = twin.hash; }
          return;
        }
        if (data.success) {
          result.added = true;
          if (data.hash) result.hash = data.hash; // ties the row to its torrent for "View download"
          loadTorrents(); // show its progress on this page straight away
          showToast(data.duplicate ? `"${title}" is already downloading${where}` : `"${title}" added to downloads${where}`);
        } else {
          showToast('Failed to add: ' + (data.error || 'Unknown error'));
        }
      } catch (err) {
        showToast('Error: ' + err.message);
      }
    }

    // torrentsState: 'loading' until the first answer, then 'ok' or why it failed.
    const torrentsState = ref('loading');
    let torrentsInFlight = false;
    const computerName = (id, otherwise = 'the mini PC') => computers.value.find(c => c.id === id)?.name || otherwise;
    const chosenComputer = computed(() => computers.value.find(c => c.id === downloadTo.value));
    // A chosen computer that has gone off stays chosen: adding waits, and never moves to another one unasked.
    const canAdd = computed(() => !computers.value.length || !!chosenComputer.value?.online);
    /** The ones a download can go to: a computer may only share its files. */
    const takers = computed(() => computers.value.filter(c => c.downloads));
    const computersOff = computed(() => takers.value.filter(c => !c.online).map(c => c.name));
    /** The address for a change to a download, on the computer that has it. */
    const torrentApi = (t, action) => (t.computer && t.computer !== 'this' ? `/api/computers/${t.computer}/${action}` : `/api/qbt/${action}`);
    async function loadComputers() {
      try {
        const res = await fetch('/api/computers');
        if (!res.ok) return;
        computers.value = (await res.json()).computers;
        // A removed computer takes its downloads and the choice of it along.
        const known = new Set(['this', ...takers.value.map(c => c.id)]);
        torrents.value = torrents.value.filter(t => !t.computer || known.has(t.computer));
        if (!known.has(downloadTo.value)) downloadTo.value = 'this';
      } catch { /* keep the last answer */ }
    }
    /** Every drive that is connected now, added up for the Library. A computer that is off is named, not counted. */
    const space = computed(() => {
      const drives = [];
      const own = { name: computerName('this', 'This computer'), online: true, ...disk.value };
      for (const c of [own, ...computers.value.filter(x => x.id !== 'this')]) {
        if (!c.online) drives.push({ name: c.name, off: true });
        else if (c.totalGB) drives.push({ name: c.name, free: c.freeGB, total: c.totalGB }); // an older Jarvis does not say
        if (c.online && c.extraTotalGB) drives.push({ name: `${c.name}, extra drive`, free: c.extraGB, total: c.extraTotalGB });
      }
      const sum = (key) => drives.reduce((n, d) => n + Number(d[key] || 0), 0).toFixed(1);
      return { free: sum('free'), total: sum('total'), drives };
    });
    let othersInFlight = false;
    async function loadOtherTorrents() {
      const others = takers.value.filter(c => c.id !== 'this');
      if (othersInFlight || !others.length) return;
      othersInFlight = true;
      await Promise.all(others.map(async (c) => {
        try {
          const res = c.online ? await fetch(`/api/computers/${c.id}/torrents`) : null;
          const list = res?.ok ? await res.json() : [];
          if (res && !res.ok) loadComputers(); // just went off
          showTorrents(c.id, list);
        } catch { /* the next poll tries again */ }
      }));
      othersInFlight = false;
    }
    /** Put one computer's downloads in the list. @returns whether one of them just finished */
    function showTorrents(computer, list) {
      const mine = list.map(t => ({ ...t, computer, key: `${computer}:${t.hash}` }));
      const before = new Map(torrents.value.map(t => [t.key, t]));
      // Newest first, in a fixed order, so cards do not swap places between polls.
      torrents.value = [...torrents.value.filter(t => t.computer !== computer), ...mine]
        .sort((a, b) => (b.added_on || 0) - (a.added_on || 0) || a.key.localeCompare(b.key));
      return mine.some(t => torrentDone(t) && before.has(t.key) && !torrentDone(before.get(t.key)));
    }
    async function loadTorrents() {
      if (torrentsInFlight) return;
      torrentsInFlight = true;
      loadOtherTorrents();
      if (tab.value === 'downloads') loadAdding();
      try {
        const res = await fetch('/api/qbt/torrents');
        const list = await res.json();
        if (!res.ok || !Array.isArray(list)) throw new Error(list?.error || 'qBittorrent did not answer');
        const justFinished = showTorrents('this', list);
        torrentsState.value = 'ok';
        if (justFinished) onDownloadFinished();
      } catch (err) {
        torrentsState.value = err.message || 'qBittorrent did not answer';
      } finally {
        torrentsInFlight = false;
      }
    }

    // Live progress: every 3 s while the Downloads tab or a title with a
    // download is on screen, otherwise every 30 s (for the card badges).
    const FAST_POLL_MS = 3000;
    const SLOW_POLL_MS = 30000;
    let lastTorrentPoll = 0;
    function pollTorrents() {
      if (document.hidden) return; // nobody is looking; the next visible tick catches up
      // Anything still downloading is watched closely on every page, so its
      // finish (and the Plex refresh after it) is noticed within seconds.
      const watching = tab.value === 'downloads'
        || torrents.value.some(t => !torrentDone(t) && !torrentPaused(t))
        || (detail.value && sources.results.some(r => r.added));
      if (Date.now() - lastTorrentPoll >= (watching ? FAST_POLL_MS : SLOW_POLL_MS)) {
        lastTorrentPoll = Date.now();
        loadTorrents();
      }
    }

    // "View in Downloads" on a title: swap the detail sheet for the Downloads
    // tab and point at that torrent. Back then returns home as usual.
    const highlightHash = ref('');
    function viewInDownloads(key) {
      highlightHash.value = key || '';
      const fromHome = tab.value === 'home';
      closeDetail();
      closeSearch();
      // One history entry stays, for the Downloads tab, so one Back returns home.
      dropLayers(layers - 1);
      if (fromHome) focusStack[0] = null;
      tab.value = 'downloads';
      window.scrollTo(0, 0);
      loadTorrents();
      if (key) {
        nextTick(() => document.querySelector(`[data-hash="${key}"]`)?.scrollIntoView({ block: 'center' }));
        setTimeout(() => { if (highlightHash.value === key) highlightHash.value = ''; }, 6000);
      }
    }

    async function checkVpn() {
      try {
        const res = await fetch('/api/vpn/status');
        vpn.state = res.ok ? (await res.json()).state : 'off';
      } catch {
        vpn.state = 'off';
      }
    }

    async function checkQbt() {
      try {
        const res = await fetch('/api/qbt/status');
        const data = await res.json();
        qbt.connected = data.connected;
        qbt.version = data.version || '';
      } catch {
        qbt.connected = false;
      }
    }

    // Every catalog row on the home screen comes from one request; the server
    // fetches them in parallel from its cache.
    const LATE_ROWS_FALLBACK_MS = 300;
    async function loadHome() {
      loading.trendingMovies = loading.trendingTV = loading.popularMovies = true;
      try {
        const res = await fetch('/api/home');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'The catalog could not be loaded');
        const rows = data.rows || [];
        const byKey = Object.fromEntries(rows.filter(r => r.key).map(r => [r.key, r.items]));
        // A refresh that comes back without a row keeps the one on screen.
        for (const [key, row] of Object.entries({ trendingMovies, trendingTV, popularMovies })) if (byKey[key]?.length) row.value = byKey[key];
        catalogError.value = '';
        // The rows on screen first; the sixteen category rows just after the
        // first paint, so building their cards does not hold it up. The timer
        // covers a page loaded in the background, where frames do not run.
        const below = rows.filter(r => !r.key && r.items.length > 0);
        let shown = false;
        const showBelow = () => { if (!shown) { shown = true; extraRows.value = below; } };
        requestAnimationFrame(() => setTimeout(showBelow));
        setTimeout(showBelow, LATE_ROWS_FALLBACK_MS);
      } catch {
        // The message is plain copy: a server error text is not shown on the home screen.
        catalogError.value = 'The home screen did not load.';
      } finally {
        loading.trendingMovies = loading.trendingTV = loading.popularMovies = false;
      }
    }

    async function refreshHotPicks() {
      hotPicksLoading.value = true;
      try {
        const strategies = [
          `/api/discover/movie?page=${Math.floor(Math.random() * 10) + 1}`,
          `/api/discover/movie?genre=28&page=${Math.floor(Math.random() * 5) + 1}`,
          `/api/discover/movie?genre=878&page=${Math.floor(Math.random() * 5) + 1}`,
          `/api/discover/movie?genre=53&page=${Math.floor(Math.random() * 5) + 1}`,
          `/api/top-rated/movie?page=${Math.floor(Math.random() * 10) + 1}`,
        ];
        const url = strategies[Math.floor(Math.random() * strategies.length)];
        const data = await getJson(url);
        failed.hotPicks = false;
        hotPicks.value = (data.results || []).filter(r => r.poster_path).slice(0, 20);
      } catch (err) {
        failed.hotPicks = true;
        if (hotPicks.value.length) showToast(err.message);
      } finally {
        hotPicksLoading.value = false;
      }
    }

    async function openBrowse() {
      showBrowse.value = true;
      if (browseMovies.value.length) return;
      browseLoading.value = true;
      try {
        const datas = await Promise.all([1, 2, 3, 4, 5, 6].map(p => getJson(`/api/discover/movie?page=${p}`)));
        const seen = new Set();
        const all = [];
        for (const data of datas) {
          for (const m of (data.results || [])) {
            if (m.poster_path && !seen.has(m.id)) {
              seen.add(m.id);
              all.push(m);
            }
          }
        }
        browseMovies.value = all;
        browsePage.value = 6;
      } catch (err) {
        showBrowse.value = false; // the button comes back for another try
        showToast(err.message);
      } finally {
        browseLoading.value = false;
      }
    }

    async function loadMoreBrowse() {
      if (browseLoading.value) return;
      browseLoading.value = true;
      try {
        const data = await getJson(`/api/discover/movie?page=${browsePage.value + 1}`);
        browsePage.value += 1;
        const items = (data.results || []).filter(r => r.poster_path);
        const seen = new Set(browseMovies.value.map(m => m.id));
        const fresh = items.filter(m => !seen.has(m.id));
        browseMovies.value = [...browseMovies.value, ...fresh];
        if (browsePage.value >= 15 || !items.length) browseHasMore.value = false;
      } catch (err) {
        showToast(err.message);
      } finally {
        browseLoading.value = false;
      }
    }

    onMounted(() => {
      window.addEventListener('scroll', () => {
        scrolled.value = window.scrollY > 20;
      });
      JarvisNav.back = goBack;
      // The offline page for the installed app. The TV app has its own, which this would hide.
      if (!window.JarvisTVBridge) navigator.serviceWorker?.register('/sw.js').catch(() => {});
      loadMe().then(() => { loadRequests(); loadNowPlaying(); loadHolidays(); });
      setInterval(() => { if (!document.hidden) loadHolidays(); }, 5 * 60 * 1000);
      // Once whatever was in the way is closed.
      watch(() => sheetOpen.value || searchOpen.value || tab.value !== 'home', (inTheWay) => { if (!inTheWay) setTimeout(tryAsk, 1000); });
      checkTvApp();
      setInterval(checkTvApp, 60 * 60 * 1000);
      loadNotifications();
      checkQbt();
      checkVpn();
      loadHealth();
      refreshHome().then(() => { if (isTV) nextTick(() => JarvisNav.focusFirst()); });
      window.addEventListener('offline', () => setOffline(true));
      window.addEventListener('online', checkServer);
      if (navigator.onLine === false) setOffline(true);
      document.addEventListener('visibilitychange', () => { pageHidden.value = document.hidden; });
      watch(heroAuto, heroAutoplay, { immediate: true });
      setInterval(loadHealth, 60000);
      setInterval(loadNowPlaying, NOW_PLAYING_MS);
      setInterval(() => loadNotifications({ announce: true }), 30000);
      refreshHotPicks();
      setInterval(checkQbt, 30000);
      setInterval(checkVpn, 60000);
      setInterval(() => { if (!document.hidden && !inUse()) refreshOldHome(); }, 60000);
      loadComputers().then(loadOtherTorrents);
      setInterval(() => { if (!document.hidden) loadComputers(); }, 30000);
      setInterval(loadOwned, 5 * 60 * 1000);
      setInterval(pollTorrents, 1000); // decides itself whether a fetch is due
      // A phone coming back to the tab checks for an update straight away.
      document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadHealth(); loadNotifications({ announce: true }); loadRequests(); refreshOldHome(); loadHolidays(); } });
      pollTorrents();
    });

    return {
      tab, scrolled, searchOpen, searchQuery, searchResults, searchInput, searchState,
      hero, trendingMovies, trendingTV, popularMovies, recommendations,
      hotPicks, hotPicksLoading, extraRows,
      browseMovies, browseLoading, browseHasMore, showBrowse,
      detail, detailRating, sources, torrents, qbt, vpn, toast, loading,
      poster, backdrop, formatBytes, goHome, failed,
      toggleSearch, onSearch,
      openDetail, findSources, download, toggleSourceDetail,
      loadTorrents, refreshHotPicks, openBrowse, loadMoreBrowse,
      owned, library, disk, space, libItem, openSeasons, del, pinInput,
      plexThumb, hideOwned, ownedLabel, posterLabel, notOut, releaseText, detailNotice, mostSeeds, topScore, detailOwned, airedSeasons, detailSeasons, detailMissing, getMissing, findSeason, catchUp,
      visibleSources, bestSource, hiddenSources, hiddenSingles, seasonResults, episodeChosen, toggleEpisode, partialPack, audioUnstated, checkAudio, shownSizeGB, showBundle, hasComplete, allSeasonsWanted, catchUpState, addingShows, cancelAdding, qualityNotice, setSeeding,
      sortedLibrary, libraryTotals, canFree, showCanFree, STALE_DAYS, formatRes, formatDate,
      setTab, loadLibrary, openLibItem, copy, plexKey, fromJellyfin,
      confirmDelete,
      delMovie, delShow, delSeason, delEpisode, storage, openStorage,
      places, placeOptions, onPlace,
      thumbOf, rate, turnedDown, turnedDownKeys,
      closeToast, held, heldCopy, heldCard, holding, holdList, holdUp, holdDislike, holdDetails,
      health, notice, plexHome, myList, trailer, trailerKey, providers, freeProviders,
      heroPool, heroIndex, heroGo, heroLoading, heroHold, homeFailed, offline, loadHome, detailLoading,
      goBack, inMyList, toggleMyList, openInPlex, plexNote, openHomeCard, openTrailer, detailJellyfin, openInJellyfin,
      librarySource, librarySourceName, jellyfinUp, chooseLibrary, libThumb,
      detailTorrents, torrentDone, torrentLabel, formatEta, resultInDownloads, viewInDownloads, highlightHash,
      holidayStatus, holidayView, openHoliday, holidayGo, loadHolidays, holidaysChanged, seasonHolidays, otherHolidays, holidayMenu, showToast,
      pageArt, titleArt, pickArt, down, closeDown, sheetOpen, tailscaleLink, liveOn, watchLive, computers, takers, downloadTo, computerName, canAdd, computersOff,
      busy, torrentsState, openTorrent, askDeleteTorrent, refreshLibrary, removeTorrent, autoRemoveText, resultTorrent,
      rm, confirmRemove, togglePause, torrentPaused, seedsText, slowText,
      upcoming, airLabel, recommended, collection, nowPlaying, playingNote, settingsPanel, devices, setupSteps, toggleSetup, findDevices, addDevice, removeDevice, openSettings, SETTINGS_PAGES, openSettingsPage, restart, restartNote, restartNow, saveSettings, toggleStopSharing, toggleCaptions, activity, showActivity, libraryMatches, imports, pickImport, searchImport, typeImport, importMovie, serverStatus, SERVICE_NAMES, loadServices, week, showWeek, copyNote, toggleWarningsOnly,
      requests, requestRow, requestLabel, requestButton, titleRequest, askers, holidayAsk, toggleRequest, decideRequest, clearRequest,
      me, can, notif, openNotifications, sendTestNotification, timeAgo,
      look, setLook, resetLook,
      connectOpen, connectServices, openConnect, copyAddress, openLink, copied, isTvApp, isAndroid,
      about, openAbout, versionLabel, uptimeText, updateInfo, updateRun, updateShown, updateLine, updateNote, startUpdate, tvAppVersion, guide, guideBtn, guideSteps, guideStep, guideLast, guideStepBy, guideForward, openGuide,
    };
  },
}).mount('#app');
