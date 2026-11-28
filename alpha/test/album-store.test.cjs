'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { openGraphDatabase } = require('../src/graph/database.cjs');
const { GraphRepository } = require('../src/graph/repository.cjs');
const { SCHEMA_VERSION, migrations } = require('../src/graph/schema.cjs');
const { createAlbumStore, safeCover } = require('../src/albums/store.cjs');

const NOW = '2026-01-01T00:00:00.000Z';
const GROUP_ID = 'c32724fe-9b96-3e3a-b687-fc76b1bcbe25';
const RELEASE_ID = '76d7a3b7-cf35-409f-9eb5-36d42fcae28b';
const ARTIST_ID = '00a9f935-ba93-4fc8-a33a-993abe9c936b';
const RECORDINGS = [
  { mbid: '55fda018-552c-4616-aced-2b4f7065e4a7', title: 'She Is My Sin', durationMs: 271_000, mediumPosition: 1, trackPosition: 1, trackTotal: 2 },
  { mbid: '00000000-0000-4000-8000-000000000001', title: 'The Kinslayer', durationMs: 239_000, mediumPosition: 1, trackPosition: 2, trackTotal: 2 },
  { mbid: '00000000-0000-4000-8000-000000000002', title: 'Come Cover Me', durationMs: 123_000, mediumPosition: 2, trackPosition: 1, trackTotal: 1 },
];

const ALBUM_TABLES = [
  'album_favorite',
  'album_run',
  'album_session',
  'album_settings',
  'album_shelf',
  'album_shelf_item',
  'album_shelf_version',
];

const ALBUM_INDEXES = [
  'album_run_shelf',
  'album_session_group',
  'album_shelf_item_group',
];

function makeDirectory() {
  return mkdtempSync(path.join(tmpdir(), 'orbita-albums-'));
}

