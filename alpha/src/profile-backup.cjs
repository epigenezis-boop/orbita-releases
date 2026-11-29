'use strict';

// Alpha.5.2 profile backup/restore. Archives are plain ZIP files containing a
// consistent SQLite snapshot and a SHA-256 manifest. No credentials, local
// library paths, playback queue or machine-specific settings are included.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const FORMAT = 'orbita-profile-backup';
const FORMAT_VERSION = 1;
const DB_NAME = 'music-graph.sqlite';
const MANIFEST = 'manifest.json';
const WEEK_MS = 7 * 24 * 60 * 60_000;
const RETRY_MS = 6 * 60 * 60_000;
const STARTUP_DELAY_MS = 12_000;
const CHECK_INTERVAL_MS = 60 * 60_000;

function failure(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function tarPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'tar.exe');
  return fs.existsSync(candidate) ? candidate : 'tar.exe';
}

function runTar(args, cwd = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(tarPath(), args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => reject(failure('zip-tool-unavailable', error.message)));
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(failure('zip-operation-failed', Buffer.concat(err).toString('utf8').slice(0, 500) || 'tar exited ' + code));
    });
  });
}

function normalizeEntry(name) {
  const value = String(name || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return value;
}

function safeEntries(list) {
  const entries = list.split(/\r?\n/).map(normalizeEntry).filter(Boolean);
  const unique = new Set(entries);
  if (unique.size !== entries.length) throw failure('backup-archive-invalid', 'duplicate entries');
  if (entries.length !== 2 || !unique.has(MANIFEST) || !unique.has(DB_NAME)) {
    throw failure('backup-archive-invalid', 'unexpected archive entries');
  }
  for (const entry of entries) {
    if (entry !== MANIFEST && entry !== DB_NAME) throw failure('backup-archive-invalid', 'unsafe archive entry');
    if (path.isAbsolute(entry) || /^[A-Za-z]:/.test(entry) || entry.split('/').includes('..')) {
      throw failure('backup-archive-invalid', 'unsafe archive entry');
    }
  }
  return entries;
}

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toUpperCase()));
  });
}

function verifyDatabase(file, expectedSchema) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const check = db.prepare('PRAGMA quick_check').all();
    if (!check.length || check.some((row) => String(Object.values(row)[0]).toLowerCase() !== 'ok')) {
      throw failure('backup-database-corrupt');
    }
    const schema = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    if (Number.isInteger(expectedSchema) && schema !== expectedSchema) {
      throw failure('backup-schema-incompatible', 'schema ' + schema + ' != ' + expectedSchema);
    }
    const fk = db.prepare('PRAGMA foreign_key_check').all();
    if (fk.length) throw failure('backup-database-corrupt', 'foreign key check failed');
    return { schemaVersion: schema };
  } catch (error) {
    if (error.code) throw error;
    throw failure('backup-database-invalid', error.message);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function parseManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('backup-manifest-invalid');
  if (value.format !== FORMAT || value.formatVersion !== FORMAT_VERSION) throw failure('backup-format-unsupported');
  if (typeof value.appVersion !== 'string' || !value.appVersion || value.appVersion.length > 100) {
    throw failure('backup-manifest-invalid');
  }
  if (!Number.isInteger(value.schemaVersion) || value.schemaVersion <= 0) throw failure('backup-manifest-invalid');
  const createdAt = Date.parse(value.createdAt);
  if (!Number.isFinite(createdAt)) throw failure('backup-manifest-invalid');
  if (!Array.isArray(value.files) || value.files.length !== 1) throw failure('backup-manifest-invalid');
  const file = value.files[0];
  if (!file || file.path !== DB_NAME || !/^[0-9A-F]{64}$/i.test(String(file.sha256)) ||
    !Number.isSafeInteger(file.size) || file.size <= 0) throw failure('backup-manifest-invalid');
  return { ...value, createdAt };
}

