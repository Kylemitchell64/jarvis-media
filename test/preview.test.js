'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startPreview } = require('../scripts/dev/preview');

test('preview: serves the page and made-up data for both roles, without the network', async () => {
  for (const role of ['owner', 'member']) {
    const preview = await startPreview({ role });
    try {
      const me = await (await fetch(`${preview.url}/api/me`)).json();
      assert.equal(me.role, role);
      const home = await (await fetch(`${preview.url}/api/home`)).json();
      assert.ok(home.rows.every((/** @type {{ items: unknown[] }} */ row) => row.items.length > 0));
      assert.equal((await fetch(preview.url)).status, 200);
      assert.equal((await fetch(`${preview.url}/api/img/poster/poster00000003.jpg`)).status, 200);
    } finally {
      await preview.close();
    }
  }
});

test('preview: error mode answers like an outage', async () => {
  const preview = await startPreview({ mode: 'error' });
  try {
    assert.equal((await fetch(`${preview.url}/api/home`)).status, 502);
  } finally {
    await preview.close();
  }
});

test('preview: --jellyfin serves made-up Jellyfin titles to the Library; without it Jellyfin is off', async () => {
  const off = await startPreview({});
  try {
    assert.equal((await (await fetch(`${off.url}/api/health`)).json()).services.jellyfin, 'unconfigured');
  } finally {
    await off.close();
  }
  const preview = await startPreview({ jellyfin: true });
  try {
    assert.equal((await (await fetch(`${preview.url}/api/health`)).json()).services.jellyfin, 'ok');
    const library = await (await fetch(`${preview.url}/api/jellyfin/library`)).json();
    assert.equal(library.movies.length, 20);
    assert.equal(library.shows.length, 6);
    assert.equal(library.shows[0].seasons.length, 2, 'two seasons a show');
    const found = await (await fetch(`${preview.url}/api/jellyfin/item/${library.movies[0].key}`)).json();
    assert.match(found.url, /^https:\/\/jarvis\.example\.ts\.net:8920\/web\/#\/details\?id=/);
    const poster = await fetch(`${preview.url}/api/jellyfin/thumb?id=${library.movies[0].key}`);
    assert.equal(poster.status, 200);
    assert.equal((await fetch(`${preview.url}/api/me`)).status, 200);
  } finally {
    await preview.close();
  }
});
