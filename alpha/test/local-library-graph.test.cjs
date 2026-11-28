'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openMusicGraph } = require('../src/graph/index.cjs');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { SCHEMA_VERSION, migrations } = require('../src/graph/schema.cjs');

const NOW = '2026-01-01T00:00:00.000Z';

function profileDir(t) {
  const profile = mkdtempSync(path.join(tmpdir(), 'orbita-local-graph-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  return profile;
}

function seededGraph(t) {
  const profile = profileDir(t);
  const graph = openMusicGraph({ profileDir: profile });
  assert.equal(graph.available, true);
  return { profile, graph };
}

function databaseFile(profile) {
  return path.join(profile, 'music-graph.sqlite');
}

function inspect(profile, work) {
  const database = openGraphDatabase(databaseFile(profile));
  try {
    assert.equal(database.status.available, true);
    return work(database);
  } finally {
    database.close();
  }
}

function local(id, title, artist, album, duration, format, extra = {}) {
  return { id, title, artist, album, duration, format, ...extra };
}

const EMPTY_SYNC = { added: 0, updated: 0, removed: 0, unchanged: 0, linked: 0 };

test('local library sync links recordings, artists and provider mappings without storing paths', (t) => {
  const { profile, graph } = seededGraph(t);
  const secretFolder = 'C:\\OrbitaSecret\\Collection';
  const secretFile = 'Alpha Track.flac';

  // A play event that happened before the local library was linked.
  assert.equal(graph.recordPlayback({
    type: 'play', trackId: 'local-aaa', provider: 'local',
    title: 'Alpha', artist: 'Artist One', dedupeKey: 'before-sync',
  }), true);

  const result = graph.syncLocalLibrary([
    local('local-aaa', 'Alpha', 'Artist One', 'First Album', 210.5, 'flac', {
      path: path.join(secretFolder, secretFile),
      fileName: secretFile,
      cover: 'volna-media://cover/0123456789abcdef',
      source: 'local',
    }),
    local('local-bbb', 'Beta', 'Artist Two', 'Second Album', 0, 'mp3', {
      path: path.join(secretFolder, 'Beta.mp3'),
      fileName: 'Beta.mp3',
    }),
  ]);
  assert.deepEqual(result, { added: 2, updated: 0, removed: 0, unchanged: 0, linked: 2 });

  const stats = graph.stats();
  assert.equal(stats.schemaVersion, SCHEMA_VERSION);
  assert.equal(stats.counts.artists, 2);
  assert.equal(stats.counts.recordings, 2);
  assert.equal(stats.counts.localTracks, 2);
  assert.equal(stats.counts.mappings, 2);
  assert.equal(stats.counts.relations, 2);
  assert.equal(stats.counts.events, 1);

  graph.close();

  // After a clean checkpoint the database must not contain any file path,
  // file name or cover URL from the supplied local items.
  const bytes = readFileSync(databaseFile(profile));
  for (const forbidden of ['OrbitaSecret', secretFile, 'Beta.mp3', 'volna-media://cover']) {
    assert.equal(bytes.includes(Buffer.from(forbidden)), false, 'database contains ' + forbidden);
  }

  inspect(profile, (database) => {
    const alpha = database.prepare(`SELECT local_id, recording_id, artist_id, title, artist, album,
      duration_ms, format FROM local_track WHERE local_id = 'local-aaa'`).get();
    const beta = database.prepare(`SELECT local_id, recording_id, artist_id, title, artist, album,
      duration_ms, format FROM local_track WHERE local_id = 'local-bbb'`).get();
    assert.equal(alpha.title, 'Alpha');
    assert.equal(alpha.artist, 'Artist One');
    assert.equal(alpha.album, 'First Album');
    assert.equal(alpha.duration_ms, 210_500);
    assert.equal(alpha.format, 'FLAC');
    assert.equal(beta.duration_ms, null);
    assert.equal(beta.format, 'MP3');
    assert.ok(alpha.recording_id);
    assert.ok(alpha.artist_id);

    const recording = database.prepare('SELECT title, duration_ms, source_key FROM recording WHERE id = ?')
      .get(alpha.recording_id);
    assert.deepEqual({ ...recording }, { title: 'Alpha', duration_ms: 210_500, source_key: 'local:local-aaa' });

    // The earlier event is backfilled by the new local provider mapping.
    const event = database.prepare("SELECT recording_id FROM user_event WHERE dedupe_key = 'before-sync'").get();
    assert.equal(event.recording_id, alpha.recording_id);

    const mapping = database.prepare(`SELECT entity_id, provider_parent_id, basis, confidence
      FROM provider_mapping WHERE provider = 'local' AND provider_id = 'local-aaa'`).get();
    assert.deepEqual({ ...mapping }, {
      entity_id: alpha.recording_id, provider_parent_id: '', basis: 'file-metadata', confidence: 'metadata',
    });

    const relation = database.prepare(`SELECT subject_id, predicate, object_id, basis, confidence
      FROM relation WHERE source = 'local-library' AND object_id = ?`).get(alpha.recording_id);
    assert.deepEqual({ ...relation }, {
      subject_id: alpha.artist_id, predicate: 'performed', object_id: alpha.recording_id,
      basis: 'file-metadata', confidence: 'metadata',
    });
    const evidence = database.prepare(`SELECT evidence_key FROM relation_evidence WHERE relation_id =
      (SELECT id FROM relation WHERE source = 'local-library' AND object_id = ?)`).get(alpha.recording_id);
    assert.equal(evidence.evidence_key, 'local:local-aaa');
  });
});

test('re-syncing identical local metadata writes no new rows and stays defensive', (t) => {
  const { graph } = seededGraph(t);
  const items = [
    local('local-one', 'One', 'Artist', 'Album', 100, 'flac'),
    local('local-two', 'Two', 'Artist', 'Album', 200, 'mp3'),
  ];
  assert.deepEqual(graph.syncLocalLibrary(items), { added: 2, updated: 0, removed: 0, unchanged: 0, linked: 2 });
  const before = graph.stats().counts;

  assert.deepEqual(graph.syncLocalLibrary(items), { added: 0, updated: 0, removed: 0, unchanged: 2, linked: 0 });
  assert.deepEqual(graph.stats().counts, before);
  assert.deepEqual(graph.syncLocalLibrary(null), EMPTY_SYNC);
  assert.deepEqual(graph.syncLocalLibrary([{ id: 'not-a-local-id', title: 'Ignored' }]), EMPTY_SYNC);
  assert.deepEqual(graph.stats().counts, before);
  graph.close();
});

test('metadata updates reuse the same recording and local track, including artist changes', (t) => {
  const { profile, graph } = seededGraph(t);
  assert.deepEqual(graph.syncLocalLibrary([
    local('local-aaa', 'Alpha', 'Artist One', 'First Album', 100, 'flac'),
  ]), { added: 1, updated: 0, removed: 0, unchanged: 0, linked: 1 });

  const first = inspect(profile, (database) => database.prepare(
    `SELECT local_id, recording_id, artist_id, created_at FROM local_track WHERE local_id = 'local-aaa'`,
  ).get());

  assert.deepEqual(graph.syncLocalLibrary([
    local('local-aaa', 'Alpha Two', 'Artist One', 'Second Album', 205, 'flac'),
  ]), { added: 0, updated: 1, removed: 0, unchanged: 0, linked: 0 });

  inspect(profile, (database) => {
    const row = database.prepare(`SELECT local_id, recording_id, artist_id, title, album, duration_ms,
      created_at, updated_at FROM local_track WHERE local_id = 'local-aaa'`).get();
    assert.equal(row.local_id, first.local_id);
    assert.equal(row.recording_id, first.recording_id);
    assert.equal(row.artist_id, first.artist_id);
    assert.equal(row.title, 'Alpha Two');
    assert.equal(row.album, 'Second Album');
    assert.equal(row.duration_ms, 205_000);
    assert.equal(row.created_at, first.created_at);
    assert.ok(row.updated_at >= first.created_at);

    const recording = database.prepare('SELECT title, duration_ms FROM recording WHERE id = ?')
      .get(first.recording_id);
    assert.deepEqual({ ...recording }, { title: 'Alpha Two', duration_ms: 205_000 });
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM recording').get().n, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM local_track').get().n, 1);
  });

  // A changed artist replaces the previous file-metadata credit.
  assert.deepEqual(graph.syncLocalLibrary([
    local('local-aaa', 'Alpha Two', 'Artist Two', 'Second Album', 205, 'flac'),
  ]), { added: 0, updated: 1, removed: 0, unchanged: 0, linked: 0 });

  inspect(profile, (database) => {
    const row = database.prepare(`SELECT recording_id, artist_id, artist FROM local_track
      WHERE local_id = 'local-aaa'`).get();
    assert.equal(row.recording_id, first.recording_id);
    assert.notEqual(row.artist_id, first.artist_id);
    assert.equal(row.artist, 'Artist Two');
    const relations = database.prepare(`SELECT subject_id FROM relation
      WHERE source = 'local-library' AND object_type = 'recording' AND object_id = ?`)
      .all(first.recording_id);
    assert.deepEqual(relations.map((entry) => entry.subject_id), [row.artist_id]);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM recording').get().n, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM local_track').get().n, 1);
  });
  graph.close();
});