function openStore(t) {
  const directory = makeDirectory();
  const file = path.join(directory, 'music-graph.sqlite');
  const database = openGraphDatabase(file);
  t.after(() => {
    try { database.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  assert.equal(database.status.available, true, 'graph database must open');
  const repository = new GraphRepository(database);
  const store = createAlbumStore(database, repository);
  return { directory, file, database, repository, store };
}

function seedAlbum(store) {
  const groupId = store.rememberReleaseGroup({
    id: GROUP_ID,
    title: 'Wishmaster',
    primaryType: 'Album',
    secondaryTypes: [],
    firstReleaseDate: '2000-07-18',
    artistCredit: 'Nightwish',
    disambiguation: '',
    metadataSource: 'musicbrainz',
  });
  assert.ok(groupId, 'release group is stored');

  const releaseId = store.rememberRelease({
    id: RELEASE_ID,
    title: 'Wishmaster',
    date: '2000-07-18',
    country: 'FI',
    status: 'Official',
    trackCount: 3,
    mediumCount: 2,
    totalDurationMs: 633_000,
    edition: 'original',
    releaseType: 'Оригинальное издание',
    metadataSource: 'musicbrainz',
  }, groupId);
  assert.ok(releaseId, 'release is stored');

  const artistId = store.rememberArtist({ mbid: ARTIST_ID, name: 'Nightwish' });
  assert.ok(artistId, 'artist is stored');
  assert.equal(store.linkGroupArtist(groupId, artistId), true);
  assert.equal(store.tagGroup(groupId, 'Symphonic Metal', 'genre'), true);
  assert.equal(store.tagGroup(groupId, 'female vocals', 'tag'), true);

  for (const item of RECORDINGS) {
    const recordingId = store.rememberRecording({ mbid: item.mbid, title: item.title, durationMs: item.durationMs });
    assert.ok(recordingId, 'recording is stored');
    const trackId = store.rememberReleaseTrack({
      releaseId,
      recordingId,
      mediumPosition: item.mediumPosition,
      trackPosition: item.trackPosition,
      title: item.title,
      durationMs: item.durationMs,
      artistCredit: 'Nightwish',
      trackTotal: item.trackTotal,
      mediumTotal: 2,
    });
    assert.ok(trackId, 'release track is stored');
  }

  return { groupId, releaseId, artistId };
}

function album(seed, overrides = {}) {
  return {
    releaseGroupId: seed.groupId,
    releaseId: seed.releaseId,
    title: 'Wishmaster',
    artist: 'Nightwish',
    year: 2000,
    type: 'Album',
    edition: 'original',
    editionLabel: 'Оригинальное издание',
    cover: 'https://cdn.example/cover.jpg',
    trackCount: 3,
    durationMs: 633_000,
    availability: 'full',
    provider: 'zvuk',
    providerAlbumId: '12345',
    tracks: [{
      id: '1001',
      title: 'She Is My Sin',
      artist: 'Nightwish',
      artists: [],
      duration: 271,
      disc: 1,
      track: 1,
      trackTotal: 2,
    }],
    ...overrides,
  };
}

test('schema v5 migration creates album tables and preserves v4 rows', (t) => {
  const directory = makeDirectory();
  const file = path.join(directory, 'music-graph.sqlite');
  let database = null;
  t.after(() => {
    try { database?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  // Build a real v4 database, add a row, then let the store open it normally.
  const legacy = new DatabaseSync(file);
  try {
    for (const migration of migrations.filter((entry) => entry.version <= 4)) {
      legacy.exec(migration.sql);
      legacy.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(?, ?)')
        .run(migration.version, NOW);
    }
    legacy.prepare(`INSERT INTO release_group(mbid, title, title_key, primary_type, secondary_types,
      first_release_date, created_at, updated_at) VALUES(NULL, ?, ?, 'Album', '[]', '1999', ?, ?)`)
      .run('Legacy Album', 'legacy album', NOW, NOW);
    legacy.exec('PRAGMA user_version = 4');
  } finally {
    legacy.close();
  }

  database = openGraphDatabase(file);
  assert.equal(SCHEMA_VERSION, 5);
  assert.equal(database.status.available, true);
  assert.equal(database.status.schemaVersion, 5);
  assert.equal(database.prepare('PRAGMA user_version').get().user_version, 5);
  assert.deepEqual(
    database.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version),
    [1, 2, 3, 4, 5]
  );

  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  ).all().map((row) => row.name);
  for (const name of ALBUM_TABLES) assert.ok(tables.includes(name), 'missing table ' + name);
  const indexes = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'"
  ).all().map((row) => row.name);
  for (const name of ALBUM_INDEXES) assert.ok(indexes.includes(name), 'missing index ' + name);

  const preserved = database.prepare(
    'SELECT title, artist_credit, disambiguation, cover, metadata_source FROM release_group WHERE title_key = ?'
  ).get('legacy album');
  assert.ok(preserved, 'v4 release group survives the v5 migration');
  assert.equal(preserved.title, 'Legacy Album');
  assert.equal(preserved.artist_credit, '');
  assert.equal(preserved.disambiguation, '');
  assert.equal(preserved.cover, '');
  assert.equal(preserved.metadata_source, '');
});

test('ensureSystemShelves creates the four shelves idempotently', (t) => {
  const { database, store } = openStore(t);

  assert.equal(store.ensureSystemShelves(), true);
  const first = store.list();
  assert.equal(first.length, 4);
  assert.deepEqual(first.map((shelf) => shelf.systemKey), ['album_day', 'may_like', 'new_worlds', 'return_favorite']);
  assert.deepEqual(first.map((shelf) => shelf.name), [
    'Альбом дня',
    'Альбомы, которые могут понравиться',
    'Новые музыкальные миры',
    'Возвращение к любимому',
  ]);
  assert.deepEqual(first.map((shelf) => shelf.refreshMinutes), [1440, 1440, 10080, 1440]);

  assert.equal(store.ensureSystemShelves(), true);
  const second = store.list();
  assert.equal(second.length, 4);
  assert.deepEqual(second.map((shelf) => shelf.id), first.map((shelf) => shelf.id));
  assert.deepEqual(second.map((shelf) => shelf.updatedAt), first.map((shelf) => shelf.updatedAt));
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM album_shelf').get().n, 4);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM album_shelf WHERE system_key = 'album_day'").get().n, 1);
});

test('rememberReleaseGroup/Release/ReleaseTrack persist edition, positions, credits and counts', (t) => {
  const { database, store } = openStore(t);
  const seed = seedAlbum(store);

  const group = database.prepare(`SELECT title, primary_type, first_release_date, artist_credit, metadata_source
    FROM release_group WHERE id = ?`).get(seed.groupId);
  assert.equal(group.title, 'Wishmaster');
  assert.equal(group.primary_type, 'Album');
  assert.equal(group.first_release_date, '2000-07-18');
  assert.equal(group.artist_credit, 'Nightwish');
  assert.equal(group.metadata_source, 'musicbrainz');

  const release = database.prepare(`SELECT title, date, country, status, track_count, medium_count,
    total_duration_ms, edition, release_type, metadata_source FROM release WHERE id = ?`).get(seed.releaseId);
  assert.equal(release.title, 'Wishmaster');
  assert.equal(release.track_count, 3);
  assert.equal(release.medium_count, 2);
  assert.equal(release.total_duration_ms, 633_000);
  assert.equal(release.edition, 'original');
  assert.equal(release.release_type, 'Оригинальное издание');
  assert.equal(release.metadata_source, 'musicbrainz');

  const tracks = store.releaseTracks(seed.releaseId);
  assert.equal(tracks.length, 3);
  assert.deepEqual(tracks.map((track) => track.disc), [1, 1, 2]);
  assert.deepEqual(tracks.map((track) => track.track), [1, 2, 1]);
  assert.deepEqual(tracks.map((track) => track.durationMs), [271_000, 239_000, 123_000]);
  assert.equal(tracks[0].artistCredit, 'Nightwish');
  assert.equal(tracks[0].trackTotal, 2);
  assert.equal(tracks[0].mediumTotal, 2);
  assert.equal(tracks[2].trackTotal, 1);

  const releases = store.releasesForGroup(seed.groupId);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].trackCount, 3);
  assert.equal(releases[0].mediumCount, 2);
  assert.equal(releases[0].edition, 'original');
});

test('linkGroupArtist/tagGroup are visible through candidateGroups', (t) => {
  const { store } = openStore(t);
  const seed = seedAlbum(store);

  const candidates = store.candidateGroups(10);
  const candidate = candidates.find((entry) => entry.id === seed.groupId);
  assert.ok(candidate, 'candidate group is returned');
  assert.equal(candidate.mbid, GROUP_ID);
  assert.equal(candidate.title, 'Wishmaster');
  assert.equal(candidate.trackCount, 3);
  assert.equal(candidate.durationMs, 633_000);
  assert.deepEqual(candidate.artists.map((artist) => artist.name), ['Nightwish']);
  assert.deepEqual(
    candidate.tags.map((tag) => [tag.name, tag.kind]).sort(),
    [['Symphonic Metal', 'genre'], ['female vocals', 'tag']]
  );

  const artists = store.groupArtists(seed.groupId);
  assert.deepEqual(artists.map((artist) => artist.id), [seed.artistId]);
  const tags = store.groupTags(seed.groupId);
  assert.deepEqual(tags.map((tag) => tag.name), ['Symphonic Metal', 'female vocals']);
});

test('commit creates immutable versions, increments version and stores availability counts', (t) => {
  const { database, store } = openStore(t);
  const seed = seedAlbum(store);

  const first = store.commit('may_like', [
    album(seed),
    album(seed, { title: 'Wishmaster (Deluxe)', edition: 'deluxe' }),
    album(seed, { title: 'Wishmaster (Live)', edition: 'live', availability: 'partial' }),
    album(seed, { title: 'Local copy', availability: 'unconfirmed' }),
  ], {
    source: 'album-discovery',
    scores: [{ score: 99, artist: 1 }],
    reasons: [{ codes: ['artist-affinity'], explanation: { artist: 1 } }],
  });

  assert.equal(first.committed, true);
  assert.equal(first.version, 1);
  assert.equal(first.count, 4);
  assert.equal(first.fullCount, 2);
  assert.equal(first.partialCount, 1);
  assert.equal(first.unconfirmedCount, 1);

  const shelfOne = store.shelf('may_like');
  assert.equal(shelfOne.shelf.currentVersion, 1);
  assert.equal(shelfOne.version.version, 1);
  assert.equal(shelfOne.items.length, 4);
  assert.equal(shelfOne.items[0].album.title, 'Wishmaster');
  assert.deepEqual(shelfOne.items[0].score, { score: 99, artist: 1 });
  assert.deepEqual(shelfOne.items[0].reason.codes, ['artist-affinity']);

  const second = store.commit('may_like', [
    album(seed, { title: 'Second pass', availability: 'unconfirmed' }),
  ]);
  assert.equal(second.version, 2);

  const current = store.shelf('may_like');
  assert.equal(current.shelf.currentVersion, 2);
  assert.equal(current.version.version, 2);
  assert.equal(current.version.itemCount, 1);
  assert.equal(current.items.length, 1);
  assert.equal(current.items[0].album.title, 'Second pass');

  // The first snapshot is never rewritten by the second generation.
  const old = store.shelf('may_like', 1);
  assert.equal(old.version.version, 1);
  assert.equal(old.version.itemCount, 4);
  assert.equal(old.items.length, 4);
  assert.equal(old.items[0].album.title, 'Wishmaster');
  assert.deepEqual(old.items[0].score, { score: 99, artist: 1 });

  const history = store.history('may_like');
  assert.deepEqual(history.map((entry) => entry.version), [2, 1]);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM album_shelf_item').get().n, 5);
});

test('reject keeps the current version and records a run', (t) => {
  const { store } = openStore(t);
  const seed = seedAlbum(store);

  store.commit('may_like', [album(seed)]);
  const before = store.shelf('may_like');
  assert.equal(before.version.version, 1);

  const result = store.reject('may_like', {
    status: 'kept',
    result: 'below-minimum',
    reason: {
      reason: 'scheduled',
      candidates: 7,
      errors: ['network'],
    },
  });

  assert.equal(result.committed, false);
  assert.equal(result.kept, true);
  assert.equal(result.result, 'below-minimum');

  const after = store.shelf('may_like');
  assert.equal(after.shelf.currentVersion, 1);
  assert.equal(after.version.version, 1);
  assert.equal(after.items.length, 1);
  assert.equal(after.shelf.status, 'kept');
  assert.equal(store.history('may_like').length, 1);

  const runs = store.runs(after.shelf.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].result, 'below-minimum');
  assert.equal(runs[0].reason, 'scheduled');
  assert.equal(runs[0].candidates, 7);
  assert.deepEqual(runs[0].errors, ['network']);
  assert.equal(runs[0].versionId, null);
});

