/**
 * The Live TV tab, its player, and its page in Settings. Loaded by app.js the
 * first time one of them is opened, so the home screen does not carry it.
 *
 * The player works in the channel's own time. "Live" is what the channel shows
 * now; a pause leaves it behind that, and rewinding goes back to where this
 * screen began, as with a television that records what it shows.
 *
 * Ads are fetched while the show plays, and shown in a second video over the
 * first, which waits, already loaded. A video is hidden until it has a picture,
 * because an Android TV draws a grey play button in an empty one.
 */
(function () {
  const { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
  const HLS = 'application/vnd.apple.mpegurl';
  const NOTHING = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const BANNER_MS = 7000;
  /** Away longer than this, the player goes to what is on now. */
  const AWAY_MS = 10 * 60 * 1000;
  const RETRY_MS = 3000;
  const MAX_RETRIES = 3;
  const TICK_MS = 100;
  const BACK_S = 15;
  const FORWARD_S = 30;
  /** This close to now counts as live: starting takes a few seconds. */
  const LIVE_S = 20;
  /** Further ahead than this the stream is not made yet, and further back it may be gone. */
  const AHEAD_S = 80;
  const BEHIND_S = 15 * 60;
  const ALIVE_MS = 60 * 1000;
  /** Paused longer than this, the converter may stop; Play starts it again. */
  const ALIVE_FOR_MS = 60 * 60 * 1000;
  const FETCH_ADS_AFTER_MS = 15 * 1000;
  const STALL_MS = 2500;
  const NOISE = 0.012;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** The snow and the hiss between channels. */
  function snow(canvas) {
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(canvas.width, canvas.height);
    const pixels = new Uint32Array(image.data.buffer);
    const draw = () => {
      const bar = (performance.now() / 12) % (canvas.height * 1.6);
      for (let i = 0; i < pixels.length; i++) {
        const lit = Math.abs(i / canvas.width - bar) < 9 ? 50 : 0;
        const v = Math.min(255, (Math.random() ** 2) * 190 + lit);
        pixels[i] = 0xff000000 | (v << 16) | (v << 8) | v;
      }
      ctx.putImageData(image, 0, 0);
    };
    draw();
    const timer = still ? 0 : setInterval(draw, 60);
    let sound;
    try {
      sound = new AudioContext();
      const buffer = sound.createBuffer(1, sound.sampleRate, sound.sampleRate);
      const wave = buffer.getChannelData(0);
      for (let i = 0; i < wave.length; i++) wave[i] = Math.random() * 2 - 1;
      const hiss = new AudioBufferSourceNode(sound, { buffer, loop: true });
      const gain = new GainNode(sound, { gain: 0 });
      gain.gain.linearRampToValueAtTime(NOISE, sound.currentTime + 0.3);
      hiss.connect(gain).connect(sound.destination);
      hiss.start();
      if (sound.state === 'suspended') sound.resume().catch(() => undefined);
    } catch { /* silent snow then */ }
    return () => { clearInterval(timer); sound?.close().catch(() => undefined); };
  }

  const ask = async (path, options) => {
    const res = await fetch(`/api/livetv${path}`, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Live TV did not answer.'), { status: res.status });
    return data;
  };
  const send = (path, body, method = 'POST', keepalive = false) => ask(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive });

  window.JarvisLiveTv = {
    props: { watching: Boolean },
    emits: ['watch', 'close'],
    template: `
      <section class="live">
        <div class="dl-header"><h2 class="dl-title">Live TV</h2></div>
        <p v-if="error" class="live-sub" role="alert">{{ error }}</p>
        <p v-else-if="!guide" class="live-sub">Loading…</p>
        <p v-else-if="!guide.now" class="live-sub">Nothing to show yet. Live TV plays the shows in your library, shuffled, all day. The owner chooses which in Settings.</p>
        <template v-else>
          <div class="live-now">
            <img :src="poster(guide.now, 240)" alt="">
            <div class="live-body">
              <span class="live-tag">On now</span>
              <h2>{{ guide.now.show }}</h2>
              <div class="live-sub">{{ numbers(guide.now) }}</div>
              <div class="live-bar"><span :style="{ width: progress + '%' }"></span></div>
              <button v-if="canPlay" class="btn btn-white" @click="$emit('watch')">Watch</button>
              <p v-else class="live-sub">This browser cannot play Live TV. Use Chrome, Edge or Safari.</p>
            </div>
          </div>
          <h3 class="live-heading">Up next</h3>
          <ul class="live-next">
            <template v-for="s in guide.next" :key="s.start"><li>
              <time>{{ clock(s.start) }}</time>
              <img :src="poster(s, 88)" alt="" loading="lazy">
              <span>{{ s.show }}<br><span class="live-sub">{{ numbers(s) }}</span></span>
            </li></template>
          </ul>
        </template>
        <teleport to="body">
          <div v-if="watching" class="live-screen" :class="{ quiet: !banner }" data-layer="6" role="dialog" aria-modal="true" aria-label="Live TV"
               @pointermove="pointed" @pointerdown="pointed">
            <video ref="video" playsinline :poster="nothing" :class="{ shown }" @playing="playing" @waiting="waiting" @pause="outside(true)" @play="outside(false)"
                   @ended="ended" @error="failed" :aria-label="on ? on.show : 'Live TV'"></video>
            <div v-if="ad" class="live-ads">
              <span v-if="ad.card">We'll be right back</span>
              <video ref="adVideo" playsinline :poster="nothing" :class="{ shown: ad.shown }" @playing="ad.shown = true" @ended="nextAd" @error="noAd" aria-label="Ad"></video>
            </div>
            <canvas v-if="tuning" ref="snowBox" class="live-snow" width="256" height="144" aria-hidden="true"></canvas>
            <div class="live-note" v-if="status">
              <span role="status">{{ status }}</span>
              <button v-if="gaveUp" class="btn btn-white" @click="retries = 0; tune(at())">Try again</button>
              <button v-if="blocked" class="btn btn-white" @click="resume">Play</button>
            </div>
            <div v-if="stalled && !tuning" class="live-stall" role="status" aria-label="Loading"></div>
            <div class="live-over top">
              <button class="btn btn-gray btn-sm" @click="$emit('close')">Back</button>
              <span class="live-body"></span>
              <button v-if="canFill" class="btn btn-gray btn-sm" @click="fill">Full screen</button>
              <strong class="live-clock">{{ clock(time) }}</strong>
            </div>
            <div class="live-over guide">
              <div class="live-on" v-if="on">
                <img :src="poster(on, 160)" alt="">
                <div class="live-body">
                  <span class="live-tag" :class="{ late: behind >= lateAfter }">{{ behind >= lateAfter ? span(behind) + ' behind live' : 'Live' }}</span>
                  <h2>{{ on.show }}</h2>
                  <div class="live-sub">{{ numbers(on) }}</div>
                  <p class="live-about">{{ on.about }}</p>
                </div>
              </div>
              <div class="live-line" v-if="on">
                <time>{{ clock(on.start) }}</time>
                <div class="live-track" role="progressbar" aria-label="Where you are in this program" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(share(pos))">
                  <span class="live-done" :style="{ width: share(pos) + '%' }"></span>
                  <template v-for="m in marks" :key="m.left"><i :class="{ past: m.left < share(pos) }" :style="{ left: m.left + '%', width: m.width + '%' }"></i></template>
                  <b :style="{ left: share(pos) + '%' }"></b>
                </div>
                <time>{{ clock(on.end) }}</time>
              </div>
              <div class="live-line live-key"><span class="live-sub">{{ left }}</span></div>
              <div class="live-keys">
                <button class="btn btn-gray" :aria-disabled="pos - first < 1000 ? 'true' : null" @click="jump(-${BACK_S})">Rewind</button>
                <button class="btn btn-white" data-autofocus ref="mainKey" @click="toggle">{{ paused ? 'Play' : 'Pause' }}</button>
                <button class="btn btn-gray" :aria-disabled="behind < lateAfter ? 'true' : null" @click="jump(${FORWARD_S})">Forward</button>
                <button class="btn btn-gray" :aria-disabled="behind < lateAfter ? 'true' : null" @click="live">Go to live</button>
                <button class="btn btn-gray" @click="skip">Skip this {{ on && on.movie ? 'movie' : 'episode' }}</button>
              </div>
              <div class="live-coming" v-if="next.length">
                <strong>Up next</strong>
                <ul><template v-for="s in next.slice(0, 4)" :key="s.start"><li>
                  <time>{{ clock(s.start) }}</time><span>{{ s.show }}</span><small>{{ numbers(s) }}</small>
                </li></template></ul>
              </div>
            </div>
          </div>
        </teleport>
      </section>`,
    setup(props, { emit }) {
      const isTV = Boolean(window.JarvisNav?.isTV);
      const guide = ref(null);
      const error = ref('');
      const time = ref(Date.now());
      const video = ref(null);
      const adVideo = ref(null);
      const snowBox = ref(null);
      const mainKey = ref(null);
      const on = ref(null);
      const next = ref([]);
      const pods = ref([]);
      const status = ref('');
      const banner = ref(false);
      const tuning = ref(false);
      const shown = ref(false);
      const stalled = ref(false);
      const paused = ref(false);
      const blocked = ref(false);
      const gaveUp = ref(false);
      const retries = ref(0);
      /** Where this screen is in the channel, and the earliest it may go back to, in the server's time. */
      const pos = ref(0);
      const first = ref(0);
      /** The ads on the screen now. */
      const ad = ref(null);
      const canPlay = document.createElement('video').canPlayType(HLS) !== '';
      const canFill = document.fullscreenEnabled && !document.documentElement.classList.contains('tv');
      /** The server's clock minus this device's, so a wrong clock does not matter. */
      let ahead = 0;
      let stream = '';
      /** Seconds into the program where the stream begins, and the furthest point reached. */
      let begins = 0;
      let furthest = 0;
      /** The next ads in this program. */
      let nextPod = 0;
      let hiddenAt = 0;
      let pausedAt = 0;
      let aliveAt = 0;
      let ticked = 0;
      /** Goes up on every tune and stop, so an answer that comes late is thrown away. */
      let turn = 0;
      let bannerTimer = 0;
      let retryTimer = 0;
      let stallTimer = 0;
      let fetchTimer = 0;
      let stopSnow = null;
      /** Ads fetched ahead, by id. @type {Map<string, Promise<string>>} */
      const fetched = new Map();

      const now = () => Date.now() + ahead;
      const behind = computed(() => Math.max(0, (time.value - pos.value) / 1000));
      async function load() {
        try {
          const data = await ask('');
          ahead = data.time - Date.now();
          time.value = data.time;
          guide.value = data;
          error.value = '';
        } catch (err) { if (!guide.value) error.value = err.message; }
      }
      const progress = computed(() => {
        const s = guide.value?.now;
        return s ? Math.min(100, Math.max(0, ((time.value - s.start) / (s.end - s.start)) * 100)) : 0;
      });

      /* ---- Channel time ---- */

      const adsBefore = (n) => pods.value.slice(0, n).reduce((sum, p) => sum + p.seconds, 0);
      const share = (ms) => (on.value ? Math.min(100, Math.max(0, ((ms - on.value.start) / (on.value.end - on.value.start)) * 100)) : 0);
      const marks = computed(() => pods.value.map((p, i) => ({ left: share(on.value.start + (p.at + adsBefore(i)) * 1000), width: (p.seconds * 100000) / (on.value.end - on.value.start) })));
      const left = computed(() => {
        if (ad.value) return `Back in ${span(ad.value.seconds - ad.value.into)}`;
        const coming = pods.value.findIndex((p, i) => on.value && on.value.start + (p.at + adsBefore(i)) * 1000 > pos.value);
        if (coming < 0) return '';
        return `Next ads in ${span((on.value.start + (pods.value[coming].at + adsBefore(coming)) * 1000 - pos.value) / 1000)}`;
      });
      function span(seconds) {
        const s = Math.max(0, Math.round(seconds));
        const two = (n) => String(n).padStart(2, '0');
        return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
      }
      /** Where a moment is in this program: in the show, or in which ads. */
      function find(ms) {
        let point = (ms - on.value.start) / 1000;
        for (const [i, p] of pods.value.entries()) {
          if (point < p.at) return { at: point, pod: -1, next: i };
          if (point < p.at + p.seconds) return { at: p.at, pod: i, into: point - p.at };
          point -= p.seconds;
        }
        return { at: point, pod: -1, next: pods.value.length };
      }
      function at() {
        if (!on.value || tuning.value) return pos.value || undefined;
        if (ad.value) return on.value.start + (pods.value[ad.value.pod].at + adsBefore(ad.value.pod) + ad.value.into) * 1000;
        if (!stream) return pos.value;
        return on.value.start + (video.value.currentTime + begins + adsBefore(nextPod)) * 1000;
      }

      /* ---- The stream ---- */

      function release() {
        turn += 1;
        for (const t of [retryTimer, stallTimer, fetchTimer]) clearTimeout(t);
        ad.value = null;
        shown.value = false;
        stalled.value = false;
        if (stream) send('/stop', { id: stream }, 'POST', true).catch(() => undefined);
        stream = '';
        video.value?.removeAttribute('src');
        video.value?.load();
      }
      function quietDown() {
        release();
        for (const url of fetched.values()) url.then(URL.revokeObjectURL, () => undefined);
        fetched.clear();
        tuning.value = false;
      }
      /** Go to a moment of the channel; without one, to what is on now. */
      async function tune(when) {
        release();
        const mine = turn;
        tuning.value = true;
        status.value = '';
        gaveUp.value = false;
        blocked.value = false;
        paused.value = false;
        if (when) pos.value = when;
        try {
          const data = await send('/tune', when ? { at: when } : {});
          if (mine !== turn) { if (data.id) send('/stop', { id: data.id }, 'POST', true).catch(() => undefined); return; }
          ahead = data.time - Date.now();
          time.value = now();
          stream = data.id;
          begins = data.start;
          furthest = data.moment.at;
          on.value = data.now;
          next.value = data.next;
          pods.value = data.pods;
          const m = data.moment;
          const known = pods.value.findIndex((p) => p.at > m.at);
          nextPod = m.pod >= 0 ? m.pod : known < 0 ? pods.value.length : known;
          pos.value = on.value.start + (m.at + adsBefore(nextPod) + m.into) * 1000;
          if (!first.value) first.value = pos.value;
          if (data.src) video.value.src = data.src;
          if (m.pod >= 0) startAds(m.pod, m.into);
          else play();
        } catch (err) { if (mine === turn) again(err.message); }
      }
      function again(message) {
        const when = pos.value;
        retries.value += 1;
        gaveUp.value = retries.value > MAX_RETRIES;
        status.value = gaveUp.value ? message : '';
        tuning.value = true;
        clearTimeout(retryTimer);
        if (gaveUp.value) wake();
        else retryTimer = setTimeout(() => tune(when || undefined), RETRY_MS);
      }
      const failed = () => { if (stream) again('The stream stopped. Try again in a moment.'); };
      function play() {
        blocked.value = false;
        video.value?.play().catch((err) => {
          // Browsers may want a tap before sound; a play() cut short by a new source is no problem.
          if (err.name === 'NotAllowedError') { blocked.value = true; status.value = 'Tap Play to start.'; }
        });
      }
      function playing() {
        clearTimeout(stallTimer);
        stalled.value = false;
        if (ad.value) return;
        shown.value = true;
        tuning.value = false;
        status.value = '';
        retries.value = 0;
        clearTimeout(fetchTimer);
        fetchTimer = setTimeout(fetchAds, FETCH_ADS_AFTER_MS);
      }
      function waiting() {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => { stalled.value = !paused.value && !ad.value; }, STALL_MS);
      }

      /* ---- Ads ---- */

      const adFile = (a) => `/api/livetv/ad/${a.id}`;
      /** One after the other, while the show plays, so that none has to load when its turn comes. */
      async function fetchAds() {
        const mine = turn;
        for (const p of pods.value.slice(nextPod, nextPod + 2)) {
          for (const a of p.ads) {
            if (mine !== turn) return;
            if (!fetched.has(a.id)) fetched.set(a.id, fetch(adFile(a)).then((res) => (res.ok ? res.blob() : Promise.reject(new Error('no ad')))).then(URL.createObjectURL));
            await fetched.get(a.id).catch(() => fetched.delete(a.id));
          }
        }
      }
      /** Says that this screen is still there, and hears where the ads are: they move when the breaks of the show are found. */
      async function alive() {
        const mine = turn;
        const data = await send('/alive', { id: stream, at: Math.round(pos.value) }).catch(() => null);
        if (!data?.now || mine !== turn || ad.value || nextPod > 0 || data.now.start !== on.value.start || data.pods.some((p) => p.at <= video.value.currentTime + begins)) return;
        pods.value = data.pods;
        on.value = { ...on.value, end: data.now.end };
      }
      function startAds(n, into = 0) {
        const pod = pods.value[n];
        nextPod = n;
        ad.value = { pod: n, seconds: pod.seconds, into, queue: [...pod.ads], shown: false, card: false };
        video.value.pause();
        clearTimeout(stallTimer);
        stalled.value = false;
        // In the middle of the ads: skip what has already been shown.
        while (ad.value.queue.length && into >= ad.value.queue[0].seconds) into -= ad.value.queue.shift().seconds;
        nextTick(() => nextAd(into));
      }
      async function nextAd(from) {
        const mine = ad.value;
        const player = adVideo.value;
        if (!mine || !player) return;
        const a = mine.queue.shift();
        mine.shown = false;
        if (!a) { mine.card = true; return; }
        const url = await Promise.race([fetched.get(a.id) || adFile(a), new Promise((resolve) => { setTimeout(resolve, 500, adFile(a)); })]).catch(() => adFile(a));
        if (ad.value !== mine) return;
        player.src = url;
        if (typeof from === 'number' && from) player.currentTime = from;
        player.volume = video.value.volume;
        player.muted = video.value.muted;
        if (!paused.value) player.play().then(() => { tuning.value = false; mine.card = false; }, (err) => { if (err.name !== 'AbortError') noAd(); });
      }
      /** An ad that does not play: a card fills the time until the break is over. */
      function noAd() {
        if (!ad.value || !adVideo.value?.getAttribute('src')) return;
        ad.value.shown = false;
        ad.value.card = true;
        ad.value.queue = [];
        tuning.value = false;
      }
      function endAds() {
        nextPod = ad.value.pod + 1;
        for (const a of pods.value[ad.value.pod].ads) {
          fetched.get(a.id)?.then(URL.revokeObjectURL, () => undefined);
          fetched.delete(a.id);
        }
        ad.value = null;
        if (stream && !video.value.ended) play();
        else tune(on.value.end);
      }
      function ended() {
        if (ad.value) return;
        if (nextPod < pods.value.length) startAds(nextPod);
        else tune(on.value.end);
      }

      /* ---- Pause, back, live, skip ---- */

      function pause() {
        if (tuning.value) return;
        paused.value = true;
        pausedAt = aliveAt = Date.now();
        video.value.pause();
        adVideo.value?.pause();
        wake();
      }
      function resume() {
        const long = Date.now() - pausedAt > ALIVE_FOR_MS;
        paused.value = false;
        wake();
        if (long) tune(pos.value);
        else if (ad.value) {
          if (adVideo.value?.getAttribute('src')) adVideo.value.play().catch(noAd);
        } else play();
      }
      const toggle = () => (paused.value ? resume() : pause());
      /** The TV itself, or a headset, paused or started the show. */
      function outside(stopped) {
        if (ad.value || tuning.value || !stream || document.hidden || video.value.ended || video.value.seeking) return;
        if (stopped && !paused.value) pause();
        else if (!stopped && paused.value) resume();
      }
      function go(target) {
        const ms = Math.min(now(), Math.max(first.value, target));
        const m = on.value && ms >= on.value.start && ms < on.value.end ? find(ms) : null;
        const inside = m && stream && m.at >= begins && m.at > furthest - BEHIND_S && m.at < Math.max(video.value.currentTime + begins, begins) + AHEAD_S;
        if (!inside) { tune(ms); return; }
        const was = paused.value;
        paused.value = false;
        ad.value = null;
        pos.value = ms;
        video.value.currentTime = m.at - begins;
        if (m.pod >= 0) nextTick(() => startAds(m.pod, m.into));
        else { nextPod = m.next; play(); }
        if (was) wake();
      }
      function jump(seconds) {
        wake();
        if (tuning.value || (seconds < 0 && pos.value - first.value < 1000) || (seconds > 0 && behind.value < LIVE_S)) return;
        go(at() + seconds * 1000);
      }
      function live() {
        wake();
        if (behind.value >= LIVE_S && !tuning.value) go(now());
      }
      async function skip() {
        wake();
        if (tuning.value) return;
        const when = pos.value;
        release();
        tuning.value = true;
        try { tune((await send('/skip', { at: when })).at); } catch { tune(when); }
      }

      /* ---- The banner ---- */

      /** Only for something the person did: a stream that stops for a moment must not open it. */
      function wake() {
        banner.value = true;
        clearTimeout(bannerTimer);
        bannerTimer = setTimeout(() => { if (!paused.value && !gaveUp.value) banner.value = false; }, BANNER_MS);
      }
      function pointed(event) {
        if (event.pointerType === 'mouse' && event.type === 'pointermove' && !event.movementX && !event.movementY) return;
        wake();
      }
      const MEDIA = { MediaPlayPause: toggle, MediaPlay: () => paused.value && resume(), MediaPause: () => !paused.value && pause(), MediaRewind: () => jump(-BACK_S), MediaFastForward: () => jump(FORWARD_S), MediaTrackPrevious: () => jump(-BACK_S), MediaTrackNext: skip };
      function pressed(event) {
        if (!props.watching || event.ctrlKey || event.metaKey || event.altKey) return;
        const media = MEDIA[event.key];
        const hidden = !banner.value;
        const ok = event.key === 'Enter' || event.key === ' ';
        if (!media && !ok && !event.key.startsWith('Arrow')) return;
        if (media) media();
        else if (hidden) {
          // The first press opens the banner; OK pauses as well, like the button on a remote.
          mainKey.value?.focus({ preventScroll: true });
          if (ok && !event.repeat && !blocked.value && !gaveUp.value) toggle();
          wake();
        } else { wake(); return; }
        event.preventDefault();
        event.stopImmediatePropagation();
      }

      function back() {
        if (!props.watching) return;
        if (document.hidden) {
          hiddenAt = Date.now();
          if (isTV) { video.value?.pause(); adVideo.value?.pause(); } // another app is on the screen: no sound under it
          return;
        }
        if (Date.now() - hiddenAt > AWAY_MS || !on.value) { retries.value = 0; tune(); }
        else if (paused.value || tuning.value) return;
        else if (ad.value) adVideo.value?.play().catch(noAd);
        else play();
      }
      function fill() {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.querySelector('.live-screen')?.requestFullscreen().catch(() => undefined);
      }

      watch(tuning, async (is) => {
        await nextTick();
        stopSnow?.();
        stopSnow = is && tuning.value && snowBox.value ? snow(snowBox.value) : null;
      });
      watch(() => props.watching, (watching) => {
        if (watching) {
          retries.value = 0;
          first.value = pos.value = 0;
          on.value = null;
          banner.value = false;
          nextTick(tune);
          return;
        }
        if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
        quietDown();
        status.value = '';
        paused.value = false;
        load();
      });
      const player = setInterval(() => {
        const passed = (Date.now() - ticked) / 1000;
        ticked = Date.now();
        if (!props.watching || !on.value || tuning.value && !ad.value) return;
        if (stream && Date.now() - aliveAt > ALIVE_MS && (!paused.value || Date.now() - pausedAt < ALIVE_FOR_MS)) {
          aliveAt = Date.now();
          alive();
        }
        if (paused.value) return;
        if (ad.value) {
          if (isTV && document.hidden) return;
          ad.value.into += Math.min(passed, 2);
          pos.value = at();
          if (ad.value.into >= ad.value.seconds) endAds();
          return;
        }
        if (!stream || video.value.seeking) return;
        const point = video.value.currentTime + begins;
        furthest = Math.max(furthest, point);
        pos.value = at();
        if (nextPod < pods.value.length && point >= pods.value[nextPod].at) startAds(nextPod);
        else if (pos.value >= on.value.end + 1000) tune(on.value.end); // somebody skipped the rest of it
      }, TICK_MS);
      const tick = setInterval(() => {
        time.value = now();
        if (!props.watching && !document.hidden && guide.value?.now && time.value >= guide.value.now.end) load();
      }, 500);
      const refresh = setInterval(() => { if (!document.hidden && !props.watching) load(); }, 60000);
      onMounted(() => {
        load();
        document.addEventListener('visibilitychange', back);
        window.addEventListener('keydown', pressed, true);
        window.addEventListener('pagehide', quietDown);
      });
      onBeforeUnmount(() => {
        quietDown();
        stopSnow?.();
        for (const t of [player, tick, refresh]) clearInterval(t);
        clearTimeout(bannerTimer);
        document.removeEventListener('visibilitychange', back);
        window.removeEventListener('keydown', pressed, true);
        window.removeEventListener('pagehide', quietDown);
        if (props.watching) emit('close');
      });

      return {
        guide, error, progress, video, adVideo, snowBox, mainKey, on, next, status, banner, tuning, shown, stalled, paused, blocked, gaveUp, retries, canPlay, canFill,
        ad, pos, first, behind, marks, left, time, nothing: NOTHING, lateAfter: LIVE_S,
        at, share, span, tune, playing, waiting, outside, ended, failed, nextAd, noAd, toggle, resume, jump, live, skip, pointed, fill,
        poster: (s, w) => `/api/plex/thumb?w=${w}&path=${encodeURIComponent(s.thumb)}`,
        numbers: (s) => (s.movie ? ['Movie', s.title].filter(Boolean).join(' · ') : `Season ${s.season}, episode ${s.episode}${s.title ? ` · ${s.title}` : ''}`),
        clock: (ms) => new Date(ms - ahead).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      };
    },
  };

  /* ---- Settings > Live TV ---- */

  /** @param {HTMLElement} root */
  window.JarvisLiveTvSettings = async function (root) {
    if (!root) return;
    let data;
    let problem = '';
    /** Changes are sent one after the other, each with everything, so a slow one never undoes a later one. */
    let sending = Promise.resolve();
    const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, textContent: text ?? '' });

    function change(what) {
      Object.assign(data.settings, what);
      const all = { ...data.settings };
      problem = '';
      draw();
      sending = sending.then(() => send('/settings', all, 'PUT')).then(() => undefined, (err) => { problem = `${err.message} It was not saved.`; draw(); });
    }
    /** @param {string} id finds the button again after a redraw */
    function toggle(id, name, note, isOn, off, press) {
      const b = make('button', 'toggle-row');
      b.type = 'button';
      b.dataset.id = id;
      b.setAttribute('role', 'switch');
      b.setAttribute('aria-checked', String(isOn));
      if (off) b.setAttribute('aria-disabled', 'true'); // it keeps the focus, which a disabled button loses on a TV
      const text = make('span', '', name);
      if (note) text.append(make('small', '', note));
      b.append(text, make('span', `switch${isOn ? ' on' : ''}`));
      b.onclick = () => { if (!off) press(); };
      return b;
    }
    const flip = (list, id) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
    const box = (title, ...rows) => {
      const section = make('div', 'appearance-section');
      if (title) section.append(make('div', 'appearance-label', title));
      section.append(...rows.filter(Boolean));
      return section;
    };
    function perDay(s) {
      const row = make('div', 'toggle-row live-count');
      if (!s.movies) row.setAttribute('aria-disabled', 'true');
      const buttons = [['less', '−', -1], ['more', '+', 1]].map(([id, sign, by]) => {
        const b = make('button', 'btn btn-ghost btn-sm', sign);
        b.type = 'button';
        b.dataset.id = id;
        b.setAttribute('aria-label', by > 0 ? 'More movies a day' : 'Fewer movies a day');
        const to = s.moviesPerDay + by;
        const off = !s.movies || to < 1 || to > 12;
        if (off) b.setAttribute('aria-disabled', 'true');
        b.onclick = () => { if (!off) change({ moviesPerDay: to }); };
        return b;
      });
      const seg = make('span', 'live-step');
      seg.append(buttons[0], make('strong', '', String(s.moviesPerDay)), buttons[1]);
      row.append(make('span', '', 'Movies a day, at most'), seg);
      return row;
    }
    function titles(movie) {
      const s = data.settings;
      const list = data.titles.filter((t) => t.movie === movie);
      if (!list.length) return [make('div', 'panel-sub', movie ? 'No movies in the library.' : 'No shows in the library.')];
      const off = movie && !s.movies;
      const ids = list.map((t) => t.id);
      const every = ids.every((id) => !s.off.includes(id));
      const others = s.off.filter((id) => !ids.includes(id));
      return [
        toggle(`all-${movie}`, movie ? 'All movies' : 'All shows', '', every, off, () => change({ off: every ? [...others, ...ids] : others })),
        ...list.map((t) => toggle(t.id, t.name, movie ? '' : `${t.count} episode${t.count === 1 ? '' : 's'}`, !s.off.includes(t.id), off, () => change({ off: flip(s.off, t.id) }))),
      ];
    }
    function draw() {
      const s = data.settings;
      const focused = root.contains(document.activeElement) ? document.activeElement.dataset.id : '';
      const scroller = root.closest('.notif-list');
      const top = scroller?.scrollTop;
      const none = data.titles.every((t) => s.off.includes(t.id) || (t.movie && !s.movies));
      root.replaceChildren(...[
        problem ? Object.assign(make('div', 'panel-sub live-bad', problem), { role: 'alert' }) : null,
        none ? make('div', 'panel-sub live-bad', 'Nothing is chosen, so the channel has nothing to show.') : null,
        box('Ads',
          toggle('ads', 'Show ads', 'Made-up commercials where the show once had its breaks', s.ads, false, () => change({ ads: !s.ads })),
          ...data.kinds.map((k) => toggle(`kind-${k.name}`, k.name, `${k.count} ad${k.count === 1 ? '' : 's'}`, !s.adsOff.includes(k.name), !s.ads, () => change({ adsOff: flip(s.adsOff, k.name) }))),
          data.kinds.length ? null : make('div', 'panel-sub', 'There are no ads on this computer yet.')),
        box('Movies', toggle('movies', 'Show movies too', 'Between the shows, spread over the day', s.movies, false, () => change({ movies: !s.movies })), perDay(s)),
        box('Shows on the channel', ...titles(false)),
        box('Movies on the channel', ...titles(true)),
      ].filter(Boolean));
      if (focused) [...root.querySelectorAll('button')].find((b) => b.dataset.id === focused)?.focus({ preventScroll: true });
      if (scroller) scroller.scrollTop = top;
    }
    root.replaceChildren(make('div', 'panel-sub', 'Loading…'));
    try { data = await ask('/settings'); } catch (err) {
      root.replaceChildren(Object.assign(make('div', 'panel-sub', err.message), { role: 'alert' }));
      return;
    }
    draw();
    if (window.JarvisNav?.isTV) root.querySelector('button')?.focus({ preventScroll: true });
  };
})();
