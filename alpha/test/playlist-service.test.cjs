'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { createPlaylistStore } = require('../src/playlists/store.cjs');
const { createPlaylistService } = require('../src/playlists/index.cjs');

test('scheduled service update re-checks due state at execution time', async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-playlist-service-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const store = createPlaylistStore(database);
  store.ensureSystemPlaylists();
  const mix = store.list().find((playlist) => playlist.systemKey === 'mix_day');
  store.createVersion(mix.id, {
    items: [{ provider: 'local', providerTrackId: 'local-one', position: 1, source: 'local',
      availability: 'playable', track: { id: 'local-one', title: 'One', artist: 'A',
        album: '', duration: 10, source: 'local' } }],
    source: 'test', tasteVersion: 1, status: 'ready', personalization: 'insufficient-profile',
  });
  let calls = 0;
  const service = createPlaylistService({
    store,
    engine: { async generate() { calls++; return { result: 'updated', matched: 1 }; } },
    scheduler: { start() {}, stop() {} },
  });
  const skipped = await service.update(mix.id, { reason: 'schedule' });
  assert.equal(skipped.result, 'skipped');
  assert.equal(calls, 0);
  const manual = await service.update(mix.id, { reason: 'manual' });
  assert.equal(manual.result, 'updated');
  assert.equal(calls, 1);
  database.close();
});

test('manual add/remove and order create versions without touching queue state', async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-playlist-service-manual-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const store = createPlaylistStore(database);
  const playlist = store.createManual({ name: 'Manual', description: '' });
  const provider = {
    resolveCurrentTrack: (track) => ({
      recordingId: null, provider: 'local', providerTrackId: track.id, providerParentId: '',
      confidence: 'local', availability: 'playable',
      track: { id: track.id, title: track.title, artist: track.artist, album: '', albumId: '',
        duration: 10, artists: [], cover: '', source: 'local' },
    }),
  };
  const service = createPlaylistService({
    store,
    engine: { async generate() { return { result: 'updated' }; } },
    provider,
    scheduler: { start() {}, stop() {} },
  });
  await service.addCurrent(playlist.id, { id: 'local-one', title: 'One', artist: 'A', duration: 10 });
  await service.addCurrent(playlist.id, { id: 'local-two', title: 'Two', artist: 'B', duration: 10 });
  let detail = service.get(playlist.id);
  assert.deepEqual(detail.items.map((item) => item.providerTrackId), ['local-one', 'local-two']);
  const firstVersion = detail.version.version;
  await service.moveItem(playlist.id, 1, 0);
  detail = service.get(playlist.id);
  assert.deepEqual(detail.items.map((item) => item.providerTrackId), ['local-two', 'local-one']);
  assert.equal(detail.version.version, firstVersion + 1);
  await service.removeItem(playlist.id, { itemId: detail.items[0].id });
  detail = service.get(playlist.id);
  assert.deepEqual(detail.items.map((item) => item.providerTrackId), ['local-one']);
  assert.equal(detail.version.version, firstVersion + 2);
  database.close();
});
