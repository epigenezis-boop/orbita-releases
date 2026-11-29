'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { createPlaylistStore } = require('../src/playlists/store.cjs');
const { createPlaylistEngine } = require('../src/playlists/engine.cjs');
const { createPlaylistScheduler } = require('../src/playlists/scheduler.cjs');

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const PREFERENCES = Object.freeze({ mixNovelty: 50, minItems: 1 });
const DAY = 24 * 60 * 60 * 1000;
const artists = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

function fixture(familiarTracks) {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-playlist-integration-'));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const store = createPlaylistStore(database, { now: () => NOW });
  store.ensureSystemPlaylists();
  const taste = {
    profile: () => ({
      sufficient: true,
      sufficiency: 'usable',
      preferredArtists: [
        { id: 1, mbid: artists[0], name: 'Alpha' },
        { id: 2, mbid: artists[1], name: 'Beta' },
      ],
      negativeArtists: [], preferredGenres: [], preferredTags: [], negativeGenres: [], negativeTags: [],
      frequentRecordings: [], newInterests: [], data: { totalEvents: 80 },
    }),
  };
  const graph = {
    tasteData: () => ({
      events: [
        { id: 1, type: 'complete', recording_id: 1, created_at: new Date(NOW - DAY).toISOString(), provider: 'zvuk' },
        { id: 2, type: 'play', recording_id: 1, created_at: new Date(NOW - DAY).toISOString(), provider: 'zvuk' },
      ],
      ratings: [],
      recordings: [{ id: 1, title: 'Seed', mbid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
      artists: [{ id: 1, name: 'Alpha', mbid: artists[0] }, { id: 2, name: 'Beta', mbid: artists[1] }],
      recordingArtists: [{ recording_id: 1, artist_id: 1 }],
      recordingTags: [], artistTags: [], counts: {},
    }),
    findProviderMapping: () => null,
  };
  let recommendCalls = 0;
  const discovery = {
    async identify(seeds) {
      return seeds.map((seed) => ({ query: seed, options: [{ id: seed, name: seed === artists[0] ? 'Alpha' : 'Beta' }] }));
    },
    async recommend(seedIds, mode, count) {
      recommendCalls++;
      const candidates = [];
      for (let i = 0; i < count; i++) {
        const mbid = `bbbbbbbb-bbbb-4bbb-8bbb-${String(i).padStart(12, '0')}`;
        candidates.push({
          id: mbid, artistId: artists[i % 2], artistName: i % 2 ? 'Beta' : 'Alpha',
          seedArtistIds: seedIds, listenCount: i,
          recording: { id: mbid, title: 'Track ' + i, artistCredit: i % 2 ? 'Beta' : 'Alpha',
            artists: [{ id: artists[i % 2], name: i % 2 ? 'Beta' : 'Alpha' }], genres: [['Metal'], ['power metal'], ['ambient'], ['synthwave']][i % 4],
            tags: [], releases: [], releaseGroups: [] },
          match: { status: 'matched', choice: { track: { id: String(1000 + i), title: 'Track ' + i,
            artist: i % 2 ? 'Beta' : 'Alpha', album: 'Album', albumId: '5', duration: 180,
            artists: [{ id: '7', title: i % 2 ? 'Beta' : 'Alpha' }] }, confidence: 'metadata' }, options: [] },
          feedback: null,
        });
      }
      return { candidates, seedIds, mode, taste: { sufficient: true } };
    },
  };
  const provider = {
    async resolveDiscovery(candidate, { signal }) {
      if (signal?.aborted) throw signal.reason;
      return {
        recordingId: 100 + Number(candidate.match.choice.track.id), provider: 'zvuk',
        providerTrackId: candidate.match.choice.track.id, providerParentId: '5',
        confidence: 'metadata', availability: 'playable',
        track: { ...candidate.match.choice.track, cover: 'https://cdn.example/cover.jpg', source: 'zvuk' },
      };
    },
    resolveCurrentTrack(track) {
      return { provider: 'zvuk', providerTrackId: track.id, availability: 'playable', track };
    },
    async resolveLocal(track) {
      return { recordingId: null, provider: 'local', providerTrackId: track.id,
        providerParentId: '', confidence: 'local', availability: 'playable',
        track: { id: track.id, title: track.title, artist: track.artist, album: track.album,
          albumId: '', duration: track.duration, artists: [{ id: '', title: track.artist }],
          cover: '', source: 'local' } };
    },
  };
  const engine = createPlaylistEngine({
    store, taste, graph, discovery, provider, familiarTracks,
    localLibrary: { list: () => [] },
    now: () => NOW,
  });
  return {
    profile, database, store, engine,
    cleanup: () => { database.close(); rmSync(profile, { recursive: true, force: true }); },
    get recommendCalls() { return recommendCalls; },
  };
}

test('seven system playlists generate immutable versions and explain sources', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const before = f.store.list().map((playlist) => playlist.systemKey).sort();
  assert.deepEqual(before, ['around_favorite', 'day_energy', 'deep_dive', 'mix_day', 'new_horizons', 'retro_future', 'weekly_discoveries']);
  for (const key of before) {
    const result = await f.engine.generate(key, { reason: 'initial', preferences: PREFERENCES });
    assert.equal(result.result, 'updated', key + ': ' + JSON.stringify(result));
    assert.ok(result.matched > 0);
  }
  const listed = f.store.list();
  for (const playlist of listed) {
    const detail = f.store.get(playlist.id);
    assert.ok(detail.version);
    assert.ok(detail.version.version >= 1);
    assert.ok(detail.items.length > 0);
    assert.ok(detail.items.every((item) => item.availability === 'playable' && item.track));
    assert.ok(detail.items.every((item) => item.track.url === undefined && item.track.stream === undefined));
    assert.ok(detail.items.every((item) => item.reason && typeof item.reason === 'object'));
    assert.equal(detail.playlist.personalization, 'sufficient');
  }
  const mix = listed.find((playlist) => playlist.systemKey === 'mix_day');
  const firstVersion = f.store.get(mix.id).version.version;
  const second = await f.engine.generate(mix.id, { reason: 'manual', preferences: PREFERENCES });
  assert.equal(second.result, 'updated');
  const after = f.store.get(mix.id);
  assert.equal(after.version.version, firstVersion + 1);
  const old = f.store.version(mix.id, firstVersion);
  assert.equal(old.version.version, firstVersion);
  assert.equal(old.items.length > 0, true);
});

test('pins, exclusions and weekly history survive regeneration', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const mix = f.store.list().find((playlist) => playlist.systemKey === 'mix_day');
  await f.engine.generate(mix.id, { reason: 'initial', preferences: PREFERENCES });
  const first = f.store.get(mix.id);
  const pinned = first.items[0].recordingId;
  const excluded = first.items[1].recordingId;
  f.store.setOverride(mix.id, pinned, 'pinned', 1);
  f.store.setOverride(mix.id, excluded, 'excluded');
  const result = await f.engine.generate(mix.id, { reason: 'manual', preferences: PREFERENCES });
  assert.equal(result.result, 'updated');
  const next = f.store.get(mix.id);
  assert.ok(next.items.some((item) => item.recordingId === pinned));
  assert.equal(next.items.some((item) => item.recordingId === excluded), false);
  assert.ok(next.overrides.some((item) => item.action === 'pinned'));
  assert.ok(next.overrides.some((item) => item.action === 'excluded'));
});

