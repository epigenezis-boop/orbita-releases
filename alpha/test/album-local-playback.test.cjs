'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { GraphRepository } = require('../src/graph/repository.cjs');
const { createAlbumStore, sanitizeAlbum } = require('../src/albums/store.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orbita-album-local-'));
  const database = openGraphDatabase(path.join(directory, 'music-graph.sqlite'));
  const repository = new GraphRepository(database);
  const store = createAlbumStore(database, repository);
  t.after(() => {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { database, repository, store };
}

test('a local album keeps local ids and a local provider through commit and readback', (t) => {
  const { repository, store } = fixture(t);
  repository.syncLocalLibrary([
    { id: 'local-one', title: 'First', artist: 'Local Artist', album: 'Local Album', durationMs: 120000, format: 'flac' },
    { id: 'local-two', title: 'Second', artist: 'Local Artist', album: 'Local Album', durationMs: 180000, format: 'flac' },
  ]);
  const candidates = store.localAlbumCandidates(10);
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  const tracks = store.localAlbumTracks('Local Album', 'Local Artist');
  assert.deepEqual(tracks.map((track) => track.id), ['local-one', 'local-two']);
  const album = {
    releaseGroupId: candidate.groupId,
    releaseId: null,
    title: candidate.title,
    artist: 'Local Artist',
    edition: 'local',
    editionLabel: 'Локальный альбом · порядок не подтверждён',
    availability: 'unconfirmed',
    provider: 'local',
    providerAlbumId: '',
    trackCount: tracks.length,
    tracks,
  };
  const sanitized = sanitizeAlbum(album);
  assert.equal(sanitized.provider, 'local');
  assert.deepEqual(sanitized.tracks.map((track) => track.id), ['local-one', 'local-two']);
  assert.ok(sanitized.tracks.every((track) => track.available === true));

  store.commit('may_like', [album], { source: 'test' });
  const shelf = store.shelf('may_like');
  const stored = shelf.items[0].album;
  assert.equal(stored.provider, 'local');
  assert.deepEqual(stored.tracks.map((track) => track.id), ['local-one', 'local-two']);
  assert.equal(shelf.items[0].availability, 'unconfirmed');
});

test('sanitizeAlbum still rejects paths, stream URLs and non-local string ids', () => {
  const sanitized = sanitizeAlbum({
    releaseGroupId: 1,
    title: 'Album',
    provider: 'local',
    cover: 'file:///C:/secret.jpg',
    tracks: [
      { id: 'local-ok', title: 'Local', available: true },
      { id: '../../etc/passwd', title: 'Bad' },
      { id: 'https://example.test/stream', title: 'Stream' },
    ],
  });
  assert.equal(sanitized.cover, '');
  assert.deepEqual(sanitized.tracks.map((track) => track.id), ['local-ok', '', '']);
});
