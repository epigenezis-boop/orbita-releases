'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openGraphDatabase } = require('../src/graph/database.cjs');
const { SCHEMA_VERSION, migrations } = require('../src/graph/schema.cjs');
const { createPlaylistStore, sanitizeTrack } = require('../src/playlists/store.cjs');

const NOW = '2026-05-01T00:00:00.000Z';
const DAY_MS = 24 * 60 * 60 * 1_000;

const PLAYLIST_TABLES = [
  'generation_run',
  'playlist',
  'playlist_item',
  'playlist_override',
  'playlist_settings',
  'playlist_version',
];

const PLAYLIST_INDEXES = [
  'generation_run_playlist',
  'playlist_item_provider',
  'playlist_item_recording',
];

function makeDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orbita-playlists-'));
}

function openDatabase(t) {
  const directory = makeDirectory();
  const file = path.join(directory, 'music-graph.sqlite');
  const db = openGraphDatabase(file);
  t.after(() => {
    try { db.close(); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  return { db, directory, file };
}

function tableNames(db) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((row) => row.name);
}

function indexNames(db) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((row) => row.name);
}

function track(id, title = 'Track ' + id) {
  return {
    id: String(id),
    title,
    artist: 'Artist ' + id,
    album: 'Album ' + id,
    duration: 180,
    source: 'zvuk',
  };
}

function manualItem(recordingId, options = {}) {
  const local = recordingId === null || recordingId === undefined;
  const provider = options.provider || (local ? 'local' : 'zvuk');
  const source = options.source || provider;
  return {
    recordingId: recordingId ?? null,
    provider,
    providerTrackId: options.providerTrackId || (local ? 'local-track' : 'zvuk-' + recordingId),
    providerParentId: options.providerParentId || '',
    source: options.source || 'manual',
    reason: options.reason || { code: 'manual' },
    confidence: 'confirmed',
    availability: options.availability || 'playable',
    track: {
      id: local ? 'local-track' : String(recordingId),
      title: options.title || (local ? 'Local track' : 'Track ' + recordingId),
      artist: 'Artist',
      album: 'Album',
      duration: 200,
      source,
    },
  };
}

function count(db, table, where = '', params = []) {
  return Number(db.prepare('SELECT count(*) AS n FROM ' + table + (where ? ' WHERE ' + where : '')).get(...params).n);
}

test('schema migration upgrades a v3 database and preserves rows', (t) => {
  const directory = makeDirectory();
  const file = path.join(directory, 'music-graph.sqlite');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const legacy = new DatabaseSync(file);
  try {
    legacy.exec('PRAGMA journal_mode = WAL');
    for (const migration of migrations.filter((entry) => entry.version <= 3)) {
      legacy.exec(migration.sql);
      legacy.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)')
        .run(migration.version, NOW);
    }
    legacy.prepare('INSERT INTO graph_meta(key, value, updated_at) VALUES(?, ?, ?)')
      .run('managed-by', 'v3-before-upgrade', NOW);
    legacy.prepare(`INSERT INTO artist(name, name_key, disambiguation, created_at, updated_at)
      VALUES(?, ?, '', ?, ?)`).run('Kept Artist', 'kept artist', NOW, NOW);
    legacy.exec('PRAGMA user_version = 3');
  } finally {
    legacy.close();
  }

  const db = openGraphDatabase(file);
  try {
    assert.equal(SCHEMA_VERSION, 5);
    assert.equal(db.status.available, true);
    assert.equal(db.status.schemaVersion, SCHEMA_VERSION);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);

    const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all().map((row) => row.version);
    assert.deepEqual(versions, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));

    // Existing v1-v3 data survives the forward-only migration.
    assert.equal(
      db.prepare('SELECT value FROM graph_meta WHERE key = ?').get('managed-by').value,
      'v3-before-upgrade'
    );
    assert.equal(db.prepare('SELECT name FROM artist WHERE name_key = ?').get('kept artist').name, 'Kept Artist');

    const tables = tableNames(db);
    for (const name of PLAYLIST_TABLES) assert.ok(tables.includes(name), 'missing table ' + name);

    const indexes = indexNames(db);
    for (const name of PLAYLIST_INDEXES) assert.ok(indexes.includes(name), 'missing index ' + name);

    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE type = ? AND name = ?')
        .get('table', 'playlist').n,
      1
    );
  } finally {
    db.close();
  }
});

