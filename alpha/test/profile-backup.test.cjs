'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openMusicGraph } = require('../src/graph/index.cjs');
const { createProfileBackup, inspectArchive } = require('../src/profile-backup.cjs');

function tempDir(t, prefix = 'orbita-backup-test-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixture(t, name) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'orbita-backup-test-'));
  const profile = path.join(base, name);
  fs.mkdirSync(profile, { recursive: true });
  const graph = openMusicGraph({ profileDir: profile });
  assert.equal(graph.available, true);
  t.after(() => {
    try { graph.close(); } catch { /* closed by restore */ }
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { profile, graph };
}

test('profile archive contains only a consistent database and manifest', async (t) => {
  const { profile, graph } = fixture(t, 'source');
  graph.rememberArtists([{ mbid: '11111111-1111-1111-1111-111111111111', name: 'Backup Artist' }]);
  fs.writeFileSync(path.join(profile, 'account.bin'), 'secret');
  fs.writeFileSync(path.join(profile, 'local-library.json'), '{"path":"C:\\\\Music\\\\a.mp3"}');
  fs.writeFileSync(path.join(profile, 'orbita-backup.json'), JSON.stringify({ auto: true, folder: 'D:\\Secret' }));
  const zip = path.join(tempDir(t), 'profile.zip');
  const backup = createProfileBackup({
    app: {}, profileDir: profile, graph, appVersion: '2.0.0-alpha.5.2',
  });
  const result = await backup.exportProfile(zip);
  assert.equal(result.saved, true);
  const inspection = await inspectArchive(zip, { expectedSchema: 5 });
  try {
    assert.equal(inspection.manifest.format, 'orbita-profile-backup');
    assert.equal(inspection.manifest.schemaVersion, 5);
    assert.equal(inspection.manifest.files.length, 1);
    assert.equal(inspection.manifest.files[0].path, 'music-graph.sqlite');
  } finally {
    await backup.discardInspection(inspection);
  }
  const list = fs.readFileSync(zip).includes(Buffer.from('account.bin'));
  assert.equal(list, false, 'credentials are not archived');
});

test('weekly backup rotates exactly current and previous after a verified archive', async (t) => {
  const { profile, graph } = fixture(t, 'rotation');
  graph.rememberArtists([{ name: 'Rotation Artist' }]);
  const folder = tempDir(t);
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const backup = createProfileBackup({
    app: {}, profileDir: profile, graph, appVersion: '2.0.0-alpha.5.2', now: () => clock,
  });
  await backup.configure({ auto: true, folder });
  const first = await backup.runNow('test', { force: true });
  assert.equal(first.created, true);
  const current = path.join(folder, 'Orbita-Profile.zip');
  const previous = path.join(folder, 'Orbita-Profile-Previous.zip');
  assert.equal(fs.existsSync(current), true);
  assert.equal(fs.existsSync(previous), false);
  clock += 8 * 24 * 60 * 60_000;
  const second = await backup.runNow('test', { force: true });
  assert.equal(second.created, true);
  assert.equal(fs.existsSync(current), true);
  assert.equal(fs.existsSync(previous), true);
  const inspection = await backup.inspectArchive(previous);
  await backup.discardInspection(inspection);
  assert.equal(backup.snapshot().auto, true);
  assert.ok(backup.snapshot().lastSizeBytes > 0);
});

test('restore replaces only the database and keeps auth and library files', async (t) => {
  const source = fixture(t, 'restore-source');
  source.graph.rememberArtists([{ name: 'Source Only Artist' }]);
  const zip = path.join(tempDir(t), 'restore.zip');
  const sourceBackup = createProfileBackup({
    app: {}, profileDir: source.profile, graph: source.graph, appVersion: '2.0.0-alpha.5.2',
  });
  await sourceBackup.exportProfile(zip);
  source.graph.close();

  const target = fixture(t, 'restore-target');
  target.graph.rememberArtists([{ name: 'Target Only Artist' }]);
  fs.writeFileSync(path.join(target.profile, 'account.bin'), 'auth-bytes');
  fs.writeFileSync(path.join(target.profile, 'local-library.json'), 'library-bytes');
  const targetBackup = createProfileBackup({
    app: {}, profileDir: target.profile, graph: target.graph, appVersion: '2.0.0-alpha.5.2',
  });
  await targetBackup.restoreProfile(zip);
  assert.equal(fs.readFileSync(path.join(target.profile, 'account.bin'), 'utf8'), 'auth-bytes');
  assert.equal(fs.readFileSync(path.join(target.profile, 'local-library.json'), 'utf8'), 'library-bytes');
  const db = new DatabaseSync(path.join(target.profile, 'music-graph.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    const artists = db.prepare('SELECT name FROM artist').all().map((row) => row.name);
    assert.ok(artists.includes('Source Only Artist'));
    assert.equal(artists.includes('Target Only Artist'), false);
  } finally {
    db.close();
  }
  const safety = fs.readdirSync(target.profile).filter((name) => name.startsWith('music-graph.pre-import-'));
  assert.ok(safety.length >= 1);
});

test('a damaged archive is rejected before the current profile is touched', async (t) => {
  const { profile, graph } = fixture(t, 'damaged');
  graph.rememberArtists([{ name: 'Keep Me' }]);
  const zip = path.join(tempDir(t), 'valid.zip');
  const backup = createProfileBackup({
    app: {}, profileDir: profile, graph, appVersion: '2.0.0-alpha.5.2',
  });
  await backup.exportProfile(zip);
  const damaged = path.join(path.dirname(zip), 'damaged.zip');
  const bytes = fs.readFileSync(zip);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  fs.writeFileSync(damaged, bytes);
  const before = fs.statSync(path.join(profile, 'music-graph.sqlite')).size;
  await assert.rejects(() => inspectArchive(damaged, { expectedSchema: 5 }));
  assert.equal(fs.statSync(path.join(profile, 'music-graph.sqlite')).size, before);
});
