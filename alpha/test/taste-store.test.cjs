'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { GraphRepository } = require('../src/graph/repository.cjs');
const { loadTasteData } = require('../src/taste/store.cjs');

const mbid = '55fda018-552c-4616-aced-2b4f7065e4a7';
const artistMbid = '00a9f935-ba93-4fc8-a33a-993abe9c936b';

test('taste snapshot is bounded, sanitized and joins only relevant graph rows', (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-taste-store-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const database = openGraphDatabase(path.join(profile, 'music-graph.sqlite'));
  const repository = new GraphRepository(database);
  const artist = repository.upsertArtist({ id: artistMbid, name: 'Nightwish' });
  const recording = repository.upsertRecording({ mbid, title: 'Crownless', durationMs: 269000 });
  repository.link({ subjectType: 'artist', subjectId: artist, predicate: 'performed',
    objectType: 'recording', objectId: recording, source: 'musicbrainz', evidenceKey: 'credit' });
  repository.tagEntity({ entityType: 'recording', entityId: recording, name: 'Symphonic Metal',
    kind: 'genre', source: 'musicbrainz', confidence: 'tagged' });
  repository.mapProvider({ entityType: 'recording', entityId: recording, provider: 'zvuk',
    providerId: '83', confidence: 'metadata' });
  repository.recordPlayback({ type: 'play', trackId: '83', title: 'Crownless', artist: 'Nightwish',
    provider: 'zvuk', dedupeKey: 'e1' });
  repository.recordFavorite({ id: '83', title: 'Crownless', artist: 'Nightwish' }, true);
  repository.syncLocalLibrary([
    { id: 'local-a', title: 'Local tone', artist: 'Local artist', album: 'Local album',
      duration: 30, format: 'WAV' },
  ]);
  repository.recordPlayback({ type: 'play', trackId: 'local-a', title: 'Local tone',
    artist: 'Local artist', provider: 'local', dedupeKey: 'e2' });

  const data = loadTasteData(database);
  assert.ok(data.events.length >= 2);
  assert.equal(data.counts.localEvents, 1);
  assert.equal(data.counts.zvukEvents, 2);
  assert.ok(data.counts.localTracks >= 1);
  assert.ok(data.recordingTags.some((tag) => tag.name === 'Symphonic Metal' && tag.kind === 'genre'));
  assert.ok(data.recordings.some((entry) => entry.mbid === mbid));
  assert.ok(data.recordingArtists.some((entry) => entry.recording_id === recording && entry.artist_id === artist));
  assert.ok(data.ratings.some((rating) => rating.entity_id === recording && rating.value === 1));
  assert.equal(JSON.stringify(data).includes(profile), false, 'no absolute profile path');
  assert.equal(JSON.stringify(data).includes('C:\\\\'), false, 'no Windows absolute path');

  const bounded = loadTasteData(database, { maxEvents: 1, now: Date.now() + 1000 });
  assert.equal(bounded.events.length, 1);
  assert.equal(bounded.counts.events, data.counts.events);
  database.close();
});