test('system playlists are seeded once with stable keys and refresh intervals', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);

  const first = store.ensureSystemPlaylists();
  const second = store.ensureSystemPlaylists();

  assert.equal(first.length, 7);
  assert.equal(second.length, 7);
  assert.equal(store.list().length, 7);
  assert.equal(count(db, 'playlist'), 7);

  assert.deepEqual(first.map((playlist) => playlist.systemKey), [
    'mix_day', 'around_favorite', 'new_horizons', 'weekly_discoveries', 'day_energy', 'deep_dive', 'retro_future',
  ]);
  assert.deepEqual(first.map((playlist) => playlist.name), [
    'Микс дня', 'Вокруг любимого', 'Новые горизонты', 'Открытия недели', 'Энергия дня', 'Глубокое погружение', 'Ретро-футуризм',
  ]);
  assert.deepEqual(first.map((playlist) => playlist.category), [
    'daily', 'daily', 'daily', 'weekly', 'daily', 'daily', 'daily',
  ]);
  assert.deepEqual(first.map((playlist) => playlist.refreshMinutes), [
    1440, 1440, 1440, 10080, 1440, 1440, 1440,
  ]);

  for (const playlist of first) {
    assert.equal(playlist.type, 'smart');
    assert.equal(playlist.auto, true);
    assert.equal(playlist.active, true);
    assert.equal(playlist.currentVersion, null);
    assert.equal(playlist.version, null);
    assert.equal(playlist.status, 'new');
  }

  assert.equal(count(db, "playlist WHERE system_key = 'mix_day'"), 1);
});

test('manual playlist create/rename and immutable edit history', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);

  const created = store.createManual({ name: 'Road trip', description: 'Driving' });
  assert.equal(created.type, 'manual');
  assert.equal(created.auto, false);
  assert.equal(created.active, true);
  assert.equal(created.status, 'ready');
  assert.equal(created.currentVersion, null);
  assert.equal(created.version, null);
  assert.equal(created.name, 'Road trip');

  const renamed = store.rename(created.id, { name: 'Night drive', description: 'Late' });
  assert.equal(renamed.name, 'Night drive');
  assert.equal(renamed.description, 'Late');
  assert.equal(store.get(created.id).playlist.name, 'Night drive');

  const first = store.addManualVersion(created.id, [
    manualItem(1),
    manualItem(2),
    manualItem(3),
  ], 'initial');
  assert.equal(first.version, 1);
  assert.equal(first.itemCount, 3);

  // Callers often reorder rows returned by get(), which still carry their old
  // positions. The new array order must win and positions must be renumbered.
  const firstItems = store.get(created.id).items;
  const second = store.addManualVersion(created.id, [
    firstItems[2],
    manualItem(null, { provider: 'local', source: 'local' }),
    firstItems[0],
  ], 'reorder');

  const afterReorder = store.get(created.id);
  assert.equal(afterReorder.playlist.currentVersion, 2);
  assert.deepEqual(afterReorder.items.map((item) => item.recordingId), [3, null, 1]);
  assert.equal(afterReorder.items[1].provider, 'local');
  assert.equal(afterReorder.items[1].track.source, 'local');
  assert.equal(afterReorder.versions.length, 2);
  assert.deepEqual(afterReorder.versions.map((entry) => entry.version), [2, 1]);

  const third = store.addManualVersion(created.id, [manualItem(1)], 'removal');
  assert.equal(third.version, 3);

  const current = store.get(created.id);
  assert.deepEqual(current.items.map((item) => item.recordingId), [1]);
  assert.deepEqual(current.versions.map((entry) => entry.version), [3, 2, 1]);

  // Older snapshots never change when a newer version is committed.
  const snapshotOne = store.version(created.id, 1);
  assert.deepEqual(snapshotOne.items.map((item) => item.recordingId), [1, 2, 3]);
  assert.equal(snapshotOne.version.itemCount, 3);
  const snapshotTwo = store.version(created.id, 2);
  assert.deepEqual(snapshotTwo.items.map((item) => item.recordingId), [3, null, 1]);

  assert.equal(count(db, 'playlist_version', 'playlist_id = ?', [created.id]), 3);
  assert.equal(count(db, 'playlist_item', 'version_id = ?', [first.versionId]), 3);
});

