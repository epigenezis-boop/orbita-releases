'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createPlaylistEngine,
  SYSTEM_PLAYLISTS,
  SOURCE,
} = require('../src/playlists/engine.cjs');
const { CONFIG } = require('../src/playlists/config.cjs');

const FIXED_NOW = Date.parse('2026-01-01T00:00:00.000Z');
const ALLOWED_SOURCES = new Set(Object.values(SOURCE));
const ALLOWED_REASON_CODES = new Set([
  'taste-artist',
  'taste-genre',
  'taste-tag',
  'listenbrainz',
  'new-artist',
  'weekly-discovery',
  'local-library',
  'pinned',
]);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function clone(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function createStore() {
  const records = new Map();
  const runs = [];
  const statuses = [];
  const overrides = new Map();
  let nextPlaylistId = 1;
  let nextVersionId = 1;
  let createVersionCalls = 0;

  function findByKey(value) {
    const key = String(value);
    for (const record of records.values()) {
      if (String(record.playlist.id) === key) return record;
      if (String(record.playlist.system_key) === key) return record;
    }
    return null;
  }

  function ensure(definitions) {
    for (const definition of Array.isArray(definitions) ? definitions : []) {
      if (!definition || typeof definition.systemKey !== 'string' || !definition.systemKey) {
        throw new TypeError('playlist definition requires systemKey');
      }
      const key = definition.systemKey;
      if (!key || findByKey(key)) continue;
      const playlist = {
        id: nextPlaylistId++,
        system_key: key,
        key,
        name: definition.name || key,
        description: definition.description || '',
        type: definition.type || 'smart',
        category: definition.category || '',
        active: definition.active === 0 ? 0 : 1,
        auto: definition.auto === 0 ? 0 : 1,
        refresh_minutes: definition.refresh_minutes ?? definition.refreshMinutes ?? null,
        personalization: 'unknown',
        status: 'new',
        current_version: null,
        created_at: new Date(FIXED_NOW).toISOString(),
        updated_at: new Date(FIXED_NOW).toISOString(),
      };
      records.set(key, { playlist, versions: [], current: null });
    }
  }

  function summary(record) {
    return {
      ...clone(record.playlist),
      current_version: record.current?.version ?? null,
      item_count: record.current?.items.length ?? 0,
    };
  }

  function createVersion(playlistId, payload) {
    const record = findByKey(playlistId);
    if (!record) throw new Error('playlist-not-found');
    const items = clone(payload.items || []);
    const positions = new Set();
    for (const item of items) {
      if (!Number.isInteger(item.position) || item.position < 1) {
        throw new TypeError('position must be a positive integer');
      }
      if (positions.has(item.position)) throw new TypeError('duplicate item position');
      positions.add(item.position);
      if (!['unavailable', 'review', 'playable', 'available'].includes(item.availability)) {
        throw new TypeError('availability is not supported');
      }
    }
    createVersionCalls++;
    const version = {
      id: nextVersionId++,
      playlist_id: record.playlist.id,
      version: record.versions.length + 1,
      created_at: new Date(FIXED_NOW).toISOString(),
      source: payload.source || '',
      taste_version: payload.tasteVersion ?? null,
      tasteVersion: payload.tasteVersion ?? null,
      status: payload.status || 'ready',
      error: payload.error ?? null,
      item_count: items.length,
      items,
    };
    record.versions.push(version);
    record.current = clone(version);
    record.playlist.current_version = version.version;
    record.playlist.updated_at = new Date(FIXED_NOW).toISOString();
    return clone(version);
  }

  const store = {
    ensureSystemPlaylists: ensure,
    list() {
      return [...records.values()].map(summary);
    },
    get(value) {
      const record = findByKey(value);
      if (!record) {
        const error = new Error('playlist-not-found');
        error.code = 'playlist-not-found';
        throw error;
      }
      return {
        playlist: clone(record.playlist),
        version: record.current ? { ...clone(record.current), items: undefined } : null,
        items: record.current ? clone(record.current.items) : [],
        overrides: clone(overrides.get(record.playlist.id) || []),
        versions: record.versions.map((version) => ({ ...clone(version), items: undefined })),
      };
    },
    createVersion,
    addManualVersion(playlistId, items, reason) {
      return createVersion(playlistId, {
        items,
        source: 'manual',
        tasteVersion: null,
        status: 'ready',
        error: reason || null,
      });
    },
    recordRun(run) {
      runs.push(clone(run));
      return run;
    },
    setStatus(playlistId, status, personalization, error) {
      const record = findByKey(playlistId);
      statuses.push({ playlistId: record?.playlist.id ?? playlistId, status, personalization, error });
      if (!record) return;
      record.playlist.status = status;
      record.playlist.personalization = personalization ?? 'unknown';
      record.playlist.error = error ?? null;
    },
    historyRecordingIds(playlistId) {
      const record = findByKey(playlistId);
      if (!record) return [];
      const ids = [];
      for (const version of record.versions) {
        for (const item of version.items) {
          if (item.recordingId !== null && item.recordingId !== undefined) ids.push(item.recordingId);
        }
      }
      return ids;
    },
    overrides(playlistId) {
      const record = findByKey(playlistId);
      return clone(overrides.get(record?.playlist.id) || []);
    },
    _runs: runs,
    _statuses: statuses,
    _seedVersion(key, items) {
      const record = findByKey(key);
      return createVersion(record.playlist.id, {
        items,
        source: 'test',
        tasteVersion: 1,
        status: 'ready',
        error: null,
      });
    },
    _setOverrides(key, list) {
      const record = findByKey(key);
      overrides.set(record.playlist.id, clone(list));
    },
    _record(key) {
      return findByKey(key);
    },
    _current(key) {
      return clone(findByKey(key)?.current || null);
    },
    _versionCount(key) {
      return findByKey(key)?.versions.length || 0;
    },
    _createVersionCalls() {
      return createVersionCalls;
    },
  };

  ensure(SYSTEM_PLAYLISTS);
  return store;
}

function createTaste(profileValue) {
  let current = profileValue;
  return {
    profile() {
      return current;
    },
    set(value) {
      current = value;
    },
  };
}

function createGraph(snapshot = {}, mappings = {}) {
  return {
    tasteData() {
      return snapshot;
    },
    findProviderMapping(provider, providerId) {
      const key = String(provider) + ':' + String(providerId);
      if (Object.prototype.hasOwnProperty.call(mappings, key)) {
        return mappings[key] === null ? null : { entity_id: mappings[key] };
      }
      if (Object.prototype.hasOwnProperty.call(mappings, providerId)) {
        return mappings[providerId] === null ? null : { entity_id: mappings[providerId] };
      }
      return null;
    },
    recordAutomaticMapping() {},
  };
}

function createDiscovery(candidates) {
  const calls = { identify: [], recommend: [] };
  return {
    calls,
    async identify(seeds) {
      calls.identify.push(seeds.slice());
      return seeds.map((seed) => ({ query: seed, options: [{ id: seed, name: 'artist-' + seed }] }));
    },
    async recommend(seedIds, mode, count, options) {
      calls.recommend.push({
        seedIds: seedIds.slice(),
        mode,
        count,
        options: { ...options },
      });
      const list = typeof candidates === 'function'
        ? candidates(seedIds, calls.recommend.length)
        : candidates;
      return {
        seedIds: seedIds.slice(),
        mode,
        requested: count,
        candidates: Array.isArray(list) ? list : [],
      };
    },
  };
}

function defaultDiscoveryItem(candidate) {
  return {
    recordingId: candidate.recordingId ?? null,
    provider: 'zvuk',
    providerTrackId: 'zvuk-' + String(candidate.id),
    providerParentId: '',
    confidence: 'metadata',
    availability: 'available',
    track: {
      id: 'z-' + String(candidate.id),
      title: candidate.recording?.title || candidate.title || String(candidate.id),
      artist: candidate.artistName,
      album: 'Test album',
      duration: 180,
      cover: 'https://images.example/cover.jpg',
      source: 'zvuk',
      url: 'https://stream.example/secret',
    },
  };
}

function createProvider(options = {}) {
  const calls = { discovery: [], local: [] };
  const unplayable = options.unplayable || new Set();
  let localIndex = 0;
  return {
    calls,
    async resolveDiscovery(candidate, context) {
      calls.discovery.push({ candidate, context });
      if (options.controller && calls.discovery.length === options.abortAfter) {
        options.controller.abort();
      }
      if (options.failDiscovery) return null;
      if (unplayable.has(candidate.id) || unplayable.has(candidate.recordingId)) return null;
      if (typeof options.itemFor === 'function') {
        return options.itemFor(candidate, calls.discovery.length - 1, context);
      }
      return defaultDiscoveryItem(candidate);
    },
    async resolveLocal(track, context) {
      calls.local.push({ track, context });
      const index = ++localIndex;
      if (options.failLocal) return null;
      if (unplayable.has(track.id)) return null;
      return {
        recordingId: options.localRecordingId === undefined ? 5000 + index : options.localRecordingId,
        provider: 'local',
        providerTrackId: 'local:' + track.id,
        providerParentId: '',
        confidence: 'identifier',
        availability: 'available',
        track: {
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration: track.duration,
          format: track.format,
          cover: track.cover,
          source: 'local',
          // A broken provider must still not leak this into the version.
          path: 'C:\\Music\\secret.mp3',
        },
      };
    },
  };
}

function createLocalLibrary(tracks) {
  return {
    list() {
      return tracks;
    },
  };
}

function profile(overrides = {}) {
  const sufficient = overrides.sufficient !== false;
  return {
    profileVersion: 1,
    generatedAt: new Date(FIXED_NOW).toISOString(),
    sufficient,
    sufficiency: sufficient ? 'usable' : 'insufficient',
    data: { totalEvents: sufficient ? 100 : 0 },
    preferredArtists: overrides.preferredArtists || [],
    preferredGenres: overrides.preferredGenres || [],
    preferredTags: overrides.preferredTags || [],
    negativeArtists: overrides.negativeArtists || [],
    negativeGenres: [],
    negativeTags: [],
    frequentRecordings: overrides.frequentRecordings || [],
    newInterests: overrides.newInterests || [],
    explicit: { positives: 0, negatives: 0, evidence: 0 },
    behavioral: { positives: 0, negatives: 0, evidence: 0 },
    neutral: { plays: 0, linkedObservations: 0, unlinkedObservations: 0 },
    lastUpdated: new Date(FIXED_NOW).toISOString(),
  };
}

function snapshot(overrides = {}) {
  return {
    events: overrides.events || [],
    ratings: overrides.ratings || [],
    recordings: overrides.recordings || [],
    artists: overrides.artists || [],
    recordingArtists: overrides.recordingArtists || [],
    recordingTags: overrides.recordingTags || [],
    artistTags: overrides.artistTags || [],
    counts: overrides.counts || {},
  };
}

function candidate(artist, index, overrides = {}) {
  const title = overrides.title || `${artist.name} song ${index}`;
  return {
    id: overrides.id || `rec-${artist.key}-${index}`,
    artistId: artist.mbid,
    artistName: artist.name,
    seedArtistIds: overrides.seedArtistIds === undefined ? ['seed-artist'] : overrides.seedArtistIds,
    listenCount: overrides.listenCount === undefined ? 10 : overrides.listenCount,
    ...(overrides.recordingId === undefined ? {} : { recordingId: overrides.recordingId }),
    ...(overrides.source ? { source: overrides.source } : {}),
    recording: {
      id: overrides.id || `mb-${artist.key}-${index}`,
      title,
      artistCredit: artist.name,
      artists: [{ id: artist.mbid, name: artist.name }],
      genres: overrides.genres || [],
      tags: overrides.tags || [],
    },
  };
}

function makeEngine({ store, taste, graph, discovery, provider, localLibrary = null, now }) {
  return createPlaylistEngine({
    store,
    taste,
    graph,
    discovery,
    provider,
    localLibrary,
    now: now || (() => FIXED_NOW),
  });
}

function assertReasonShape(item) {
  assert.ok(item.reason && typeof item.reason === 'object');
  assert.ok(Array.isArray(item.reason.codes));
  assert.ok(item.reason.codes.length > 0);
  for (const code of item.reason.codes) {
    assert.ok(ALLOWED_REASON_CODES.has(code), `unexpected reason code ${code}`);
  }
  if (item.reason.text !== undefined) assert.equal(typeof item.reason.text, 'string');
}

function maxArtistCount(items) {
  const counts = new Map();
  for (const item of items) {
    const key = item.track?.artist || item.providerTrackId;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Math.max(0, ...counts.values());
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('mix_day builds a bounded, diverse version with reasons and a run', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };
  const artistB = { key: 'b', mbid: 'artist-b', name: 'Beta' };
  const artistC = { key: 'c', mbid: 'artist-c', name: 'Gamma' };
  const artistD = { key: 'd', mbid: 'artist-d', name: 'Delta' };
  const artistE = { key: 'e', mbid: 'artist-e', name: 'Epsilon' };
  const artistF = { key: 'f', mbid: 'artist-f', name: 'Zeta' };
  const negative = { key: 'neg', mbid: 'artist-negative', name: 'Negative' };

  const snapshotData = snapshot({
    artists: [
      { id: 1, mbid: artistA.mbid, name: artistA.name },
      { id: 2, mbid: artistB.mbid, name: artistB.name },
    ],
    recordings: [
      { id: 10, mbid: 'rec-a-1', title: 'Known' },
      { id: 999, mbid: 'rec-disliked', title: 'Rejected' },
    ],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
    ratings: [{ entity_type: 'recording', entity_id: 999, source: 'player', value: -1,
      updated_at: '2025-12-30T00:00:00Z' }],
  });

  const candidates = [];
  let index = 0;
  for (const artist of [artistA, artistB, artistC, artistE, artistF]) {
    for (let i = 0; i < 10; i++) {
      candidates.push(candidate(artist, index++, {
        genres: i % 2 === 0 ? ['Rock'] : ['Pop'],
      }));
    }
  }
  for (let i = 0; i < 5; i++) candidates.push(candidate(negative, index++, { genres: ['Rock'] }));
  candidates.push(candidate(artistE, index++, {
    id: 'rec-disliked',
    recordingId: 999,
    title: 'Rejected',
    genres: ['Rock'],
  }));

  const store = createStore();
  const discovery = createDiscovery(candidates);
  const provider = createProvider();
  const taste = createTaste(profile({
    preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4, confidence: 0.8 }],
    preferredGenres: [{ name: 'Rock', score: 3 }],
    negativeArtists: [{ id: 9, mbid: negative.mbid, name: negative.name, score: -3 }],
  }));
  const engine = makeEngine({
    store, taste, graph: createGraph(snapshotData), discovery, provider,
  });

  const result = await engine.generate('mix_day');
  assert.equal(result.result, 'updated');
  assert.ok(result.version, 'a version is created');
  assert.ok(result.candidates > 0 && result.candidates <= 30);
  assert.ok(result.matched > 0 && result.matched <= 30);
  assert.equal(result.personalization, 'sufficient');

  const version = store._current('mix_day');
  const items = version.items;
  assert.equal(items.length, result.matched);
  assert.ok(items.length > 0 && items.length <= 30);
  assert.equal(version.tasteVersion, 1);
  assert.equal(version.taste_version, 1);
  assert.ok(version.source);
  assert.equal(version.status, 'ready');

  assert.equal(maxArtistCount(items) <= 2, true, 'max two tracks per artist');
  assert.ok(new Set(items.map((item) => item.track.artist)).size >= 3, 'at least three artists');
  assert.equal(items.some((item) => item.track.artist === negative.name), false);
  assert.equal(items.some((item) => item.recordingId === 999), false);
  assert.equal(items.some((item) => item.track.artist === 'Epsilon' && item.recordingId === 999), false);

  for (const item of items) {
    assert.ok(ALLOWED_SOURCES.has(item.source), `unexpected source ${item.source}`);
    assertReasonShape(item);
    assert.ok(item.providerTrackId);
    assert.equal(item.track.url, undefined, 'stream URLs are never stored');
  }
  assert.ok(items.some((item) => item.reason.codes.includes('taste-artist')));
  assert.ok(items.some((item) => item.reason.codes.includes('taste-genre')));
  assert.ok(items.some((item) => item.reason.codes.includes('listenbrainz')));
  assert.deepEqual(items.map((item) => item.position), items.map((_, i) => i + 1));

  const recommend = discovery.calls.recommend;
  assert.equal(recommend.length, 1, 'exactly one isolated Discovery recommendation');
  assert.ok(recommend[0].seedIds.length >= 1 && recommend[0].seedIds.length <= 4);
  assert.equal(recommend[0].mode, 'easy');
  assert.equal(recommend[0].count, 30);
  assert.equal(recommend[0].options.taste, true);

  assert.equal(store._statuses.at(-1).status, 'ready');
  assert.equal(store._statuses.at(-1).personalization, 'sufficient');
  const run = store._runs.at(-1);
  assert.equal(run.result, 'updated');
  assert.equal(run.candidates, result.candidates);
  assert.equal(run.matched, items.length);
  assert.ok(run.versionId);
  assert.ok(run.startedAt && run.finishedAt);
});