test('a failed scheduled run backs off instead of retrying every scheduler tick', (t) => {
  const { store } = openStore(t);
  const seed = seedAlbum(store);
  store.commit('may_like', [album(seed)], { source: 'test' });
  const shelf = store.list().find((item) => item.systemKey === 'may_like');
  assert.equal(store.isDue(shelf.id, Date.now()), false);
  store.reject('may_like', { result: 'catalog-unavailable', reason: { reason: 'schedule' } });
  assert.equal(store.isDue(shelf.id, Date.now() + 60 * 60_000), false);
  assert.equal(store.isDue(shelf.id, Date.now() + 25 * 60 * 60_000), true);
});

test('favorites and album sessions persist locally', (t) => {
  const { database, store } = openStore(t);
  const seed = seedAlbum(store);

  assert.equal(store.isFavorite(seed.groupId), false);
  assert.equal(store.setFavorite(seed.groupId, true), true);
  assert.equal(store.isFavorite(seed.groupId), true);
  assert.deepEqual(store.favorites().map((entry) => entry.releaseGroupId), [seed.groupId]);
  assert.equal(store.setFavorite(seed.groupId, false), false);
  assert.equal(store.isFavorite(seed.groupId), false);
  assert.deepEqual(store.favorites(), []);
  assert.throws(() => store.setFavorite(0, true), (error) => error.code === 'album-invalid');

  const sessionId = store.openSession(seed.groupId, seed.releaseId, 4);
  assert.ok(Number.isSafeInteger(sessionId) && sessionId > 0);
  assert.equal(store.updateSession(sessionId, {
    trackTotal: 4,
    completedTracks: 3,
    listenedMs: 600_000,
    status: 'complete',
    detail: { played: [1, 2, 3] },
  }), true);

  const row = database.prepare('SELECT * FROM album_session WHERE id = ?').get(sessionId);
  assert.equal(row.release_group_id, seed.groupId);
  assert.equal(row.release_id, seed.releaseId);
  assert.equal(row.track_total, 4);
  assert.equal(row.completed_tracks, 3);
  assert.equal(row.listened_ms, 600_000);
  assert.equal(row.status, 'complete');
  assert.deepEqual(JSON.parse(row.detail), { played: [1, 2, 3] });
  assert.ok(row.started_at);
  assert.ok(row.updated_at);
});

