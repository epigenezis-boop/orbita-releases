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

test('quality preferences persist, stay bounded and are exposed to the generator', async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-playlist-service-prefs-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const store = createPlaylistStore(database);
  store.ensureSystemPlaylists();
  assert.deepEqual(store.preferences(), { mixNovelty: 50, minItems: 10 });
  assert.deepEqual(store.setMixNovelty(100), { mixNovelty: 100, minItems: 10 });
  assert.deepEqual(store.setMinItems(3), { mixNovelty: 100, minItems: 3 });
  assert.deepEqual(store.setMixNovelty(150), { mixNovelty: 100, minItems: 3 });
  assert.deepEqual(store.setMinItems(0), { mixNovelty: 100, minItems: 1 });
  const mix = store.list().find((playlist) => playlist.systemKey === 'mix_day');
  let received = null;
  const service = createPlaylistService({
    store,
    engine: { async generate(id, options) {
      received = options;
      return { result: 'updated', candidates: 3, matched: 3 };
    } },
    scheduler: { start() {}, stop() {} },
  });
  await service.update(mix.id, { reason: 'manual' });
  assert.deepEqual(received.preferences, { mixNovelty: 100, minItems: 1 });
  assert.equal(typeof received.onProgress, 'function');
  database.close();
});

test('a second update cannot start in parallel and cancellation keeps the version', async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-playlist-service-cancel-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const store = createPlaylistStore(database);
  store.ensureSystemPlaylists();
  const mix = store.list().find((playlist) => playlist.systemKey === 'mix_day');
  const version = store.createVersion(mix.id, {
    items: [{ provider: 'local', providerTrackId: 'local-one', position: 1, source: 'local',
      availability: 'playable', reason: { codes: ['novelty-familiar'] },
      track: { id: 'local-one', title: 'One', artist: 'A', album: '', duration: 10, source: 'local' } }],
    source: 'test', tasteVersion: 1, status: 'ready', personalization: 'sufficient',
  });
  let release;
  const started = new Promise((resolve) => { release = resolve; });
  let aborted = false;
  const engine = {
    async generate(id, options) {
      release();
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          aborted = true;
          reject(options.signal.reason);
        }, { once: true });
      });
    },
  };
  const service = createPlaylistService({ store, engine, scheduler: { start() {}, stop() {} } });
  const first = service.update(mix.id, { reason: 'manual' });
  await started;
  const second = await service.update(mix.id, { reason: 'manual' });
  assert.equal(second.result, 'skipped');
  assert.deepEqual(second.errors, ['already-running']);
  assert.equal(service.isBusy(mix.id), true);
  assert.equal(service.cancel(mix.id), true);
  const result = await first;
  assert.equal(result.result, 'cancelled');
  assert.equal(aborted, true);
  assert.equal(service.isBusy(mix.id), false);
  const after = store.get(mix.id);
  assert.equal(after.version.version, version.version);
  assert.equal(after.items.length, 1);
  database.close();
});

test('progress events carry the playlist and diagnostics summarise runs and novelty', async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-playlist-service-progress-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const store = createPlaylistStore(database);
  store.ensureSystemPlaylists();
  const mix = store.list().find((playlist) => playlist.systemKey === 'mix_day');
  const items = [
    { provider: 'zvuk', providerTrackId: '10', position: 1, source: 'listenbrainz', availability: 'playable',
      reason: { codes: ['novelty-familiar'] }, track: { id: '10', title: 'A', artist: 'A', album: '', duration: 10, source: 'zvuk' } },
    { provider: 'zvuk', providerTrackId: '11', position: 2, source: 'listenbrainz', availability: 'playable',
      reason: { codes: ['novelty-new-artist'] }, track: { id: '11', title: 'B', artist: 'B', album: '', duration: 10, source: 'zvuk' } },
    { provider: 'zvuk', providerTrackId: '12', position: 3, source: 'listenbrainz', availability: 'unavailable',
      reason: { codes: ['novelty-unknown'] }, track: { id: '12', title: 'C', artist: 'C', album: '', duration: 10, source: 'zvuk' } },
  ];
  const version = store.createVersion(mix.id, {
    items, source: 'smart:mix_day', tasteVersion: 1, status: 'ready', personalization: 'sufficient',
  });
  store.recordRun({ playlistId: mix.id, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    reason: 'manual', result: 'updated', candidates: 4, matched: 3, errors: ['unavailable:1'], versionId: version.versionId });
  const stages = [];
  const service = createPlaylistService({
    store,
    engine: { async generate(id, options) {
      options.onProgress({ stage: 'pool', candidates: 4 });
      options.onProgress({ stage: 'select', target: 50 });
      options.onProgress({ stage: 'commit' });
      return { result: 'updated', candidates: 4, matched: 3 };
    } },
    onProgress: (payload) => stages.push(payload),
    scheduler: { start() {}, stop() {} },
  });
  const result = await service.update(mix.id, { reason: 'manual' });
  assert.equal(result.result, 'updated');
  assert.deepEqual(stages.map((stage) => stage.stage), ['start', 'pool', 'select', 'commit', 'done']);
  assert.ok(stages.every((stage) => stage.playlistId === mix.id));
  const diagnostics = service.diagnostics();
  const entry = diagnostics.playlists.find((playlist) => playlist.id === mix.id);
  assert.equal(entry.items, 3);
  assert.equal(entry.playable, 2);
  assert.deepEqual(entry.providers, { zvuk: 3 });
  assert.deepEqual(entry.novelty, { familiar: 1, knownArtist: 0, newArtist: 1, unknown: 1, total: 3 });
  assert.equal(entry.lastRun.result, 'updated');
  assert.equal(entry.lastRun.candidates, 4);
  assert.equal(entry.lastRun.matched, 3);
  assert.equal(entry.runs.length, 1);
  database.close();
});