test('the same title never merges different local files into one recording', (t) => {
  const { profile, graph } = seededGraph(t);
  const result = graph.syncLocalLibrary([
    local('local-a', 'Echo', 'Artist A', 'Album', 100, 'flac'),
    local('local-b', 'Echo', 'Artist B', 'Album', 100, 'flac'),
    local('local-c', 'Echo', 'Artist A', 'Album', 130, 'mp3'),
  ]);
  assert.deepEqual(result, { added: 3, updated: 0, removed: 0, unchanged: 0, linked: 3 });

  const stats = graph.stats().counts;
  assert.equal(stats.recordings, 3);
  assert.equal(stats.localTracks, 3);
  assert.equal(stats.mappings, 3);
  assert.equal(stats.artists, 2);

  inspect(profile, (database) => {
    const rows = database.prepare(`SELECT local_id, recording_id FROM local_track ORDER BY local_id`).all();
    assert.equal(new Set(rows.map((row) => row.recording_id)).size, 3);
    const titles = database.prepare('SELECT title, COUNT(*) AS n FROM recording GROUP BY title').all();
    assert.deepEqual(titles.map((row) => ({ ...row })), [{ title: 'Echo', n: 3 }]);
    const keys = database.prepare('SELECT source_key FROM recording ORDER BY source_key').all()
      .map((row) => row.source_key);
    assert.deepEqual(keys, ['local:local-a', 'local:local-b', 'local:local-c']);
  });
  graph.close();
});