test('around_favorite excludes liked and frequent recordings, max two per artist', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };
  const artistB = { key: 'b', mbid: 'artist-b', name: 'Beta' };
  const artistC = { key: 'c', mbid: 'artist-c', name: 'Gamma' };
  const artistD = { key: 'd', mbid: 'artist-d', name: 'Delta' };

  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: artistA.mbid, name: artistA.name }],
    recordings: [
      { id: 10, mbid: 'rec-a-1', title: 'Known' },
      { id: 201, mbid: 'rec-201', title: 'Frequent' },
      { id: 202, mbid: 'rec-202', title: 'Liked' },
    ],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
    ratings: [{ entity_type: 'recording', entity_id: 202, source: 'player', value: 1,
      updated_at: '2025-12-30T00:00:00Z' }],
  });

  const candidates = [];
  let index = 0;
  for (const artist of [artistA, artistB, artistC, artistD]) {
    for (let i = 0; i < 8; i++) candidates.push(candidate(artist, index++, { genres: ['Rock'] }));
  }
  candidates.push(candidate(artistB, index++, { id: 'rec-201', recordingId: 201, title: 'Frequent' }));
  candidates.push(candidate(artistC, index++, { id: 'rec-202', recordingId: 202, title: 'Liked' }));

  const store = createStore();
  const discovery = createDiscovery(candidates);
  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
      preferredGenres: [{ name: 'Rock', score: 2 }],
      frequentRecordings: [{ id: 201, mbid: 'rec-201', title: 'Frequent' }],
    })),
    graph: createGraph(snapshotData),
    discovery,
    provider: createProvider(),
  });

  const result = await engine.updateNow('around_favorite');
  assert.equal(result.result, 'updated');
  const items = store._current('around_favorite').items;
  assert.ok(items.length > 0);
  assert.equal(items.some((item) => item.recordingId === 201), false, 'frequent recording excluded');
  assert.equal(items.some((item) => item.recordingId === 202), false, 'liked recording excluded');
  assert.ok(maxArtistCount(items) <= 2);
  assert.equal(discovery.calls.recommend.length, 1);
  assert.equal(discovery.calls.recommend[0].mode, 'medium');
  assert.ok(discovery.calls.recommend[0].seedIds.length <= 4);
});

