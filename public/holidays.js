/**
 * Holiday episodes: the question, a holiday's page (also for one show), and the
 * setting. Loaded by app.js the first time one of them is shown, so the home
 * screen does not carry it.
 */
(function () {
  const { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
  const SCAN_POLL_MS = 3000;
  const PLAN_POLL_MS = 2000;
  const GB = 1024 ** 3;

  const call = async (path, method = 'GET', body) => {
    const res = await fetch(`/api${path}`, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'That did not work');
    return data;
  };

  const idOf = (show, e) => `${show.tmdbId}.${e.season}.${e.episode}`;
  const code = (e) => `S${e.season} E${e.episode}`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  // Added since the site was opened: still downloading, so not to be ticked again.
  const added = new Set();

  window.JarvisHolidays = {
    props: {
      mode: { type: String, required: true }, // 'ask', 'page' or 'settings'
      status: { type: Object, default: null },
      question: { type: Object, default: null }, // what 'ask' asks
      holiday: { type: String, default: '' },
      show: { type: Number, default: 0 },
      auto: Boolean,
      can: { type: Object, required: true },
      computers: { type: Array, default: () => [] },
      downloadTo: { type: String, default: 'this' },
    },
    emits: ['close', 'go', 'play', 'toast', 'changed'],
    template: `
      <div v-if="mode === 'settings'" class="holiday-settings">
        <button class="toggle-row" role="switch" :aria-checked="setting.off ? 'false' : 'true'" @click="save({ off: !setting.off })">
          <span>Holiday episodes<small>Asks a week before a holiday and on the day. Only your own setting.</small></span>
          <span class="switch" :class="{ on: !setting.off }" aria-hidden="true"></span>
        </button>
        <template v-if="!setting.off">
          <template v-for="h in (status ? status.settings.holidays : [])" :key="h.id">
            <button class="toggle-row" role="switch" :aria-checked="setting.offHolidays.includes(h.id) ? 'false' : 'true'" @click="flip(h.id)">
              <span>{{ h.name }}</span>
              <span class="switch" :class="{ on: !setting.offHolidays.includes(h.id) }" aria-hidden="true"></span>
            </button>
          </template>
        </template>
      </div>

      <div v-else-if="mode === 'ask'" class="confirm-backdrop" data-layer="5" @click.self="$emit('close')">
        <div class="confirm-box holiday-ask" role="dialog" aria-modal="true" aria-labelledby="holiday-ask-title">
          <h3 class="confirm-title" id="holiday-ask-title">{{ askTitle }}</h3>
          <p class="confirm-text">{{ askText }}</p>
          <div class="holiday-actions" v-if="question.phase === 'before'">
            <button class="btn btn-white" data-autofocus @click="$emit('go', { auto: true })">{{ can.download ? 'Add all' : 'Ask for all' }}</button>
            <button class="btn btn-gray" @click="$emit('go', {})">Choose</button>
            <button class="btn btn-ghost" @click="$emit('close')">Not now</button>
          </div>
          <div class="holiday-actions" v-else>
            <button v-if="question.have" class="btn btn-white" data-autofocus @click="$emit('go', {})">Watch</button>
            <button v-if="question.missing" class="btn" :class="question.have ? 'btn-gray' : 'btn-white'" :data-autofocus="question.have ? null : ''"
              @click="$emit('go', { auto: true })">{{ can.download ? 'Add the missing ones' : 'Ask for the missing ones' }}</button>
            <button class="btn btn-ghost" @click="$emit('close')">Not now</button>
          </div>
        </div>
      </div>

      <div v-else class="notif-backdrop holiday-backdrop" data-layer="5" @click.self="$emit('close')">
        <section class="notif-panel holiday-panel" role="dialog" aria-modal="true" aria-labelledby="holiday-title">
          <div class="notif-head">
            <div>
              <h3 class="notif-title" id="holiday-title">{{ name }} episodes</h3>
              <div class="panel-sub" v-if="scanning">Looking through your shows… {{ scanning }} to go</div>
            </div>
            <button class="btn btn-ghost btn-sm" data-autofocus @click="$emit('close')">Done</button>
          </div>
          <div class="notif-list holiday-list">
            <div class="holiday-chips" v-if="!show && others.length">
              <template v-for="s in others" :key="s.id">
                <button class="btn btn-ghost btn-xs" @click="$emit('go', { holiday: s.id })">{{ s.name }}</button>
              </template>
            </div>
            <p class="panel-sub" v-if="error" role="alert">{{ error }}</p>
            <p class="panel-sub" v-else-if="!loaded">Loading…</p>
            <p class="panel-sub" v-else-if="!shows.length && !scanning">No {{ name }} episodes in the shows you watch.</p>

            <div class="holiday-plan" v-if="plan" role="status">
              <p v-if="plan.state === 'searching'"><span class="spinner-sm"></span> Finding downloads… {{ plan.done }} of {{ plan.total }}</p>
              <template v-else-if="plan.state === 'ready'">
                <p v-if="plan.downloads">About {{ size(plan.bytes) }} for {{ plan.found }} of {{ plural(plan.episodes, 'episode') }}.<template v-if="free !== null">{{ ' ' + size(free) + ' free.' }}</template> {{ plan.message }}</p>
                <p v-else>Nothing found to download. {{ plan.message }}</p>
                <div class="holiday-actions">
                  <button v-if="plan.downloads" ref="confirmButton" class="btn btn-white btn-sm" @click="add">Add {{ plural(plan.downloads, 'download') }}</button>
                  <button class="btn btn-ghost btn-sm" @click="dropPlan">Cancel</button>
                </div>
              </template>
              <p v-else-if="plan.state === 'adding'"><span class="spinner-sm"></span> Adding… {{ plan.done }} of {{ plan.total }}</p>
              <p v-else>{{ plan.message }}</p>
            </div>

            <div class="holiday-actions" v-if="chosen.length && (!plan || plan.state === 'done')">
              <button v-if="can.download" class="btn btn-white btn-sm" @click="makePlan" :disabled="busy">Add {{ plural(chosen.length, 'episode') }}</button>
              <button v-else class="btn btn-white btn-sm" @click="request" :disabled="busy">Ask for {{ plural(chosen.length, 'episode') }}</button>
            </div>

            <template v-for="s in shows" :key="s.tmdbId">
              <section class="holiday-show-block">
                <div class="holiday-show-head">
                  <h4>{{ s.title }}</h4>
                  <button v-if="missingOf(s).length" class="btn btn-ghost btn-xs" role="checkbox" :aria-checked="allTicked(s) ? 'true' : 'false'"
                    :aria-label="'All missing episodes of ' + s.title" @click="tickShow(s)">{{ allTicked(s) ? '\u2713 All' : 'All' }}</button>
                </div>
                <ul class="holiday-eps">
                  <template v-for="e in s.episodes" :key="idOf(s, e)">
                    <li class="holiday-ep">
                      <button v-if="!e.key" class="holiday-tick" role="checkbox" :aria-checked="ticked.has(idOf(s, e)) ? 'true' : 'false'"
                        :aria-label="'Add ' + s.title + ' ' + code(e) + ' ' + e.name" @click="tick(idOf(s, e))">{{ ticked.has(idOf(s, e)) ? '\u2713' : '' }}</button>
                      <span v-else class="holiday-tick there" aria-hidden="true"></span>
                      <img v-if="e.still_path" :src="'/api/img/backdrop' + e.still_path" alt="" loading="lazy">
                      <span v-else class="holiday-blank" aria-hidden="true"></span>
                      <span class="holiday-text">
                        <strong>{{ code(e) }} · {{ e.name }}</strong>
                        <small>{{ e.key ? 'In your library' : 'Not in your library' }}<template v-if="!e.sure"> · Likely: named only in the description</template><template v-if="e.byHand"> · Added by hand</template></small>
                      </span>
                      <button v-if="e.key" class="btn btn-white btn-xs" :aria-label="'Play ' + s.title + ' ' + code(e)" @click="$emit('play', e.key)">Play</button>
                      <button v-if="can.manage" class="btn btn-ghost btn-xs" :aria-label="code(e) + ' is not a ' + name + ' episode'" @click="correct(s, e, false)">Not one</button>
                    </li>
                  </template>
                </ul>
                <div class="holiday-removed" v-if="can.manage && s.removed.length">
                  <template v-for="e in s.removed" :key="'r' + idOf(s, e)">
                    <button class="btn btn-ghost btn-xs" @click="correct(s, e, true)">Put back {{ code(e) }} {{ e.name }}</button>
                  </template>
                </div>
              </section>
            </template>

            <div class="holiday-hand" v-if="can.manage && show && shows[0]?.seasons?.length">
              <span class="panel-sub">Add an episode by hand:</span>
              <select aria-label="Season" v-model="hand.season" @change="loadSeason">
                <option value="">Season</option>
                <option v-for="n in shows[0].seasons" :key="n" :value="n">{{ n ? 'Season ' + n : 'Specials' }}</option>
              </select>
              <select aria-label="Episode" v-model="hand.episode" :disabled="!hand.list.length">
                <option value="">Episode</option>
                <option v-for="e in hand.list" :key="e.episode" :value="e.episode">{{ e.episode }} · {{ e.name }}</option>
              </select>
              <button class="btn btn-gray btn-sm" :disabled="hand.episode === ''" @click="addByHand">Add to {{ name }}</button>
            </div>
          </div>
        </section>
      </div>`,
    setup(props, { emit }) {
      const shows = ref([]);
      const name = ref('');
      const scanning = ref(0);
      const loaded = ref(false);
      const error = ref('');
      const busy = ref(false);
      const plan = ref(null);
      const free = ref(null);
      const confirmButton = ref(null);
      const ticked = reactive(new Set());
      const seen = new Set();
      const hand = reactive({ season: '', episode: '', list: [] });
      let autoPlan = props.auto;
      let scanTimer = 0;
      let planTimer = 0;
      let gone = false;

      const askTitle = computed(() => {
        const q = props.question || {};
        if (q.phase === 'day') return `It is ${q.name} today.`;
        const when = q.daysUntil === 1 ? 'tomorrow' : q.daysUntil === 7 ? 'next week' : `in ${q.daysUntil} days`;
        return `${q.name} is ${when}.`;
      });
      const askText = computed(() => {
        const q = props.question || {};
        if (q.phase === 'before') return `${props.can.download ? 'Add' : 'Ask for'} the ${q.name} episodes of the shows you watch? ${plural(q.missing, 'episode')} missing.`;
        const have = q.have ? `${plural(q.have, `${q.name} episode`)} of your shows ${q.have === 1 ? 'is' : 'are'} ready to watch.` : '';
        const missing = q.missing ? `${q.missing} ${q.have ? 'more ' : `${q.name} episodes `}can be ${props.can.download ? 'added' : 'asked for'}.` : '';
        return `${have} ${missing}`.trim();
      });

      // The setting is shown as chosen at once, and saved behind that.
      const setting = reactive({ off: false, offHolidays: [] });
      watch(() => props.status, (s) => { if (s) Object.assign(setting, { off: s.settings.off, offHolidays: [...s.settings.offHolidays] }); }, { immediate: true });
      async function save(change) {
        Object.assign(setting, change);
        try {
          await call('/holidays/settings', 'PUT', { off: setting.off, offHolidays: [...setting.offHolidays] });
        } catch (err) {
          emit('toast', err.message);
        }
        emit('changed');
      }
      const flip = (id) => save({ offHolidays: setting.offHolidays.includes(id) ? setting.offHolidays.filter((h) => h !== id) : [...setting.offHolidays, id] });

      const others = computed(() => (props.status?.active || []).filter((s) => s.id !== props.holiday));
      const missingOf = (s) => s.episodes.filter((e) => !e.key);
      const chosen = computed(() => shows.value.flatMap((s) => missingOf(s).filter((e) => ticked.has(idOf(s, e)))
        .map((e) => ({ tmdbId: s.tmdbId, season: e.season, episode: e.episode }))));
      const allTicked = (s) => missingOf(s).every((e) => ticked.has(idOf(s, e)));
      const tick = (id) => { if (!ticked.delete(id)) ticked.add(id); };
      function tickShow(s) {
        const on = !allTicked(s);
        for (const e of missingOf(s)) { if (on) ticked.add(idOf(s, e)); else ticked.delete(idOf(s, e)); }
      }

      function focusLayer() {
        if (!JarvisNav.isTV && !autoPlan) return;
        nextTick(() => { if (!document.activeElement?.closest('[data-layer="5"]')) JarvisNav.focusFirst(); });
      }

      async function load() {
        clearTimeout(scanTimer);
        try {
          const data = await call(`/holidays/${props.holiday}/episodes${props.show ? `?show=${props.show}` : ''}`);
          if (gone) return;
          shows.value = data.shows;
          name.value = data.name;
          scanning.value = data.scanning;
          error.value = '';
          // Sure ones start ticked; likely ones are only shown.
          for (const s of data.shows) {
            for (const e of s.episodes) {
              if (!seen.has(idOf(s, e)) && !added.has(idOf(s, e)) && e.sure && !e.key) ticked.add(idOf(s, e));
              seen.add(idOf(s, e));
            }
          }
          loaded.value = true;
          focusLayer();
          if (data.scanning) scanTimer = setTimeout(load, SCAN_POLL_MS);
          else if (autoPlan) {
            autoPlan = false;
            if (chosen.value.length) (props.can.download ? makePlan : request)();
          }
        } catch (err) {
          error.value = err.message;
          loaded.value = true;
        }
      }

      const size = (bytes) => (bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);

      async function loadFree() {
        const other = props.computers.find((c) => c.id === props.downloadTo && props.downloadTo !== 'this');
        const gb = other ? other.freeGB : (await call('/disk').catch(() => null))?.freeGB;
        free.value = gb === undefined || gb === null ? null : Number(gb) * GB;
      }

      async function followPlan(id) {
        clearTimeout(planTimer);
        try {
          const next = await call(`/holidays/plan/${id}`);
          if (plan.value?.id !== id) return;
          const was = plan.value.state;
          plan.value = next;
          if (next.state === 'searching' || next.state === 'adding') planTimer = setTimeout(() => followPlan(id), PLAN_POLL_MS);
          else if (next.state === 'ready' && was !== 'ready') nextTick(() => confirmButton.value?.focus());
          else if (next.state === 'done') {
            for (const key of next.ids.filter((x) => !next.added.includes(x))) { added.delete(key); ticked.add(key); }
            if (!gone) load();
          }
        } catch (err) {
          plan.value = null;
          emit('toast', err.message);
        }
      }

      async function makePlan() {
        busy.value = true;
        try {
          loadFree();
          plan.value = await call(`/holidays/${props.holiday}/plan`, 'POST', { episodes: chosen.value });
          followPlan(plan.value.id);
        } catch (err) {
          emit('toast', err.message);
        } finally {
          busy.value = false;
        }
      }

      async function add() {
        const { id } = plan.value;
        try {
          plan.value = await call(`/holidays/plan/${id}/add`, 'POST', { computer: props.downloadTo });
          for (const key of plan.value.ids) { added.add(key); ticked.delete(key); }
          followPlan(id);
        } catch (err) {
          emit('toast', err.message);
        }
      }

      function dropPlan() {
        const id = plan.value?.id;
        plan.value = null;
        clearTimeout(planTimer);
        if (id) call(`/holidays/plan/${id}`, 'DELETE').catch(() => {});
      }

      // A member asks for the shows, as for any title.
      async function request() {
        busy.value = true;
        const wanted = new Set(chosen.value.map((e) => e.tmdbId));
        const statuses = [];
        try {
          for (const s of shows.value.filter((x) => wanted.has(x.tmdbId))) {
            const answer = await call(`/requests/tv/${s.tmdbId}`, 'PUT', { title: s.title, poster_path: s.poster_path, year: String(s.year || ''), holiday: props.holiday });
            statuses.push(answer.request.status);
          }
          const decided = statuses.filter((status) => status !== 'pending');
          if (!decided.length) emit('toast', 'Asked. You will get a notice when it is decided.');
          else if (decided.length < statuses.length) emit('toast', 'Asked. Some were already decided.');
          else emit('toast', `Already ${[...new Set(decided)].join(' or ')}.`);
          emit('changed');
        } catch (err) {
          emit('toast', err.message);
        } finally {
          busy.value = false;
        }
      }

      async function correct(s, e, is) {
        if (plan.value?.state === 'ready') dropPlan(); // it may hold the episode
        try {
          await call(`/holidays/${props.holiday}/episodes/${s.tmdbId}/${e.season}/${e.episode}`, 'PUT', { holiday: is });
          ticked.delete(idOf(s, e));
          seen.delete(idOf(s, e));
          await load();
          emit('changed');
        } catch (err) {
          emit('toast', err.message);
        }
      }

      async function loadSeason() {
        hand.episode = '';
        hand.list = [];
        if (hand.season === '') return;
        try {
          hand.list = (await call(`/holidays/shows/${props.show}/season/${hand.season}`)).episodes;
        } catch (err) {
          emit('toast', err.message);
        }
      }
      async function addByHand() {
        await correct(shows.value[0], { season: hand.season, episode: hand.episode }, true);
        hand.episode = '';
      }

      onMounted(() => {
        if (props.mode === 'page') load();
        if (props.mode !== 'settings') nextTick(() => { if (JarvisNav.isTV) JarvisNav.focusFirst(); });
      });
      onBeforeUnmount(() => {
        gone = true;
        clearTimeout(scanTimer);
        // One that is being added goes on, and is followed to see what it added; a search nobody waits for stops.
        if (plan.value && plan.value.state !== 'adding' && plan.value.state !== 'done') dropPlan();
      });

      return {
        shows, name, scanning, loaded, error, busy, plan, free, confirmButton, ticked, hand, askTitle, askText,
        setting, save, flip, others, missingOf, chosen, allTicked, tick, tickShow, idOf, code, plural, size, makePlan, add, dropPlan, request, correct, loadSeason, addByHand,
      };
    },
  };
}());