test('removing a local file drops catalogue links but keeps history and the recording', (t) => {
  const { profile, graph } = seededGraph(t);
  assert.deepEqual(graph.syncLocalLibrary([
    local('local-aaa', 'Alpha', 'Artist One', 'Album', 100, 'flac'),
    local('local-bbb', 'Beta', 'Artist Two', 'Album', 200, 'mp3'),
  ]), { added: 2, updated: 0, removed: 0, unchanged: 0, linked: 2 });

  const removed = inspect(profile, (database) => database.prepare(
    `SELECT recording_id FROM local_track WHERE local_id = 'local-aaa'`,
  ).get());
  assert.equal(graph.recordFavorite({ id: 'local-aaa', title: 'Alpha', artist: 'Artist One' }, true), true);
  assert.equal(graph.stats().counts.ratings, 1);
  assert.equal(graph.stats().counts.events, 1);

  assert.deepEqual(graph.syncLocalLibrary([
    local('local-bbb', 'Beta', 'Artist Two', 'Album', 200, 'mp3'),
  ]), { added: 0, updated: 0, removed: 1, unchanged: 1, linked: 0 });

  const stats = graph.stats().counts;
  assert.equal(stats.localTracks, 1);
  assert.equal(stats.mappings, 1);
  assert.equal(stats.recordings, 2);
  assert.equal(stats.ratings, 1);
  assert.equal(stats.events, 1);

  inspect(profile, (database) => {
    assert.equal(database.prepare(
      "SELECT COUNT(*) AS n FROM local_track WHERE local_id = 'local-aaa'",
    ).get().n, 0);
    assert.equal(database.prepare(
      "SELECT COUNT(*) AS n FROM provider_mapping WHERE provider = 'local' AND provider_id = 'local-aaa'",
    ).get().n, 0);
    assert.equal(database.prepare(
      "SELECT COUNT(*) AS n FROM relation WHERE source = 'local-library' AND object_id = ?",
    ).get(removed.recording_id).n, 0);
    assert.equal(database.prepare(
      "SELECT COUNT(*) AS n FROM provider_mapping WHERE provider = 'local' AND provider_id = 'local-bbb'",
    ).get().n, 1);

    const recording = database.prepare('SELECT source_key FROM recording WHERE id = ?').get(removed.recording_id);
    assert.equal(recording.source_key, 'local:local-aaa');
    assert.equal(database.prepare(
      "SELECT entity_id FROM rating WHERE entity_type = 'recording' AND source = 'player'",
    ).get().entity_id, removed.recording_id);
    const event = database.prepare(
      "SELECT recording_id FROM user_event WHERE provider = 'local' AND provider_track_id = 'local-aaa'",
    ).get();
    assert.equal(event.recording_id, removed.recording_id);
  });

  // Removing the final file clears the catalogue links but not the history.
  assert.deepEqual(graph.syncLocalLibrary([]), { added: 0, updated: 0, removed: 1, unchanged: 0, linked: 0 });
  const finalCounts = graph.stats().counts;
  assert.equal(finalCounts.localTracks, 0);
  assert.equal(finalCounts.mappings, 0);
  assert.equal(finalCounts.recordings, 2);
  assert.equal(finalCounts.ratings, 1);
  assert.equal(finalCounts.events, 1);
  graph.close();
});