test('scheduler generates due playlists serially and respects auto toggle', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  let clock = NOW;
  const scheduler = createPlaylistScheduler({
    store: f.store,
    engine: { generate: (id, options) => f.engine.generate(id, { ...options, preferences: PREFERENCES }) },
    now: () => clock,
    startupDelayMs: 0,
    checkIntervalMs: 60_000,
    log: () => {},
  });
  await scheduler.check('catch-up');
  const generated = f.store.list().filter((playlist) => playlist.version);
  assert.equal(generated.length, 7);
  const versions = new Map(generated.map((playlist) => [playlist.id, playlist.currentVersion]));
  await scheduler.check('no-repeat');
  for (const playlist of f.store.list()) assert.equal(playlist.currentVersion, versions.get(playlist.id));
  f.store.setAuto(false);
  clock += 8 * DAY;
  await scheduler.check('disabled');
  for (const playlist of f.store.list()) assert.equal(playlist.currentVersion, versions.get(playlist.id));
  scheduler.stop();
  f.store.setAuto(true);
  clock += 8 * DAY;
  f.store.setOverride(f.store.list()[0].id, 1, 'pinned', 1);
  await f.engine.generate('weekly_discoveries', { reason: 'weekly', preferences: PREFERENCES });
  const weekly = f.store.list().find((playlist) => playlist.systemKey === 'weekly_discoveries');
  const history = f.store.historyRecordingIds(weekly.id);
  assert.ok(history.size > 0);
});

test('failed provider/network keeps the previous version and never creates an empty one', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const mix = f.store.list().find((playlist) => playlist.systemKey === 'mix_day');
  await f.engine.generate(mix.id, { reason: 'initial', preferences: PREFERENCES });
  const old = f.store.get(mix.id);
  const broken = createPlaylistEngine({
    store: f.store,
    taste: { profile: () => { throw new Error('taste down'); } },
    graph: { tasteData: () => ({ events: [], ratings: [], recordings: [], artists: [],
      recordingArtists: [], recordingTags: [], artistTags: [] }) },
    discovery: { identify: async () => [], recommend: async () => { throw new Error('offline'); } },
    provider: { resolveDiscovery: async () => null, resolveLocal: async () => null },
    localLibrary: { list: () => [] },
    now: () => NOW,
  });
  const result = await broken.generate(mix.id, { reason: 'manual', preferences: PREFERENCES });
  assert.equal(result.result, 'failed');
  const after = f.store.get(mix.id);
  assert.equal(after.version.version, old.version.version);
  assert.deepEqual(after.items.map((item) => item.recordingId), old.items.map((item) => item.recordingId));
  assert.equal(after.items.length > 0, true);
  const runs = f.database.prepare('SELECT result, candidates, matched FROM generation_run WHERE playlist_id = ? ORDER BY id DESC LIMIT 1').get(mix.id);
  assert.equal(runs.result, 'failed');
});

test('at zero novelty, verified Zvuk history can build the mix without local audio', async (t) => {
  const favorites = Array.from({ length: 18 }, (_, i) => ({ id: String(2000 + i),
    title: 'Favorite ' + i, artist: 'Artist ' + i, source: 'zvuk' }));
  const f = fixture(async () => favorites);
  t.after(f.cleanup);
  const start = await f.engine.mix({ novelty: 0, excluded: [] });
  assert.equal(start.items.length, 18);
  assert.equal(start.novelty.unfamiliarShare, 0);
  const refill = await f.engine.mix({ novelty: 0, refill: true, excluded: ['2000', '2001'] });
  assert.equal(refill.items.length, 10);
  assert.ok(refill.items.every(item => item.provider === 'zvuk' && !['2000', '2001'].includes(item.providerTrackId)));
});
