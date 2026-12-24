/**
 * The Live TV tab and its player. Loaded by app.js the first time the tab is
 * opened, so the home screen does not carry it.
 *
 * There is no pause: this is a channel. A player that falls behind, after a
 * phone was locked for example, jumps back to what is on now.
 *
 * Ads play in a second video over the first, which waits, already loaded, so
 * the show is back at once. If an ad does not play, a card fills its time.
 */
(function () {
  const { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
  const HLS = 'application/vnd.apple.mpegurl';
  const QUIET_AFTER_MS = 4000;
  /** Away longer than this, the player starts again at what is on now. */
  const AWAY_MS = 20000;
  const RETRY_MS = 3000;
  const MAX_RETRIES = 3;

  window.JarvisLiveTv = {
    props: { watching: Boolean },
    emits: ['watch', 'close'],
    template: `
      <section class="live">
        <div class="dl-header"><h2 class="dl-title">Live TV</h2></div>
        <p v-if="error" class="live-sub" role="alert">{{ error }}</p>
        <p v-else-if="!guide" class="live-sub">Loading…</p>
        <p v-else-if="!guide.now" class="live-sub">Nothing to show yet. Live TV plays the shows in your library, shuffled, all day.</p>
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
          <div v-if="watching" class="live-screen" :class="{ quiet }" data-layer="6" role="dialog" aria-modal="true" aria-label="Live TV"
               @pointermove="wake" @pointerdown="wake" @focusin="wake">
            <video ref="video" playsinline @playing="playing" @waiting="status = pod ? '' : 'Loading…'"
                   @timeupdate="checkBreak" @ended="ended" @error="failed" :aria-label="on ? on.show : 'Live TV'"></video>
            <div v-if="pod" class="live-ads">
              <span>We'll be right back</span>
              <video ref="adVideo" playsinline @ended="nextAd" @error="nextAd" aria-label="Ad"></video>
            </div>
            <div class="live-note" v-if="status">
              <span role="status">{{ status }}</span>
              <button v-if="gaveUp" class="btn btn-white" @click="retries = 0; tune()">Try again</button>
              <button v-if="blocked" class="btn btn-white" @click="play">Play</button>
            </div>
            <div class="live-over top">
              <button class="btn btn-gray btn-sm" data-autofocus @click="$emit('close')">Back</button>
              <div class="live-body" v-if="on"><strong>{{ on.show }}</strong><div class="live-sub">{{ numbers(on) }}</div></div>
              <button v-if="canFill" class="btn btn-gray btn-sm" @click="fill">Full screen</button>
            </div>
          </div>
        </teleport>
      </section>`,
    setup(props, { emit }) {
      const guide = ref(null);
      const error = ref('');
      const time = ref(Date.now());
      const video = ref(null);
      const on = ref(null);
      const status = ref('');
      const quiet = ref(false);
      const blocked = ref(false);
      const gaveUp = ref(false);
      const retries = ref(0);
      const canPlay = document.createElement('video').canPlayType(HLS) !== '';
      const canFill = document.fullscreenEnabled && !document.documentElement.classList.contains('tv');
      /** The server's clock minus this device's, so a wrong clock does not matter. */
      let ahead = 0;
      let stream = '';
      let hiddenAt = 0;
      /** Seconds into the episode where the stream begins. */
      let begins = 0;
      const pod = ref(null);
      const adVideo = ref(null);
      let pods = [];
      let adTimer = 0;
      /** Goes up on every tune and stop, so an answer that comes late is thrown away. */
      let turn = 0;
      let quietTimer = 0;
      let retryTimer = 0;

      const send = async (path, body, keepalive = false) => {
        const res = await fetch(`/api/livetv/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Live TV did not start.');
        return data;
      };
      async function load() {
        try {
          const res = await fetch('/api/livetv');
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Live TV cannot be loaded.');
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

      function release() {
        turn += 1;
        clearTimeout(retryTimer);
        clearTimeout(adTimer);
        pod.value = null;
        if (stream) send('stop', { id: stream }, true).catch(() => undefined);
        stream = '';
        video.value?.removeAttribute('src');
        video.value?.load();
      }
      async function tune() {
        release();
        const mine = turn;
        status.value = 'Loading…';
        gaveUp.value = false;
        try {
          const data = await send('tune', {});
          if (mine !== turn) { send('stop', { id: data.id }, true).catch(() => undefined); return; }
          ahead = data.time - Date.now();
          stream = data.id;
          begins = data.start;
          on.value = data.now;
          // Breaks before this moment are over.
          pods = data.pods.filter((p, i) => p.at > data.moment.at || i === data.moment.pod);
          if (data.src) video.value.src = data.src;
          if (data.moment.pod >= 0) startAds(pods.shift(), data.moment.into);
          else play();
          load();
        } catch (err) { if (mine === turn) again(err.message); }
      }
      function again(message) {
        retries.value += 1;
        gaveUp.value = retries.value > MAX_RETRIES;
        status.value = gaveUp.value ? message : 'Loading…';
        if (!gaveUp.value) retryTimer = setTimeout(tune, RETRY_MS);
      }
      function startAds(next, into = 0) {
        video.value.pause();
        status.value = '';
        clearTimeout(adTimer);
        adTimer = setTimeout(endAds, (next.seconds - into) * 1000);
        // Tuned in halfway: skip what has already been shown.
        const queue = [...next.ads];
        while (queue.length && into >= queue[0].seconds) into -= queue.shift().seconds;
        pod.value = { queue };
        nextTick(() => nextAd(into));
      }
      function nextAd(from) {
        const player = adVideo.value;
        if (!pod.value || !player) return;
        const ad = pod.value.queue.shift();
        player.classList.toggle('done', !ad);
        if (!ad) return;
        player.src = `/api/livetv/ad/${ad.id}`;
        if (typeof from === 'number') player.currentTime = from;
        player.volume = video.value.volume;
        player.muted = video.value.muted;
        player.play().catch(() => player.classList.add('done')); // the card stays until the break is over
      }
      function endAds() {
        pod.value = null;
        if (stream && !video.value.ended) play();
        else tune();
      }
      function checkBreak() {
        if (!pod.value && pods.length && video.value.currentTime + begins >= pods[0].at) startAds(pods.shift());
      }
      function ended() {
        if (pod.value) return;
        if (pods.length) startAds(pods.shift());
        else tune();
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
        status.value = '';
        retries.value = 0;
        wake();
      }
      function back() {
        if (!props.watching) return;
        if (document.hidden) {
          hiddenAt = Date.now();
          if (window.JarvisNav?.isTV) video.value?.pause(); // another app is on the screen: no sound under it
        }
        else if (Date.now() - hiddenAt > AWAY_MS || !on.value) { retries.value = 0; tune(); }
        else if (!pod.value) play();
      }
      function wake() {
        quiet.value = false;
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => { quiet.value = !status.value; }, QUIET_AFTER_MS);
      }
      function fill() {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.querySelector('.live-screen')?.requestFullscreen().catch(() => undefined);
      }

      watch(() => props.watching, (watching) => {
        if (watching) { retries.value = 0; wake(); nextTick(tune); return; }
        if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
        release();
        status.value = '';
        load();
      });
      const tick = setInterval(() => {
        time.value = Date.now() + ahead;
        if (!document.hidden && guide.value?.now && time.value >= guide.value.now.end) load();
      }, 1000);
      const refresh = setInterval(() => { if (!document.hidden) load(); }, 60000);
      onMounted(() => {
        load();
        document.addEventListener('visibilitychange', back);
        window.addEventListener('keydown', wake);
        window.addEventListener('pagehide', release);
      });
      onBeforeUnmount(() => {
        release();
        clearInterval(tick);
        clearInterval(refresh);
        clearTimeout(quietTimer);
        document.removeEventListener('visibilitychange', back);
        window.removeEventListener('keydown', wake);
        window.removeEventListener('pagehide', release);
        if (props.watching) emit('close');
      });

      return {
        guide, error, progress, video, on, status, quiet, blocked, gaveUp, retries, canPlay, canFill, pod, adVideo,
        checkBreak, ended, nextAd, tune, playing, failed, play, wake, fill,
        poster: (s, w) => `/api/plex/thumb?w=${w}&path=${encodeURIComponent(s.thumb)}`,
        numbers: (s) => `Season ${s.season}, episode ${s.episode}${s.title ? ` · ${s.title}` : ''}`,
        clock: (ms) => new Date(ms - ahead).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      };
    },
  };
})();