test('new_horizons excludes familiar artists and played recordings', async () => {
  const familiar = { key: 'known', mbid: 'artist-known', name: 'Known' };
  const playedArtist = { key: 'played', mbid: 'artist-played', name: 'Played' };
  const negative = { key: 'neg', mbid: 'artist-negative', name: 'Negative' };

  const snapshotData = snapshot({
    artists: [
      { id: 1, mbid: familiar.mbid, name: familiar.name },
      { id: 2, mbid: playedArtist.mbid, name: playedArtist.name },
    ],
    recordings: [
      { id: 10, mbid: 'rec-known-1', title: 'Known song' },
      { id: 11, mbid: 'rec-played-1', title: 'Played song' },
    ],
    recordingArtists: [
      { recording_id: 10, artist_id: 1 },
      { recording_id: 11, artist_id: 2 },
    ],
    events: [
      { id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' },
      { id: 'e2', type: 'play', recording_id: 11, created_at: '2025-12-30T00:00:00Z' },
    ],
  });

  const candidates = [];
  let index = 0;
  for (let i = 0; i < 12; i++) {
    const artist = { key: 'new' + i, mbid: 'artist-new-' + i, name: 'New ' + i };
    candidates.push(candidate(artist, index++, { genres: ['Rock'], seedArtistIds: ['seed'] }));
  }
  for (let i = 0; i < 5; i++) {
    candidates.push(candidate(familiar, index++, { genres: ['Rock'] }));
    candidates.push(candidate(negative, index++, { genres: ['Rock'] }));
  }
  candidates.push(candidate(playedArtist, index++, {
    id: 'rec-played-1',
    recordingId: 11,
    title: 'Played song',
    genres: ['Rock'],
  }));

  const store = createStore();
  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: familiar.mbid, name: familiar.name, score: 5 }],
      preferredGenres: [{ name: 'Rock', score: 3 }],
      negativeArtists: [{ id: 9, mbid: negative.mbid, name: negative.name, score: -3 }],
    })),
    graph: createGraph(snapshotData),
    discovery: createDiscovery(candidates),
    provider: createProvider(),
  });

  const result = await engine.generate('new_horizons');
  assert.equal(result.result, 'updated');
  const items = store._current('new_horizons').items;
  assert.ok(items.length > 0);
  assert.equal(items.some((item) => item.track.artist === familiar.name), false);
  assert.equal(items.some((item) => item.track.artist === negative.name), false);
  assert.equal(items.some((item) => item.recordingId === 11), false, 'played recording excluded');
  assert.ok(items.every((item) => item.reason.text === undefined));
  assert.ok(items.some((item) => item.reason.codes.includes('new-artist')));
  assert.equal(maxArtistCount(items) <= 2, true);
});