test('smart versions increment atomically and reject empty automatic snapshots', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);
  const [mix] = store.ensureSystemPlaylists();

  const first = store.createVersion(mix.id, {
    items: [manualItem(10), manualItem(11)],
    source: 'taste',
    tasteVersion: 7,
    status: 'ready',
    personalization: 'full',
  });
  assert.deepEqual(first, { versionId: first.versionId, version: 1, itemCount: 2 });
  assert.ok(first.versionId > 0);

  const afterFirst = store.get(mix.id);
  assert.equal(afterFirst.playlist.currentVersion, 1);
  assert.equal(afterFirst.playlist.status, 'ready');
  assert.equal(afterFirst.playlist.personalization, 'full');
  assert.equal(afterFirst.version.tasteVersion, 7);
  assert.equal(afterFirst.version.source, 'taste');
  assert.deepEqual(afterFirst.items.map((item) => item.recordingId), [10, 11]);

  const second = store.createVersion(mix.id, {
    items: [manualItem(12), manualItem(13), manualItem(14)],
    source: 'graph',
    status: 'ready',
    personalization: 'insufficient-profile',
  });
  assert.equal(second.version, 2);

  const current = store.get(mix.id);
  assert.equal(current.playlist.currentVersion, 2);
  assert.equal(current.playlist.personalization, 'insufficient-profile');
  assert.equal(current.version.itemCount, 3);
  assert.deepEqual(current.items.map((item) => item.recordingId), [12, 13, 14]);

  const old = store.version(mix.id, 1);
  assert.equal(old.items.length, 2);
  assert.deepEqual(old.items.map((item) => item.recordingId), [10, 11]);
  assert.equal(old.version.source, 'taste');

  assert.throws(
    () => store.createVersion(mix.id, { items: [], source: 'taste' }),
    (error) => error.code === 'empty-version'
  );
  assert.equal(store.get(mix.id).playlist.currentVersion, 2);

  // Manual playlists may intentionally clear their queue with an empty snapshot.
  const manual = store.createManual({ name: 'Empty is fine' });
  const cleared = store.addManualVersion(manual.id, [], 'clear');
  assert.equal(cleared.version, 1);
  assert.equal(cleared.itemCount, 0);
  assert.deepEqual(store.get(manual.id).items, []);
});

test('pinned, excluded and ordered overrides persist and history spans versions', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);
  const playlist = store.createManual({ name: 'Overrides' });

  store.addManualVersion(playlist.id, [manualItem(10), manualItem(11), manualItem(12)], 'first');
  store.addManualVersion(playlist.id, [manualItem(11), manualItem(13)], 'second');

  store.setOverride(playlist.id, 10, 'pinned');
  store.setOverride(playlist.id, 11, 'excluded');
  store.setOverride(playlist.id, 12, 'ordered', 1);

  let overrides = store.get(playlist.id).overrides;
  assert.equal(overrides.length, 3);
  assert.deepEqual(
    overrides.map(({ recordingId, action, position }) => ({ recordingId, action, position })),
    [
      { recordingId: 12, action: 'ordered', position: 1 },
      { recordingId: 10, action: 'pinned', position: null },
      { recordingId: 11, action: 'excluded', position: null },
    ]
  );

  const history = store.historyRecordingIds(playlist.id);
  assert.ok(history instanceof Set);
  assert.deepEqual([...history].sort((a, b) => a - b), [10, 11, 12, 13]);

  const replaced = store.setOverrides(playlist.id, [
    { recordingId: 13, action: 'ordered', position: 2 },
    { recordingId: 10, action: 'pinned' },
  ]);
  assert.deepEqual(
    replaced.map(({ recordingId, action }) => ({ recordingId, action })),
    [
      { recordingId: 13, action: 'ordered' },
      { recordingId: 10, action: 'pinned' },
    ]
  );
  assert.equal(count(db, 'playlist_override', 'playlist_id = ?', [playlist.id]), 2);

  assert.equal(store.removeOverride(playlist.id, 10), 1);
  assert.equal(store.removeOverride(playlist.id, 13, 'ordered'), 1);
  assert.equal(store.setOverride(playlist.id, 10, null), 0);
  assert.deepEqual(store.get(playlist.id).overrides, []);

  assert.throws(
    () => store.setOverride(playlist.id, 10, 'unknown'),
    /action must be pinned, excluded or ordered/
  );
  assert.throws(
    () => store.setOverride(playlist.id, 10, 'ordered'),
    /position must be a positive integer/
  );
});