async function inspectArchive(zipFile, options = {}) {
  const stat = await fsp.stat(zipFile).catch(() => null);
  if (!stat?.isFile() || stat.size <= 0) throw failure('backup-archive-missing');
  if (stat.size > 2 * 1024 * 1024 * 1024) throw failure('backup-archive-too-large');
  let list;
  try { list = await runTar(['-tf', zipFile]); }
  catch (error) {
    if (error.code === 'zip-tool-unavailable') throw error;
    throw failure('backup-archive-invalid', error.message);
  }
  safeEntries(list);
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'orbita-restore-'));
  try {
    await runTar(['-xf', zipFile, '-C', temp]);
    const manifestPath = path.join(temp, MANIFEST);
    const dbPath = path.join(temp, DB_NAME);
    for (const file of [manifestPath, dbPath]) {
      const info = await fsp.lstat(file).catch(() => null);
      if (!info?.isFile() || info.isSymbolicLink()) throw failure('backup-archive-invalid', 'not a regular file');
    }
    let manifestRaw;
    try { manifestRaw = JSON.parse(await fsp.readFile(manifestPath, 'utf8')); }
    catch { throw failure('backup-manifest-invalid'); }
    const manifest = parseManifest(manifestRaw);
    const fileInfo = manifest.files[0];
    const dbStat = await fsp.stat(dbPath);
    if (dbStat.size !== fileInfo.size) throw failure('backup-checksum-mismatch', 'size mismatch');
    const digest = await sha256File(dbPath);
    if (digest !== String(fileInfo.sha256).toUpperCase()) throw failure('backup-checksum-mismatch');
    const database = verifyDatabase(dbPath,
      Number.isInteger(options.expectedSchema) ? options.expectedSchema : manifest.schemaVersion);
    return { manifest, database, dbPath, tempDir: temp, zipSize: stat.size, archive: zipFile };
  } catch (error) {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function cleanupInspection(inspection) {
  if (!inspection?.tempDir) return;
  await fsp.rm(inspection.tempDir, { recursive: true, force: true }).catch(() => {});
}

async function createArchive({ graph, zipFile, appVersion, now = Date.now() }) {
  if (!graph || typeof graph.backupTo !== 'function') throw failure('backup-graph-unavailable');
  const target = path.resolve(zipFile);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orbita-backup-'));
  const tempZip = target + '.tmp-' + process.pid + '-' + now + '.zip';
  try {
    const dbPath = path.join(tempDir, DB_NAME);
    await graph.backupTo(dbPath);
    const database = verifyDatabase(dbPath, graph.schemaVersion);
    const size = (await fsp.stat(dbPath)).size;
    const sha256 = await sha256File(dbPath);
    const manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      appVersion: String(appVersion || ''),
      schemaVersion: database.schemaVersion,
      createdAt: new Date(now).toISOString(),
      files: [{ path: DB_NAME, size, sha256 }],
    };
    await fsp.writeFile(path.join(tempDir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await runTar(['-a', '-c', '-f', tempZip, '-C', tempDir, MANIFEST, DB_NAME]);
    const check = await inspectArchive(tempZip, { expectedSchema: database.schemaVersion });
    await cleanupInspection(check);
    await fsp.rm(target, { force: true }).catch(() => {});
    await fsp.rename(tempZip, target);
    const finalStat = await fsp.stat(target);
    return { zipFile: target, manifest, sizeBytes: finalStat.size, databaseBytes: size };
  } catch (error) {
    await fsp.rm(tempZip, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function replaceArchive(current, previous, newZip) {
  await fsp.mkdir(path.dirname(current), { recursive: true });
  const currentExists = fs.existsSync(current);
  if (currentExists) {
    const previousTemp = previous + '.tmp';
    await fsp.rm(previousTemp, { force: true }).catch(() => {});
    await fsp.copyFile(current, previousTemp);
    await fsp.rm(previous, { force: true }).catch(() => {});
    await fsp.rename(previousTemp, previous);
  }
  const old = current + '.old';
  await fsp.rm(old, { force: true }).catch(() => {});
  if (currentExists) await fsp.rename(current, old);
  try {
    await fsp.rename(newZip, current);
  } catch (error) {
    if (currentExists && fs.existsSync(old)) await fsp.rename(old, current).catch(() => {});
    throw error;
  }
  await fsp.rm(old, { force: true }).catch(() => {});
}

function defaultState() {
  return {
    auto: false, folder: '', lastSuccessAt: null, lastSizeBytes: 0,
    lastAttemptAt: null, lastError: '',
  };
}

function cleanState(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    auto: source.auto === true,
    folder: typeof source.folder === 'string' ? source.folder.slice(0, 500) : '',
    lastSuccessAt: Number.isFinite(Date.parse(source.lastSuccessAt)) ? new Date(source.lastSuccessAt).toISOString() : null,
    lastSizeBytes: Number.isSafeInteger(source.lastSizeBytes) && source.lastSizeBytes >= 0 ? source.lastSizeBytes : 0,
    lastAttemptAt: Number.isFinite(Date.parse(source.lastAttemptAt)) ? new Date(source.lastAttemptAt).toISOString() : null,
    lastError: typeof source.lastError === 'string' ? source.lastError.slice(0, 120) : '',
  };
}

function createProfileBackup({
  app, profileDir, graph, appVersion, diagnostics = null, log = () => {},
  now = () => Date.now(), onBeforeRestore = null,
} = {}) {
  if (!app || !profileDir || !graph) throw new TypeError('profile backup requires app, profileDir and graph');
  const stateFile = path.join(profileDir, 'orbita-backup.json');
  let state = defaultState();
  let running = false;
  let started = false;
  let startTimer = null;
  let intervalTimer = null;
  let stopped = false;

  try { state = cleanState(JSON.parse(fs.readFileSync(stateFile, 'utf8'))); }
  catch { state = defaultState(); }

  function safeLog(code, detail = {}) {
    try { log(code, detail); } catch { /* diagnostics must not break backup */ }
    try { diagnostics?.add?.('profile-backup', { stage: code }); } catch { /* ignore */ }
  }

  async function save() {
    const temp = stateFile + '.tmp';
    await fsp.mkdir(path.dirname(stateFile), { recursive: true });
    await fsp.writeFile(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    await fsp.rename(temp, stateFile).catch(async (error) => {
      await fsp.rm(temp, { force: true }).catch(() => {});
      throw error;
    });
  }

  function snapshot() {
    return {
      auto: state.auto,
      folder: state.folder,
      lastSuccessAt: state.lastSuccessAt,
      lastSizeBytes: state.lastSizeBytes,
    };
  }

  function validFolder(value) {
    const folder = String(value || '').trim();
    if (!folder) return '';
    if (folder.length > 500 || !path.isAbsolute(folder)) throw failure('backup-folder-invalid');
    return folder;
  }

  async function configure(value = {}) {
    const folder = value.folder === undefined ? state.folder : validFolder(value.folder);
    const auto = value.auto === undefined ? state.auto : value.auto === true;
    if (auto && !folder) throw failure('backup-folder-required');
    state = { ...state, auto, folder };
    await save();
    return snapshot();
  }

  async function runAuto(reason = 'schedule', force = false) {
    if (running || stopped) return { skipped: true, reason: 'busy' };
    if (!state.auto || !state.folder) return { skipped: true, reason: 'disabled' };
    const at = now();
    if (!force && state.lastSuccessAt) {
      const age = at - Date.parse(state.lastSuccessAt);
      if (Number.isFinite(age) && age < WEEK_MS) return { skipped: true, reason: 'not-due' };
    }
    if (!force && state.lastAttemptAt) {
      const retryAge = at - Date.parse(state.lastAttemptAt);
      if (Number.isFinite(retryAge) && retryAge < RETRY_MS) return { skipped: true, reason: 'retry-wait' };
    }
    running = true;
    try {
      const folder = state.folder;
      await fsp.mkdir(folder, { recursive: true });
      const current = path.join(folder, 'Orbita-Profile.zip');
      const previous = path.join(folder, 'Orbita-Profile-Previous.zip');
      const temp = path.join(folder, '.Orbita-Profile-' + process.pid + '-' + at + '.zip');
      const created = await createArchive({ graph, zipFile: temp, appVersion, now: at });
      await replaceArchive(current, previous, temp);
      state = {
        ...state,
        lastSuccessAt: new Date(at).toISOString(),
        lastSizeBytes: created.sizeBytes,
        lastAttemptAt: new Date(at).toISOString(),
        lastError: '',
      };
      await save();
      safeLog('backup-created', { reason, size: created.sizeBytes });
      return { created: true, ...snapshot(), zipFile: current };
    } catch (error) {
      await fsp.rm(path.join(state.folder, '.Orbita-Profile-' + process.pid + '-' + at + '.zip'), { force: true }).catch(() => {});
      state = {
        ...state,
        lastAttemptAt: new Date(at).toISOString(),
        lastError: String(error?.code || 'backup-failed').slice(0, 120),
      };
      try { await save(); } catch { /* keep the in-memory state */ }
      safeLog('backup-failed', { reason, code: error?.code || 'internal' });
      return { created: false, error: String(error?.code || 'backup-failed'), ...snapshot() };
    } finally {
      running = false;
    }
  }

  async function exportProfile(zipFile) {
    if (running) throw failure('backup-busy');
    running = true;
    try {
      const created = await createArchive({ graph, zipFile, appVersion, now: now() });
      safeLog('backup-exported', { size: created.sizeBytes });
      return { saved: true, sizeBytes: created.sizeBytes, createdAt: created.manifest.createdAt };
    } finally {
      running = false;
    }
  }

  async function restoreProfile(zipFile) {
    if (running) throw failure('backup-busy');
    running = true;
    let inspection = null;
    let closed = false;
    try {
      inspection = await inspectArchive(zipFile, { expectedSchema: graph.schemaVersion });
      const safety = path.join(profileDir, 'music-graph.pre-import-' + now() + '.sqlite');
      await graph.backupTo(safety);
      verifyDatabase(safety, graph.schemaVersion);
      if (typeof onBeforeRestore === 'function') await onBeforeRestore();
      graph.close();
      closed = true;
      const target = path.join(profileDir, DB_NAME);
      const old = path.join(profileDir, 'music-graph.replaced-' + now() + '.sqlite');
      for (const suffix of ['-wal', '-shm']) {
        await fsp.rm(target + suffix, { force: true }).catch(() => {});
      }
      let moved = false;
      try {
        if (fs.existsSync(target)) {
          await fsp.rename(target, old);
          moved = true;
        }
        await fsp.copyFile(inspection.dbPath, target);
        const copied = await sha256File(target);
        if (copied !== String(inspection.manifest.files[0].sha256).toUpperCase()) {
          throw failure('backup-checksum-mismatch');
        }
        await fsp.rm(old, { force: true }).catch(() => {});
      } catch (error) {
        if (moved && fs.existsSync(old)) await fsp.rename(old, target).catch(() => {});
        throw error;
      }
      safeLog('profile-restored', { schema: inspection.manifest.schemaVersion });
      return { restored: true, manifest: inspection.manifest };
    } catch (error) {
      if (closed) error.profileClosed = true;
      throw error;
    } finally {
      await cleanupInspection(inspection);
      running = false;
      if (closed) {
        // The caller relaunches after this method. Keep the handle closed even
        // if a later cleanup step failed.
      }
    }
  }

  async function check(reason = 'schedule') {
    if (stopped) return { skipped: true, reason: 'stopped' };
    return runAuto(reason);
  }

  function start() {
    if (started || stopped) return;
    started = true;
    startTimer = setTimeout(() => { startTimer = null; void check('startup'); }, STARTUP_DELAY_MS);
    startTimer.unref?.();
    intervalTimer = setInterval(() => { void check('interval'); }, CHECK_INTERVAL_MS);
    intervalTimer.unref?.();
  }

  return {
    snapshot,
    configure,
    runNow(reason = 'manual', options = {}) {
      return runAuto(reason, options?.force === true);
    },
    exportProfile,
    restoreProfile,
    inspectArchive: (zipFile) => inspectArchive(zipFile, { expectedSchema: graph.schemaVersion }),
    discardInspection: (inspection) => cleanupInspection(inspection),
    check,
    start,
    stop() {
      stopped = true;
      if (startTimer) clearTimeout(startTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      startTimer = null;
      intervalTimer = null;
    },
    get running() { return running; },
  };
}

module.exports = {
  createProfileBackup,
  inspectArchive,
  createArchive,
  FORMAT,
  FORMAT_VERSION,
  WEEK_MS,
  RETRY_MS,
};