test('new_horizons relaxes to least-familiar artists and marks the reason', async () => {
  const familiar = { key: 'known', mbid: 'artist-known', name: 'Known' };

  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: familiar.mbid, name: familiar.name }],
    recordings: [
      { id: 10, mbid: 'rec-known-1', title: 'Known song' },
      { id: 12, mbid: 'rec-known-2', title: 'Known song 2' },
    ],
    recordingArtists: [
      { recording_id: 10, artist_id: 1 },
      { recording_id: 12, artist_id: 1 },
    ],
    events: [
      { id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' },
      { id: 'e2', type: 'play', recording_id: 12, created_at: '2025-12-30T00:00:00Z' },
    ],
  });

  const candidates = [];
  let index = 0;
  for (let i = 0; i < 2; i++) {
    const artist = { key: 'new' + i, mbid: 'artist-new-' + i, name: 'New ' + i };
    candidates.push(candidate(artist, index++, { genres: ['Rock'] }));
  }
  for (let i = 0; i < 6; i++) candidates.push(candidate(familiar, index++, { genres: ['Rock'] }));

  const store = createStore();
  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: familiar.mbid, name: familiar.name, score: 5 }],
      preferredGenres: [{ name: 'Rock', score: 3 }],
    })),
    graph: createGraph(snapshotData),
    discovery: createDiscovery(candidates),
    provider: createProvider(),
  });

  const result = await engine.generate('new_horizons');
  assert.equal(result.result, 'updated');
  const items = store._current('new_horizons').items;
  assert.ok(items.length > 0);
  assert.ok(items.some((item) => item.reason.text === 'least-familiar'));
  assert.equal(items.some((item) => item.recordingId === 10 || item.recordingId === 12), false);
  assert.ok(maxArtistCount(items) <= 2);
});