test('diagnostics reports album counters and shelf state', (t) => {
  const { store } = openStore(t);
  const seed = seedAlbum(store);
  store.commit('may_like', [album(seed)], { source: 'album-discovery' });
  store.setFavorite(seed.groupId, true);
  const sessionId = store.openSession(seed.groupId, seed.releaseId, 3);
  store.updateSession(sessionId, { completedTracks: 3, listenedMs: 900_000, status: 'complete' });

  const diagnostics = store.diagnostics();
  assert.equal(diagnostics.available, true);
  assert.deepEqual(diagnostics.settings, { auto: true });
  assert.equal(diagnostics.stats.releaseGroups, 1);
  assert.equal(diagnostics.stats.releases, 1);
  assert.equal(diagnostics.stats.releaseTracks, 3);
  assert.equal(diagnostics.stats.positionedTracks, 3);
  assert.equal(diagnostics.stats.favorites, 1);
  assert.equal(diagnostics.stats.versions, 1);
  assert.equal(diagnostics.stats.completedSessions, 1);
  assert.deepEqual(diagnostics.stats.availability, { full: 1 });

  assert.equal(diagnostics.shelves.length, 4);
  const mayLike = diagnostics.shelves.find((shelf) => shelf.systemKey === 'may_like');
  assert.ok(mayLike);
  assert.equal(mayLike.version.itemCount, 1);
  assert.equal(mayLike.version.fullCount, 1);
  assert.equal(mayLike.items.length, 1);
  assert.equal(mayLike.items[0].releaseGroupId, seed.groupId);
  assert.equal(mayLike.items[0].title, 'Wishmaster');
  assert.equal(mayLike.items[0].availability, 'full');
  assert.equal(mayLike.lastRun, null);
});

