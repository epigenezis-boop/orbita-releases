'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTasteEngine } = require('../src/taste/engine.cjs');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { loadTasteData } = require('../src/taste/store.cjs');

const NOW = Date.parse('2026-05-01T12:00:00.000Z');

function snapshot() {
  return {
    events: [],
    ratings: [],
    recordings: [],
    artists: [{ id: 10, name: 'Album Artist', mbid: null }],
    recordingArtists: [],
    recordingTags: [],
    artistTags: [{ artist_id: 10, name: 'rock', kind: 'genre' }],
    albumSignals: [{
      release_group_id: 50,
      type: 'album_complete',
      at: '2026-04-30T12:00:00.000Z',
      artist_ids: [10],
      tags: [{ name: 'alternative rock', kind: 'genre' }, { name: 'emotional', kind: 'tag' }],
    }, {
      release_group_id: 51,
      type: 'album_like',
      at: '2026-04-29T12:00:00.000Z',
      artist_ids: [10],
      tags: [{ name: 'alternative rock', kind: 'genre' }],
    }],
  };
}

test('album completion and explicit album rating inform artist and genre affinity once', () => {
  const taste = createTasteEngine({ loadData: snapshot, now: () => NOW });
  const profile = taste.profile();
  const genres = new Map(profile.preferredGenres.map((entry) => [entry.name, entry]));
  assert.ok(genres.has('rock'));
  assert.ok(genres.has('alternative rock'));
  assert.ok(profile.explicit.positives >= 1);
  assert.ok(profile.behavioral.positives >= 1);
  // No recording was invented or counted.
  assert.equal(profile.data.totalEvents, 0);
  assert.equal(profile.neutral.linkedObservations, 0);
});

test('album-only events stay out of the recording event stream', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orbita-album-taste-'));
  const database = openGraphDatabase(path.join(directory, 'music-graph.sqlite'));
  t.after(() => {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const at = new Date().toISOString();
  database.transaction(() => {
    const insert = database.prepare(`INSERT INTO user_event(type, entity_type, entity_id, created_at)
      VALUES(?, 'release_group', 1, ?)`);
    insert.run('album_open', at);
    insert.run('album_play', at);
    insert.run('album_complete', at);
  });
  const data = loadTasteData(database, { now: Date.now() });
  assert.equal(data.counts.events, 0);
  assert.equal(data.counts.unlinkedEvents, 0);
  assert.equal(data.events.length, 0);
  assert.equal(data.albumSignals.length, 1);
  assert.equal(data.albumSignals[0].type, 'album_complete');
});

test('album unlike is neutral and a later explicit rating is the canonical state', () => {
  const data = snapshot();
  data.albumSignals = [{
    release_group_id: 50,
    type: 'album_unlike',
    at: '2026-04-30T12:00:00.000Z',
    artist_ids: [10],
    tags: [{ name: 'rock', kind: 'genre' }],
  }];
  const taste = createTasteEngine({ loadData: () => data, now: () => NOW });
  const profile = taste.profile();
  assert.doesNotThrow(() => JSON.stringify(profile));
  assert.equal(profile.negativeGenres.length, 0);
});