function buildVersionTwo(file) {
  const raw = new DatabaseSync(file);
  try {
    raw.exec('PRAGMA journal_mode = WAL');
    for (const migration of migrations.filter((entry) => entry.version <= 2)) {
      raw.exec(migration.sql);
      raw.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)')
        .run(migration.version, NOW);
    }
    raw.exec('PRAGMA user_version = 2');
    raw.prepare(`INSERT INTO artist(mbid, name, name_key, disambiguation, created_at, updated_at)
      VALUES(NULL, 'Legacy Artist', 'legacy artist', '', ?, ?)`).run(NOW, NOW);
    raw.prepare(`INSERT INTO recording(mbid, title, title_key, disambiguation, duration_ms, created_at, updated_at)
      VALUES(NULL, 'Legacy Song', 'legacy song', '', 123000, ?, ?)`).run(NOW, NOW);
    raw.prepare(`INSERT INTO provider_mapping(entity_type, entity_id, provider, provider_id, basis,
      confidence, created_at, last_confirmed_at, confirmations)
      VALUES('recording', 1, 'local', 'local-legacy', 'file-metadata', 'metadata', ?, ?, 1)`).run(NOW, NOW);
    raw.prepare(`INSERT INTO rating(entity_type, entity_id, source, value, created_at, updated_at)
      VALUES('recording', 1, 'player', 1, ?, ?)`).run(NOW, NOW);
    raw.prepare(`INSERT INTO user_event(type, entity_type, entity_id, recording_id, provider,
      provider_track_id, created_at, detail)
      VALUES('play', 'recording', 1, 1, 'local', 'local-legacy', ?, '{}')`).run(NOW);
  } finally {
    raw.close();
  }
}

test('a v2 database upgrades to the current schema without losing rows', (t) => {
  const profile = profileDir(t);
  const file = databaseFile(profile);
  buildVersionTwo(file);

  const database = openGraphDatabase(file);
  try {
    assert.equal(database.status.available, true);
    assert.equal(database.status.created, false);
    assert.equal(database.status.schemaVersion, SCHEMA_VERSION);
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const versions = database.prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all().map((row) => row.version);
    assert.deepEqual(versions, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));

    const columns = database.prepare('PRAGMA table_info(recording)').all().map((row) => row.name);
    assert.ok(columns.includes('source_key'));
    assert.ok(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_track'",
    ).get());
    assert.ok(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'recording_source_key'",
    ).get());
    const identity = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'recording_local_identity'",
    ).get();
    assert.match(identity.sql, /source_key IS NULL/);

    // Existing entities, mappings, ratings and events are preserved.
    assert.equal(database.prepare('SELECT name FROM artist WHERE name_key = ?').get('legacy artist').name,
      'Legacy Artist');
    const recording = database.prepare('SELECT title, duration_ms, source_key FROM recording WHERE id = 1').get();
    assert.deepEqual({ ...recording }, { title: 'Legacy Song', duration_ms: 123_000, source_key: null });
    assert.equal(database.prepare(
      "SELECT entity_id FROM provider_mapping WHERE provider = 'local' AND provider_id = 'local-legacy'",
    ).get().entity_id, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM rating').get().n, 1);
    assert.equal(database.prepare('SELECT recording_id FROM user_event').get().recording_id, 1);

    // The scoped identity index now allows a source-keyed local row with the same title.
    database.prepare(`INSERT INTO recording(source_key, title, title_key, disambiguation, duration_ms,
      created_at, updated_at) VALUES('local:local-new', 'Legacy Song', 'legacy song', '', 123000, ?, ?)`)
      .run(NOW, NOW);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM recording').get().n, 2);
  } finally {
    database.close();
  }

  assert.equal(existsSync(path.join(profile, 'music-graph.backup-v2.sqlite')), true);
});