test('weekly_discoveries excludes recording ids from previous versions and uses weekly mode', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };
  const oldArtist = { key: 'old', mbid: 'artist-old', name: 'Old' };

  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: artistA.mbid, name: artistA.name }],
    recordings: [{ id: 10, mbid: 'rec-a-1', title: 'Known' }],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
  });

  const candidates = [];
  let index = 0;
  for (let i = 0; i < 10; i++) {
    const artist = { key: 'n' + i, mbid: 'artist-n-' + i, name: 'New ' + i };
    candidates.push(candidate(artist, index++, { genres: i % 2 ? ['Jazz'] : ['Electronic'] }));
  }
  // The engine maps this MusicBrainz recording to internal id 401 and must
  // exclude it because the previous version already contained it.
  candidates.push(candidate(oldArtist, index++, { id: 'rec-old-401', title: 'Old discovery' }));

  const store = createStore();
  store._seedVersion('weekly_discoveries', [{
    recordingId: 401,
    provider: 'zvuk',
    providerTrackId: 'zvuk-rec-old-401',
    providerParentId: '',
    position: 1,
    source: 'listenbrainz',
    reason: { codes: ['listenbrainz'] },
    confidence: 'metadata',
    availability: 'available',
    track: { id: 'z-old', title: 'Old discovery', artist: oldArtist.name, source: 'zvuk' },
  }]);

  const discovery = createDiscovery(candidates);
  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
    })),
    graph: createGraph(snapshotData, { 'musicbrainz:rec-old-401': 401 }),
    discovery,
    provider: createProvider(),
  });

  const result = await engine.generate('weekly_discoveries');
  assert.equal(result.result, 'updated');
  const version = store._current('weekly_discoveries');
  const items = version.items;
  assert.ok(items.length > 0 && items.length <= 30);
  assert.ok(items.length >= 5, 'weekly fill is not truncated by genre diversity');
  assert.equal(items.some((item) => item.recordingId === 401), false, 'history recording excluded');
  assert.equal(items.some((item) => item.track.title === 'Old discovery'), false);
  assert.ok(items.every((item) => item.reason.codes.includes('weekly-discovery')));
  assert.ok(maxArtistCount(items) <= 2);
  assert.equal(store._versionCount('weekly_discoveries'), 2);
  assert.equal(discovery.calls.recommend.length, 1);
  assert.equal(discovery.calls.recommend[0].mode, 'medium');
  assert.ok(discovery.calls.recommend[0].seedIds.length <= 4);
});