test('an automatic metadata match never downgrades a confirmed album mapping', (t) => {
  const { store } = openStore(t);
  const seed = seedAlbum(store);
  store.mapProvider({
    entityType: 'release_group', entityId: seed.groupId, provider: 'zvuk',
    providerId: '12345', confidence: 'confirmed', basis: 'manual',
  });
  store.mapProvider({
    entityType: 'release_group', entityId: seed.groupId, provider: 'zvuk',
    providerId: '12345', confidence: 'metadata', basis: 'album-match',
  });
  const mapping = store.mappingsFor('release_group', seed.groupId, 'zvuk')[0];
  assert.equal(mapping.confidence, 'confirmed');
  assert.equal(mapping.basis, 'manual');
  assert.equal(mapping.confirmations, 1);
});

test('unsafe file paths and stream URLs are never stored as covers or ids', (t) => {
  const { database, store } = openStore(t);
  const seed = seedAlbum(store);

  assert.equal(safeCover('file:///C:/secret.jpg'), '');
  assert.equal(safeCover('https://user:password@cdn.example/a.jpg'), '');
  assert.equal(safeCover('https://cdn.example/cover.jpg'), 'https://cdn.example/cover.jpg');

  store.commit('may_like', [album(seed, {
    cover: 'file:///C:/secret.jpg',
    providerAlbumId: 'https://stream.example/album/1',
    tracks: [{
      id: 'https://stream.example/track/1',
      title: 'She Is My Sin',
      artist: 'Nightwish',
      duration: 271,
      disc: 1,
      track: 1,
    }],
  })]);

  const item = store.shelf('may_like').items[0];
  assert.equal(item.album.cover, '');
  assert.equal(item.album.providerAlbumId, '');
  assert.equal(item.album.tracks[0].id, '');

  const row = database.prepare('SELECT album_json FROM album_shelf_item WHERE version_id = ?')
    .get(store.shelf('may_like').version.id);
  assert.ok(row);
  assert.equal(row.album_json.includes('file://'), false);
  assert.equal(row.album_json.includes('secret'), false);
  assert.equal(row.album_json.includes('stream.example'), false);
});
