'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlexEvents } = require('../src/plexEvents');
const { createRequest } = require('../src/http');

const tick = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Plex stand-in whose event stream the test writes to. */
function fakePlex() {
  /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
  let controller = null;
  let opened = 0;
  const encoder = new TextEncoder();
  return {
    opened: () => opened,
    /** @param {string} event @param {unknown} data */
    send(event, data) {
      controller?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    end() {
      controller?.close();
      controller = null;
    },
    plex: {
      raw: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
        assert.match(endpoint, /^\/:\/eventsource\/notifications\?filters=/);
        assert.equal(options.stream, true);
        opened += 1;
        const body = new ReadableStream({
          start(c) { controller = c; },
        });
        options.signal?.addEventListener('abort', () => { try { controller?.error(new Error('aborted')); } catch { /* closed */ } });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      },
    },
  };
}

test('plex events: library and Continue Watching changes drop the caches once a burst settles', async (t) => {
  const fake = fakePlex();
  let library = 0;
  let home = 0;
  const events = createPlexEvents({
    plex: fake.plex,
    onLibraryChange: () => { library += 1; },
    onHomeChange: () => { home += 1; },
    timing: { settleMs: 20, firstRetryMs: 10 },
  });
  t.after(() => events.stop());
  events.start();
  await tick(10);
  assert.equal(events.connected(), true);
  assert.deepEqual([library, home], [1, 1], 'connecting starts from fresh answers');

  fake.send('ping', {});
  fake.send('playing', { PlaySessionStateNotification: [{ state: 'playing' }] });
  await tick(40);
  assert.deepEqual([library, home], [1, 1], 'pings and ongoing playback change nothing');

  for (let i = 0; i < 5; i++) fake.send('timeline', { TimelineEntry: [{ state: 5 }] });
  await tick(40);
  assert.deepEqual([library, home], [2, 2], 'five timeline events, one rebuild; Recently Added moves too');

  fake.send('playing', { PlaySessionStateNotification: [{ state: 'stopped' }] });
  await tick(40);
  assert.deepEqual([library, home], [2, 3]);

  fake.send('activity', { Activity: { event: 'ended', type: 'library.update.section' } });
  await tick(40);
  assert.equal(library, 3);
});

test('plex events: a lost stream drops the long-kept caches and reconnects', async (t) => {
  const fake = fakePlex();
  let library = 0;
  const events = createPlexEvents({
    plex: fake.plex,
    onLibraryChange: () => { library += 1; },
    onHomeChange: () => undefined,
    timing: { settleMs: 5, firstRetryMs: 10 },
  });
  t.after(() => events.stop());
  events.start();
  await tick(10);
  fake.end();
  await tick(5);
  assert.equal(events.connected(), false);
  assert.equal(library, 2, 'once on connect, once on loss');
  await tick(40);
  assert.equal(fake.opened(), 2);
  assert.equal(events.connected(), true);
});

test('plex events: a silent stream counts as dead', async (t) => {
  const fake = fakePlex();
  const events = createPlexEvents({
    plex: fake.plex,
    onLibraryChange: () => undefined,
    onHomeChange: () => undefined,
    timing: { idleLimitMs: 20, firstRetryMs: 1000 },
  });
  t.after(() => events.stop());
  events.start();
  await tick(10);
  assert.equal(events.connected(), true);
  await tick(40);
  assert.equal(events.connected(), false);
});

test('request: a stream outlives the timeout once headers arrived; without headers it times out', async () => {
  const slowBody = async (/** @type {string} */ _url, /** @type {any} */ init) => {
    const body = new ReadableStream({
      async start(c) {
        await tick(60);
        if (!init.signal.aborted) c.enqueue(new TextEncoder().encode('late'));
        c.close();
      },
    });
    return new Response(body);
  };
  const request = createRequest({ service: 'Test', fetchImpl: /** @type {any} */ (slowBody) });
  const res = await request('http://x/', { stream: true, timeoutMs: 20 });
  assert.equal(await res.text(), 'late');

  const noHeaders = (/** @type {string} */ _url, /** @type {any} */ init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const slow = createRequest({ service: 'Test', fetchImpl: /** @type {any} */ (noHeaders) });
  await assert.rejects(slow('http://x/', { stream: true, timeoutMs: 20 }), /did not answer in time/);
});