test('local fallback works for an insufficient profile and never stores paths', async () => {
  const localTracks = [
    {
      id: 'local-1',
      title: 'Local one',
      artist: 'Local Hero',
      album: 'Home',
      duration: 120,
      format: 'MP3',
      cover: 'https://images.example/local.jpg',
      path: 'C:\\Music\\local-one.mp3',
      folder: 'C:\\Music',
    },
    {
      id: 'local-2',
      title: 'Local two',
      artist: 'Local Hero',
      album: 'Home',
      duration: 90,
      format: 'FLAC',
      path: 'C:\\Music\\local-two.flac',
    },
  ];

  const store = createStore();
  const discovery = createDiscovery([]);
  const provider = createProvider();
  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      sufficient: false,
      preferredArtists: [{ id: 1, name: 'Local Hero', score: 1 }],
    })),
    graph: createGraph(snapshot()),
    discovery,
    provider,
    localLibrary: createLocalLibrary(localTracks),
  });

  const result = await engine.generate('mix_day');
  assert.equal(result.result, 'updated');
  assert.equal(result.personalization, 'insufficient-profile');
  assert.equal(discovery.calls.recommend.length, 0, 'no Discovery call without seeds');
  assert.equal(provider.calls.local.length, 2);

  for (const call of provider.calls.local) {
    assert.equal(call.track.path, undefined, 'path is not passed to the provider');
    assert.equal(call.track.folder, undefined);
  }

  const items = store._current('mix_day').items;
  assert.ok(items.length > 0);
  for (const item of items) {
    assert.equal(item.source, 'local');
    assert.ok(item.reason.codes.includes('local-library'));
    assert.equal(item.track.path, undefined, 'track path is not stored');
    assert.equal(item.track.folder, undefined);
  }
  const serialized = JSON.stringify(items);
  assert.equal(serialized.includes('C:\\\\'), false, 'no Windows absolute path');
  assert.equal(serialized.includes('local-one.mp3'), false);
  assert.equal(store._statuses.at(-1).personalization, 'insufficient-profile');
});

