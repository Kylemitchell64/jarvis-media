'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequest, CircuitBreaker, retryDelay } = require('../src/http');
const { UpstreamError, CircuitOpenError } = require('../src/errors');

/** @param {(Response | Error)[]} outcomes */
function scripted(outcomes) {
  let calls = 0;
  /** @type {number[]} */
  const sleeps = [];
  const request = createRequest({
    service: 'Test',
    fetchImpl: async () => {
      const outcome = outcomes[Math.min(calls, outcomes.length - 1)];
      calls += 1;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 1,
  });
  return { request, sleeps, calls: () => calls };
}

test('retries a GET on 503 and returns the eventual success', async () => {
  const s = scripted([new Response('', { status: 503 }), new Response('', { status: 503 }), new Response('ok')]);
  const res = await s.request('http://x/', { retries: 2, backoffMs: 100 });
  assert.equal(res.status, 200);
  assert.equal(s.calls(), 3);
  assert.deepEqual(s.sleeps, [100, 200], 'backoff doubles each attempt');
});

test('returns the last response when retries run out, so the caller can read the status', async () => {
  const s = scripted([new Response('', { status: 503 })]);
  const res = await s.request('http://x/', { retries: 1 });
  assert.equal(res.status, 503);
  assert.equal(s.calls(), 2);
});

test('does not retry statuses that mean the request itself is wrong', async () => {
  const s = scripted([new Response('', { status: 404 })]);
  const res = await s.request('http://x/', { retries: 3 });
  assert.equal(res.status, 404);
  assert.equal(s.calls(), 1);
});

test('never retries a non-idempotent request', async () => {
  const s = scripted([new Error('socket hang up')]);
  await assert.rejects(s.request('http://x/', { method: 'POST', retries: 5 }), UpstreamError);
  assert.equal(s.calls(), 1, 'a POST or DELETE must be sent at most once');

  const d = scripted([new Response('', { status: 503 })]);
  assert.equal((await d.request('http://x/', { method: 'DELETE', retries: 5 })).status, 503);
  assert.equal(d.calls(), 1);
});

test('retries network errors, then throws an UpstreamError with no URL in the message', async () => {
  const s = scripted([new TypeError('fetch failed')]);
  await assert.rejects(
    s.request('http://x/?api_key=SECRET', { retries: 2 }),
    (err) => {
      assert.ok(err instanceof UpstreamError);
      assert.equal(err.status, 502);
      assert.doesNotMatch(err.message, /SECRET|http/);
      return true;
    }
  );
  assert.equal(s.calls(), 3);
});

test('a timeout surfaces as 504', async () => {
  const request = createRequest({
    service: 'Slow',
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        // AbortSignal.timeout does not keep the process alive on its own (a real
        // socket would), so hold the event loop open until the abort arrives.
        const keepAlive = setTimeout(() => undefined, 5000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          reject(init.signal?.reason);
        });
      }),
  });
  await assert.rejects(request('http://x/', { timeoutMs: 20 }), (err) => {
    assert.ok(err instanceof UpstreamError);
    assert.equal(err.status, 504);
    return true;
  });
});

test('honours Retry-After, capped at the maximum backoff', () => {
  const policy = { backoffMs: 250, maxBackoffMs: 4000, random: () => 0 };
  assert.equal(retryDelay(0, policy, '2'), 2000);
  assert.equal(retryDelay(0, policy, '600'), 4000);
  assert.equal(retryDelay(0, policy, 'soon'), 125, 'unparseable header falls back to backoff');
  assert.equal(retryDelay(10, policy), 2000, 'exponential growth is capped (half of max with zero jitter)');
});

test('circuit breaker opens after repeated failures, then lets one trial through', async () => {
  let time = 0;
  const breaker = new CircuitBreaker({ service: 'Flaky', failureThreshold: 3, cooldownMs: 1000, now: () => time });
  const boom = () => Promise.reject(new Error('down'));

  for (let i = 0; i < 3; i++) await assert.rejects(breaker.exec(boom), /down/);
  assert.equal(breaker.state, 'open');

  let called = false;
  await assert.rejects(breaker.exec(async () => { called = true; }), CircuitOpenError);
  assert.equal(called, false, 'an open breaker must not call the dependency');

  time = 1000;
  assert.equal(breaker.state, 'half-open');
  await assert.rejects(breaker.exec(boom), /down/);
  assert.equal(breaker.state, 'open', 'a failed trial re-opens it');

  time = 2000;
  assert.equal(await breaker.exec(async () => 'back'), 'back');
  assert.equal(breaker.state, 'closed');
});

test('half-open breaker admits only one concurrent trial', async () => {
  let time = 0;
  const breaker = new CircuitBreaker({ service: 'Flaky', failureThreshold: 1, cooldownMs: 10, now: () => time });
  await assert.rejects(breaker.exec(() => Promise.reject(new Error('down'))));
  time = 10;
  /** @type {(value: string) => void} */
  let finish = () => undefined;
  const trial = breaker.exec(() => new Promise((resolve) => { finish = resolve; }));
  await assert.rejects(breaker.exec(async () => 'second'), CircuitOpenError);
  finish('ok');
  assert.equal(await trial, 'ok');
});