test('due checks honour daily/weekly refresh, missing versions, auto and active flags', (t) => {
  const { db } = openDatabase(t);
  let clock = Date.parse(NOW);
  const store = createPlaylistStore(db, { now: () => clock });
  const seeded = store.ensureSystemPlaylists();
  const byKey = new Map(seeded.map((playlist) => [playlist.systemKey, playlist]));
  const mix = byKey.get('mix_day');
  const weekly = byKey.get('weekly_discoveries');
  const manual = store.createManual({ name: 'Manual is not scheduled' });

  // No current version means the playlist is due immediately.
  assert.equal(store.isDue(mix.id, clock), true);
  assert.equal(store.isDue(weekly, clock), true);
  assert.deepEqual(store.duePlaylists(clock).map((entry) => entry.systemKey).sort(),
    ['around_favorite', 'day_energy', 'deep_dive', 'mix_day', 'new_horizons', 'retro_future', 'weekly_discoveries']);

  store.createVersion(mix.id, { items: [manualItem(1)], source: 'taste' });
  store.createVersion(weekly.id, { items: [manualItem(2)], source: 'taste' });

  assert.equal(store.isDue(mix.id, clock), false);
  assert.equal(store.isDue(mix.id, clock + 23 * 60 * 60_000), false);
  assert.equal(store.isDue(mix.id, clock + 24 * 60 * 60_000), true);

  assert.equal(store.isDue(weekly.id, clock + 6 * DAY_MS), false);
  assert.equal(store.isDue(weekly.id, clock + 7 * DAY_MS), true);

  assert.deepEqual(
    store.duePlaylists(clock + 24 * 60 * 60_000).map((entry) => entry.systemKey).sort(),
    ['around_favorite', 'day_energy', 'deep_dive', 'mix_day', 'new_horizons', 'retro_future']
  );

  // A manual playlist has auto = 0 and is never due.
  assert.equal(store.isDue(manual.id, clock + 100 * DAY_MS), false);

  store.setAuto(false);
  assert.equal(store.isDue(mix.id, clock + 100 * DAY_MS), false);
  assert.deepEqual(store.duePlaylists(clock + 100 * DAY_MS), []);
  store.setAuto(true);

  store.setActive(mix.id, false);
  assert.equal(store.isDue(mix.id, clock + 100 * DAY_MS), false);
  store.setActive(mix.id, true);
  assert.equal(store.isDue(mix.id, clock + 100 * DAY_MS), true);

  // A playlist summary can be passed directly, just like an id.
  const summary = store.list().find((entry) => entry.id === mix.id);
  assert.equal(store.isDue(summary, clock + 100 * DAY_MS), true);
});

test('settings persist, system playlists cannot be deleted and manual deletes cascade', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);

  assert.deepEqual(store.settings(), { auto: true });
  assert.deepEqual(store.setAuto(false), { auto: false });
  assert.equal(createPlaylistStore(db).settings().auto, false);
  assert.deepEqual(store.setAuto(true), { auto: true });
  assert.throws(() => store.setAuto('yes'), /boolean/);

  const [system] = store.ensureSystemPlaylists();
  assert.throws(
    () => store.remove(system.id),
    (error) => error.code === 'system-playlist'
  );
  assert.equal(store.get(system.id).playlist.systemKey, 'mix_day');

  const manual = store.createManual({ name: 'Disposable' });
  const created = store.addManualVersion(manual.id, [manualItem(20), manualItem(21)], 'initial');
  store.setOverride(manual.id, 20, 'pinned');
  const runId = store.recordRun({
    playlistId: manual.id,
    startedAt: NOW,
    finishedAt: NOW,
    reason: 'manual-test',
    result: 'ok',
    candidates: 2,
    matched: 2,
    errors: [],
    versionId: created.versionId,
  });
  assert.ok(runId > 0);
  assert.equal(count(db, 'generation_run', 'playlist_id = ?', [manual.id]), 2);

  assert.equal(store.remove(manual.id), true);
  assert.equal(count(db, 'playlist', 'id = ?', [manual.id]), 0);
  assert.equal(count(db, 'playlist_version', 'playlist_id = ?', [manual.id]), 0);
  assert.equal(count(db, 'playlist_item'), 0);
  assert.equal(count(db, 'playlist_override', 'playlist_id = ?', [manual.id]), 0);
  assert.equal(count(db, 'generation_run', 'playlist_id = ?', [manual.id]), 0);
  assert.throws(() => store.get(manual.id), (error) => error.code === 'playlist-not-found');
});