test('no seeds and no local library fails without creating a version', async () => {
  const store = createStore();
  const discovery = createDiscovery([]);
  const engine = makeEngine({
    store,
    taste: createTaste(profile({ sufficient: false })),
    graph: createGraph(snapshot()),
    discovery,
    provider: createProvider(),
    localLibrary: createLocalLibrary([]),
  });

  const result = await engine.generate('new_horizons');
  assert.equal(result.result, 'failed');
  assert.equal(result.version, null);
  assert.equal(result.matched, 0);
  assert.ok(result.errors.includes('no-seeds'));
  assert.ok(result.errors.includes('local-library-empty'));
  assert.equal(store._versionCount('new_horizons'), 0);
  assert.equal(store._createVersionCalls(), 0);
  assert.equal(store._statuses.at(-1).status, 'error');
  const run = store._runs.at(-1);
  assert.equal(run.result, 'failed');
  assert.equal(run.matched, 0);
  assert.equal(run.versionId, null);
  assert.ok(run.errors.includes('no-seeds'));
});

test('a provider with zero playable items keeps the previous version', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };
  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: artistA.mbid, name: artistA.name }],
    recordings: [{ id: 10, mbid: 'rec-a-1', title: 'Known' }],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
  });

  const store = createStore();
  const previous = store._seedVersion('mix_day', [{
    recordingId: 701,
    provider: 'zvuk',
    providerTrackId: 'zvuk-701',
    providerParentId: '',
    position: 1,
    source: 'listenbrainz',
    reason: { codes: ['listenbrainz'] },
    confidence: 'metadata',
    availability: 'available',
    track: { id: 'z-701', title: 'Previous good item', artist: 'Old', source: 'zvuk' },
  }]);

  const candidates = [];
  for (let i = 0; i < 5; i++) {
    const artist = { key: 'x' + i, mbid: 'artist-x-' + i, name: 'X ' + i };
    candidates.push(candidate(artist, i, { recordingId: 801 + i }));
  }

  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
    })),
    graph: createGraph(snapshotData),
    discovery: createDiscovery(candidates),
    provider: createProvider({ failDiscovery: true }),
  });

  const result = await engine.generate('mix_day');
  assert.equal(result.result, 'failed');
  assert.equal(result.matched, 0);
  assert.ok(result.candidates > 0);
  assert.ok(result.errors.some((error) => error.startsWith('unavailable:')));
  assert.equal(store._versionCount('mix_day'), 1, 'previous version is kept');
  assert.equal(store._current('mix_day').id, previous.id);
  assert.equal(store._statuses.at(-1).status, 'error');
  const run = store._runs.at(-1);
  assert.equal(run.result, 'failed');
  assert.equal(run.matched, 0);
  assert.equal(run.versionId, null);
});

test('pins, exclusions and ordered positions are applied before commit', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };

  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: artistA.mbid, name: artistA.name }],
    recordings: [{ id: 10, mbid: 'rec-a-1', title: 'Known' }],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
  });

  const store = createStore();
  store._seedVersion('mix_day', [{
    recordingId: 900,
    provider: 'zvuk',
    providerTrackId: 'zvuk-900',
    providerParentId: '',
    position: 1,
    source: 'listenbrainz',
    reason: { codes: ['listenbrainz'] },
    confidence: 'metadata',
    availability: 'available',
    track: { id: 'z-900', title: 'Pinned from previous version', artist: 'Pinned', source: 'zvuk' },
  }]);
  store._setOverrides('mix_day', [
    { recording_id: 900, action: 'pinned', position: null },
    { recording_id: 301, action: 'excluded', position: null },
    { recording_id: 303, action: 'ordered', position: 1 },
  ]);

  const candidates = [];
  for (let i = 0; i < 6; i++) {
    const artist = { key: 'c' + i, mbid: 'artist-c-' + i, name: 'Candidate ' + i };
    candidates.push(candidate(artist, i, { recordingId: 301 + i }));
  }

  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
    })),
    graph: createGraph(snapshotData),
    discovery: createDiscovery(candidates),
    provider: createProvider(),
  });

  const result = await engine.generate('mix_day');
  assert.equal(result.result, 'updated');
  const version = store._current('mix_day');
  const items = version.items;

  assert.equal(items[0].recordingId, 900, 'pinned item is first');
  assert.ok(items[0].reason.codes.includes('pinned'));
  assert.equal(items.some((item) => item.recordingId === 301), false, 'excluded item absent');
  assert.equal(items.findIndex((item) => item.recordingId === 303), 1,
    'ordered item follows the pinned slot');
  assert.deepEqual(items.map((item) => item.position), items.map((_, i) => i + 1));
  assert.equal(store.get('mix_day').overrides.length, 3, 'user overrides are preserved');
});