test('track_json and reasons are sanitised; no URLs, paths or tokens reach SQLite', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);
  const playlist = store.createManual({ name: 'Privacy' });

  store.addManualVersion(playlist.id, [{
    recordingId: 77,
    provider: 'zvuk',
    providerTrackId: 'zvuk-77',
    providerParentId: 'parent-77',
    source: 'manual',
    reason: {
      code: 'seed',
      detail: 'user added',
      url: 'https://stream.example/secret',
      nested: { ok: true, token: 'super-secret-token' },
    },
    confidence: 'confirmed',
    availability: 'playable',
    track: {
      id: 'z1',
      title: 'Track',
      artist: 'Artist',
      album: 'Album',
      albumId: 'album-1',
      duration: 123,
      artists: [{ id: '7', title: 'A' }, { id: '', title: 'A' }, { title: 'B' }],
      cover: 'https://img.example/cover.jpg',
      source: 'zvuk',
      url: 'https://stream.example/secret.mp3',
      path: 'C:\\Users\\Someone\\Music\\secret.flac',
      fileName: 'secret.flac',
      stream: 'https://stream.example/stream',
      headers: { authorization: 'Bearer super-secret-token' },
      token: 'super-secret-token',
    },
  }], 'privacy');

  const item = store.get(playlist.id).items[0];
  assert.deepEqual(item.track, {
    id: 'z1',
    title: 'Track',
    artist: 'Artist',
    album: 'Album',
    albumId: 'album-1',
    duration: 123,
    artists: [{ id: '7', title: 'A' }, { id: '', title: 'B' }],
    cover: 'https://img.example/cover.jpg',
    source: 'zvuk',
  });
  assert.deepEqual(item.reason, {
    code: 'seed',
    detail: 'user added',
    nested: { ok: true },
  });

  const raw = db.prepare('SELECT track_json, reason FROM playlist_item WHERE recording_id = ?').get(77);
  for (const forbidden of [
    'stream.example', 'super-secret-token', 'secret.flac', 'C:\\\\Users',
    '"url"', '"path"', '"fileName"', '"stream"', '"headers"', '"token"',
  ]) {
    assert.equal(raw.track_json.includes(forbidden), false, 'track_json leaked ' + forbidden);
    assert.equal(raw.reason.includes(forbidden), false, 'reason leaked ' + forbidden);
  }
  assert.ok(raw.track_json.includes('https://img.example/cover.jpg'));

  assert.equal(sanitizeTrack({ url: 'https://stream.example/x', token: 't' }), null);
  assert.deepEqual(sanitizeTrack({ title: 'Only title', cover: 'file:///C:/cover.jpg' }), {
    title: 'Only title',
  });
});

test('version items are ordered by position and counts stay consistent', (t) => {
  const { db } = openDatabase(t);
  const store = createPlaylistStore(db);
  const [mix] = store.ensureSystemPlaylists();

  const first = store.createVersion(mix.id, {
    items: [
      { ...manualItem(101), position: 3 },
      { ...manualItem(102), position: 1 },
      { ...manualItem(103), position: 2 },
    ],
    source: 'graph',
  });
  assert.equal(first.itemCount, 3);

  const snapshot = store.get(mix.id);
  assert.deepEqual(snapshot.items.map((item) => item.position), [1, 2, 3]);
  assert.deepEqual(snapshot.items.map((item) => item.recordingId), [102, 103, 101]);
  assert.equal(snapshot.version.itemCount, 3);
  assert.equal(snapshot.playlist.version.itemCount, 3);

  const stored = db.prepare('SELECT item_count, version FROM playlist_version WHERE id = ?')
    .get(first.versionId);
  assert.equal(stored.item_count, 3);
  assert.equal(stored.version, 1);
  assert.equal(count(db, 'playlist_item', 'version_id = ?', [first.versionId]), 3);

  assert.throws(
    () => store.createVersion(mix.id, {
      items: [
        { ...manualItem(201), position: 1 },
        { ...manualItem(202), position: 1 },
      ],
    }),
    /duplicate item position/
  );

  store.createVersion(mix.id, {
    items: [{ ...manualItem(301), position: 1 }],
    source: 'graph',
  });

  const current = store.get(mix.id);
  assert.deepEqual(current.versions.map((entry) => entry.version), [2, 1]);
  assert.equal(current.versions[0].itemCount, 1);
  assert.equal(current.versions[1].itemCount, 3);
  assert.deepEqual(current.items.map((item) => item.recordingId), [301]);

  const unchanged = store.version(mix.id, 1);
  assert.equal(unchanged.items.length, 3);
  assert.deepEqual(unchanged.items.map((item) => item.recordingId), [102, 103, 101]);
});