test('cancellation does not change the version or playlist status', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };
  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: artistA.mbid, name: artistA.name }],
    recordings: [{ id: 10, mbid: 'rec-a-1', title: 'Known' }],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
  });

  // Signal already aborted before any work begins.
  {
    const store = createStore();
    const controller = new AbortController();
    controller.abort();
    const engine = makeEngine({
      store,
      taste: createTaste(profile({
        preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
      })),
      graph: createGraph(snapshotData),
      discovery: createDiscovery([]),
      provider: createProvider(),
    });
    const result = await engine.generate('mix_day', { signal: controller.signal });
    assert.equal(result.result, 'cancelled');
    assert.equal(result.version, null);
    assert.equal(store._versionCount('mix_day'), 0);
    assert.equal(store._statuses.length, 0, 'no status change on cancel');
    assert.equal(store._runs.at(-1).result, 'cancelled');
  }

  // Signal aborted while resolving the first provider item.
  {
    const store = createStore();
    const controller = new AbortController();
    const candidates = [];
    for (let i = 0; i < 5; i++) {
      const artist = { key: 'x' + i, mbid: 'artist-x-' + i, name: 'X ' + i };
      candidates.push(candidate(artist, i, { recordingId: 601 + i }));
    }
    const engine = makeEngine({
      store,
      taste: createTaste(profile({
        preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
      })),
      graph: createGraph(snapshotData),
      discovery: createDiscovery(candidates),
      provider: createProvider({ controller, abortAfter: 1 }),
    });
    const result = await engine.generate('mix_day', { signal: controller.signal });
    assert.equal(result.result, 'cancelled');
    assert.equal(result.version, null);
    assert.equal(store._versionCount('mix_day'), 0);
    assert.equal(store._statuses.length, 0);
    const run = store._runs.at(-1);
    assert.equal(run.result, 'cancelled');
    assert.equal(run.versionId, null);
    assert.ok(run.candidates > 0);
  }
});

test('discovery candidates are bounded to thirty and never become a huge run', async () => {
  const artistA = { key: 'a', mbid: 'artist-a', name: 'Alpha' };
  const snapshotData = snapshot({
    artists: [{ id: 1, mbid: artistA.mbid, name: artistA.name }],
    recordings: [{ id: 10, mbid: 'rec-a-1', title: 'Known' }],
    recordingArtists: [{ recording_id: 10, artist_id: 1 }],
    events: [{ id: 'e1', type: 'complete', recording_id: 10, created_at: '2025-12-30T00:00:00Z' }],
  });

  const candidates = [];
  for (let i = 0; i < 100; i++) {
    const artist = { key: 'n' + i, mbid: 'artist-n-' + i, name: 'Name ' + i };
    candidates.push(candidate(artist, i, { recordingId: 1000 + i }));
  }

  const store = createStore();
  const engine = makeEngine({
    store,
    taste: createTaste(profile({
      preferredArtists: [{ id: 1, mbid: artistA.mbid, name: artistA.name, score: 4 }],
    })),
    graph: createGraph(snapshotData),
    discovery: createDiscovery(candidates),
    provider: createProvider(),
  });

  const result = await engine.generate('mix_day');
  assert.equal(result.result, 'updated');
  assert.ok(result.candidates <= 30);
  assert.ok(result.matched <= 30);
  assert.ok(store._current('mix_day').items.length <= 30);
  assert.ok(store._runs.at(-1).candidates <= 30);
  assert.equal(store._runs.at(-1).matched, result.matched);
});

test('the default config exposes the four documented smart playlist types', () => {
  assert.deepEqual(Object.keys(CONFIG.rules).sort(), [
    'around_favorite', 'mix_day', 'new_horizons', 'weekly_discoveries',
  ]);
  assert.equal(SYSTEM_PLAYLISTS.length, 4);
  assert.ok(SYSTEM_PLAYLISTS.some((entry) => entry.system_key === 'mix_day'));
  assert.ok(SYSTEM_PLAYLISTS.every((entry) => entry.type === 'smart'));
});
