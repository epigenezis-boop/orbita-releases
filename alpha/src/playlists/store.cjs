'use strict';

// Local playlist storage for schema v4. Every write is synchronous, validated
// and wrapped in a transaction. Playlist versions are immutable snapshots; the
// playback queue is never touched here.
//
// Only display metadata is persisted. Stream URLs, tokens, cookies, headers and
// absolute file paths are rejected or stripped before any value reaches SQLite.

const MINUTE_MS = 60_000;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 2_000;
const MAX_ITEMS = 1_000;
const MAX_TRACK_JSON = 20_000;
const MAX_REASON_JSON = 4_000;
const MAX_ERRORS_JSON = 8_000;
const ACTIONS = new Set(['pinned', 'excluded', 'ordered']);
const PROVIDERS = new Set(['zvuk', 'local']);
const AVAILABILITY = new Set(['unavailable', 'review', 'playable', 'available']);
const TRACK_KEYS = new Set([
  'id', 'title', 'artist', 'album', 'albumId', 'duration', 'artists', 'cover', 'source',
]);
const FORBIDDEN_JSON_KEYS = new Set([
  'url', 'path', 'filepath', 'filename', 'file', 'stream', 'streamurl', 'headers',
  'token', 'accesstoken', 'refreshtoken', 'cookie', 'cookies', 'authorization', 'secret',
]);

const SYSTEM_DEFINITIONS = Object.freeze([
  Object.freeze({
    systemKey: 'mix_day',
    name: 'Микс дня',
    category: 'daily',
    refreshMinutes: 24 * 60,
    description: 'Сбалансированный микс знакомого и нового',
  }),
  Object.freeze({
    systemKey: 'around_favorite',
    name: 'Вокруг любимого',
    category: 'daily',
    refreshMinutes: 24 * 60,
    description: 'Новая музыка рядом с любимыми исполнителями',
  }),
  Object.freeze({
    systemKey: 'new_horizons',
    name: 'Новые горизонты',
    category: 'daily',
    refreshMinutes: 24 * 60,
    description: 'Незнакомые исполнители с близким вкусом',
  }),
  Object.freeze({
    systemKey: 'weekly_discoveries',
    name: 'Открытия недели',
    category: 'weekly',
    refreshMinutes: 7 * 24 * 60,
    description: 'Новые находки без повторов прошлых выпусков',
  }),
]);

function failure(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toId(value, label = 'id') {
  let candidate = value;
  if (typeof candidate === 'string' && /^[1-9][0-9]{0,15}$/.test(candidate.trim())) {
    candidate = Number(candidate);
  }
  if (!Number.isSafeInteger(candidate) || candidate <= 0) {
    throw new TypeError(label + ' must be a positive integer');
  }
  return candidate;
}

function optionalId(value, label = 'id') {
  if (value === undefined || value === null || value === '') return null;
  return toId(value, label);
}

function cleanText(value, label, options = {}) {
  if (typeof value !== 'string') throw new TypeError(label + ' must be a string');
  const {
    min = 0, max = 200, allowEmpty = true, singleLine = true,
  } = options;
  let text = value.replace(/\u0000/g, '');
  if (singleLine) text = text.replace(/[\r\n\t\u0001-\u001f\u007f]/g, ' ');
  else text = text.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  text = text.trim();
  if (!allowEmpty && !text) throw new TypeError(label + ' must not be empty');
  if (text.length < min) throw new TypeError(label + ' is too short');
  if (text.length > max) throw new TypeError(label + ' is too long');
  return text;
}

function optionalText(value, label, options = {}) {
  if (value === undefined || value === null) return '';
  return cleanText(String(value), label, options);
}

function scrubText(value, max = 500) {
  let text = String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  // Defence in depth for error/run text: never persist obvious filesystem
  // locations, stream URLs or bearer tokens.
  text = text.replace(/\b[A-Za-z]:\\[^\s'"]+/g, '[path]');
  text = text.replace(/\\\\[^\s'"]+/g, '[path]');
  text = text.replace(/(?:^|\s)\/(?:Users|home|tmp|var|private|Volumes)\/[^\s'"]+/g, ' [path]');
  text = text.replace(/\b(?:https?|file):\/\/[^\s'"]+/gi, '[url]');
  text = text.replace(/\bBearer\s+[^\s'"]+/gi, 'Bearer [redacted]');
  text = text.replace(/\b(?:token|access_token|refresh_token)\s*[=:]\s*[^\s'",]+/gi, '[redacted]');
  return text.slice(0, max);
}

function sanitizeJsonValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return scrubText(value, 500);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object') return null;
  if (depth >= 6) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => sanitizeJsonValue(entry, depth + 1));
  }
  const result = {};
  let keys = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (keys >= 100) break;
    if (typeof key !== 'string' || !key || key.length > 100) continue;
    if (FORBIDDEN_JSON_KEYS.has(key.toLowerCase())) continue;
    result[key] = sanitizeJsonValue(entry, depth + 1);
    keys += 1;
  }
  return result;
}

function parseJson(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function jsonColumn(value, label, maxLength) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new TypeError(label + ' must be JSON serialisable');
  }
  if (typeof encoded !== 'string') throw new TypeError(label + ' must be JSON serialisable');
  if (encoded.length > maxLength) throw new TypeError(label + ' is too large');
  return encoded;
}

function normalizeReason(value) {
  if (value === undefined || value === null) return '{}';
  if (typeof value !== 'object') throw new TypeError('reason must be an object or array');
  return jsonColumn(sanitizeJsonValue(value), 'reason', MAX_REASON_JSON);
}

function normalizePosition(value, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new TypeError('position must be a positive integer');
    return null;
  }
  const position = toId(value, 'position');
  return position;
}

function normalizeTrackScalar(value, max) {
  if (typeof value === 'string') {
    const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return text ? text.slice(0, max) : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function normalizeCover(value) {
  if (typeof value !== 'string') return null;
  const url = value.trim().slice(0, 2_000);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null;
  } catch {
    // Relative/custom covers are allowed only when they are not local paths.
    if (url.startsWith('//') || url.startsWith('/') || /^[A-Za-z]:[\\/]/.test(url)) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
    return url;
  }
}

function sanitizeTrack(track) {
  if (!isPlainObject(track)) return null;
  const result = {};

  const id = normalizeTrackScalar(track.id, 200);
  if (id !== null) result.id = id;

  for (const [key, max] of [['title', 500], ['artist', 300], ['album', 300], ['albumId', 200]]) {
    if (!(key in track)) continue;
    const value = track[key];
    if (typeof value !== 'string') continue;
    const text = normalizeTrackScalar(value, max);
    if (text !== null) result[key] = text;
  }

  if ('duration' in track) {
    let duration = track.duration;
    if (typeof duration === 'string' && /^[0-9]+(?:\.[0-9]+)?$/.test(duration.trim())) {
      duration = Number(duration);
    }
    if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      result.duration = duration;
    }
  }

  if (Array.isArray(track.artists)) {
    const artists = [];
    const seen = new Set();
    for (const entry of track.artists.slice(0, 20)) {
      const title = typeof entry === 'string'
        ? entry
        : (isPlainObject(entry) && typeof (entry.title ?? entry.name) === 'string'
          ? (entry.title ?? entry.name) : null);
      if (!title) continue;
      const name = normalizeTrackScalar(title, 200);
      if (!name) continue;
      const rawId = isPlainObject(entry) ? (entry.id ?? entry.mbid) : '';
      const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 0
        ? String(rawId)
        : typeof rawId === 'string' ? normalizeTrackScalar(rawId, 100) || '' : '';
      const key = name.toLocaleLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      artists.push({ id, title: name });
    }
    if (artists.length) result.artists = artists;
  }

  if ('cover' in track) {
    const cover = normalizeCover(track.cover);
    if (cover) result.cover = cover;
  }

  if (typeof track.source === 'string' && PROVIDERS.has(track.source)) {
    result.source = track.source;
  }

  const keys = Object.keys(result);
  if (!keys.length) return null;
  if (JSON.stringify(result).length > MAX_TRACK_JSON) {
    throw new TypeError('track is too large');
  }
  return result;
}

function readTrack(value) {
  const parsed = parseJson(value, null);
  if (!parsed) return null;
  try {
    return sanitizeTrack(parsed);
  } catch {
    return null;
  }
}

function readReason(value) {
  const parsed = parseJson(value, {});
  if (parsed && typeof parsed === 'object') return parsed;
  return {};
}

function normalizeProvider(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new TypeError('provider must be a string');
  const provider = value.trim();
  if (!provider) return '';
  if (!PROVIDERS.has(provider)) throw new TypeError('provider must be zvuk or local');
  return provider;
}

function normalizeAvailability(value) {
  if (value === undefined || value === null || value === '') return 'unavailable';
  if (typeof value !== 'string') throw new TypeError('availability must be a string');
  const availability = value.trim();
  if (!AVAILABILITY.has(availability)) throw new TypeError('availability is not supported');
  return availability;
}

function normalizeItems(items) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  if (items.length > MAX_ITEMS) throw new TypeError('too many items');
  const explicit = items.some((item) => isPlainObject(item) && item.position !== undefined && item.position !== null);
  const positions = new Set();

  return items.map((item, index) => {
    if (!isPlainObject(item)) throw new TypeError('playlist item must be an object');
    let position;
    if (explicit) {
      position = normalizePosition(item.position, true);
    } else {
      position = index + 1;
    }
    if (positions.has(position)) throw new TypeError('duplicate item position');
    positions.add(position);

    const recordingId = optionalId(item.recordingId, 'recordingId');
    const provider = normalizeProvider(item.provider);
    const providerTrackId = optionalText(item.providerTrackId, 'providerTrackId', { max: 200 });
    const providerParentId = optionalText(item.providerParentId, 'providerParentId', { max: 200 });
    const source = optionalText(item.source, 'source', { max: 80 });
    const confidence = optionalText(item.confidence, 'confidence', { max: 40 });
    const availability = normalizeAvailability(item.availability);
    const reason = normalizeReason(item.reason);
    const track = sanitizeTrack(item.track);
    const trackJson = track ? jsonColumn(track, 'track', MAX_TRACK_JSON) : 'null';

    return {
      recordingId,
      provider,
      providerTrackId,
      providerParentId,
      position,
      source,
      reason,
      confidence,
      availability,
      trackJson,
    };
  });
}

function normalizeErrors(value) {
  if (value === undefined || value === null) return '[]';
  const list = Array.isArray(value) ? value : [value];
  const cleaned = [];
  for (const entry of list.slice(0, 50)) {
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'string') {
      const text = scrubText(entry, 500);
      if (text) cleaned.push(text);
      continue;
    }
    if (typeof entry === 'object') {
      const sanitized = sanitizeJsonValue(entry);
      cleaned.push(sanitized === null ? '{}' : sanitized);
    }
  }
  return jsonColumn(cleaned, 'errors', MAX_ERRORS_JSON);
}

function normalizeStatus(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return cleanText(String(value), 'status', { max: 40, allowEmpty: false });
}

function normalizePersonalization(value) {
  if (value === undefined || value === null) return null;
  return cleanText(String(value), 'personalization', { max: 60, allowEmpty: false });
}

function normalizeRunReason(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return scrubText(value, 200);
  if (typeof value === 'object') {
    return jsonColumn(sanitizeJsonValue(value), 'reason', 1_000);
  }
  return scrubText(String(value), 200);
}

function timestampMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value instanceof Date) {
    const time = value.getTime();
    if (!Number.isFinite(time)) throw new TypeError('timestamp is invalid');
    return time;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('timestamp is invalid');
    return value;
  }
  if (typeof value === 'string') {
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw new TypeError('timestamp is invalid');
    return time;
  }
  throw new TypeError('timestamp is invalid');
}

function normalizeTimestamp(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return new Date(timestampMs(value)).toISOString();
}

function toCount(value, label) {
  if (value === undefined || value === null) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(label + ' must be a non-negative integer');
  return value;
}

function createPlaylistStore(database, options = {}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.exec !== 'function') {
    throw new TypeError('createPlaylistStore requires a database handle');
  }
  if (database.status && database.status.available === false) {
    throw failure('graph-unavailable', 'music graph is unavailable');
  }
  if (!isPlainObject(options)) throw new TypeError('createPlaylistStore options must be an object');
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw new TypeError('createPlaylistStore now must be a function');
  }

  const clock = options.now || Date.now;
  const sql = (query) => database.prepare(query);
  let transactionDepth = 0;

  function nowMs() {
    return timestampMs(clock(), Date.now());
  }

  function nowIso() {
    return new Date(nowMs()).toISOString();
  }

  function runTransaction(work) {
    if (typeof database.transaction === 'function') return database.transaction(work);
    if (transactionDepth > 0) return work();
    database.exec('BEGIN IMMEDIATE');
    transactionDepth = 1;
    try {
      const result = work();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* best effort */ }
      throw error;
    } finally {
      transactionDepth = 0;
    }
  }

  function playlistRow(id) {
    const row = sql('SELECT * FROM playlist WHERE id = ?').get(id);
    if (!row) throw failure('playlist-not-found', 'playlist not found');
    return row;
  }

  function versionRow(playlistId, versionNumber) {
    return sql('SELECT * FROM playlist_version WHERE playlist_id = ? AND version = ?')
      .get(playlistId, versionNumber) || null;
  }

  function versionMeta(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      playlistId: Number(row.playlist_id),
      version: Number(row.version),
      createdAt: row.created_at,
      source: row.source,
      tasteVersion: row.taste_version === null || row.taste_version === undefined
        ? null : Number(row.taste_version),
      itemCount: Number(row.item_count),
      status: row.status,
      error: row.error === undefined ? null : row.error,
    };
  }

  function coverFor(version) {
    if (!version) return null;
    const rows = sql('SELECT track_json FROM playlist_item WHERE version_id = ? ORDER BY position ASC LIMIT 200')
      .all(version.id);
    for (const row of rows) {
      const track = readTrack(row.track_json);
      if (track?.cover) return track.cover;
    }
    return null;
  }

  function summary(row) {
    const current = row.current_version === null || row.current_version === undefined
      ? null
      : versionRow(row.id, Number(row.current_version));
    const meta = versionMeta(current);
    return {
      id: Number(row.id),
      systemKey: row.system_key === null || row.system_key === undefined ? null : row.system_key,
      name: row.name,
      description: row.description,
      type: row.type,
      category: row.category,
      active: Boolean(row.active),
      auto: Boolean(row.auto),
      refreshMinutes: row.refresh_minutes === null || row.refresh_minutes === undefined
        ? null : Number(row.refresh_minutes),
      personalization: row.personalization,
      status: row.status,
      currentVersion: row.current_version === null || row.current_version === undefined
        ? null : Number(row.current_version),
      version: meta ? {
        version: meta.version,
        createdAt: meta.createdAt,
        itemCount: meta.itemCount,
        status: meta.status,
        source: meta.source,
      } : null,
      cover: coverFor(current),
    };
  }

  function itemsFor(version) {
    if (!version) return [];
    return sql(`SELECT id, recording_id, provider, provider_track_id, provider_parent_id,
      position, source, reason, confidence, availability, track_json, created_at
      FROM playlist_item WHERE version_id = ? ORDER BY position ASC`).all(version.id)
      .map((row) => ({
        id: Number(row.id),
        recordingId: row.recording_id === null || row.recording_id === undefined
          ? null : Number(row.recording_id),
        provider: row.provider,
        providerTrackId: row.provider_track_id,
        providerParentId: row.provider_parent_id,
        position: Number(row.position),
        source: row.source,
        reason: readReason(row.reason),
        confidence: row.confidence,
        availability: row.availability,
        track: readTrack(row.track_json),
        createdAt: row.created_at,
      }));
  }

  function overridesFor(playlistId) {
    return sql(`SELECT recording_id, action, position, updated_at FROM playlist_override
      WHERE playlist_id = ?
      ORDER BY CASE action WHEN 'ordered' THEN 0 WHEN 'pinned' THEN 1 ELSE 2 END,
        position IS NULL, position, recording_id`).all(playlistId)
      .map((row) => ({
        recordingId: Number(row.recording_id),
        action: row.action,
        position: row.position === null || row.position === undefined ? null : Number(row.position),
        updatedAt: row.updated_at,
      }));
  }

  function versionsFor(playlistId) {
    return sql(`SELECT * FROM playlist_version WHERE playlist_id = ?
      ORDER BY version DESC`).all(playlistId).map(versionMeta);
  }

  function ensureSystemPlaylists(definitions) {
    let source = SYSTEM_DEFINITIONS;
    if (definitions !== undefined) {
      if (!Array.isArray(definitions)) throw new TypeError('definitions must be an array');
      if (definitions.length > 100) throw new TypeError('too many playlist definitions');
      const seen = new Set();
      source = definitions.map((definition) => {
        if (!isPlainObject(definition)) throw new TypeError('playlist definition must be an object');
        const systemKey = cleanText(definition.systemKey, 'systemKey', {
          max: 60, allowEmpty: false,
        });
        if (seen.has(systemKey)) throw new TypeError('duplicate systemKey');
        seen.add(systemKey);
        return {
          systemKey,
          name: cleanText(definition.name, 'name', { max: MAX_NAME, allowEmpty: false }),
          category: optionalText(definition.category, 'category', { max: 40 }),
          refreshMinutes: definition.refreshMinutes === undefined || definition.refreshMinutes === null
            ? null : toCount(definition.refreshMinutes, 'refreshMinutes'),
          description: optionalText(definition.description, 'description', {
            max: MAX_DESCRIPTION, singleLine: false,
          }),
        };
      });
    }

    return runTransaction(() => {
      const at = nowIso();
      const insert = sql(`INSERT INTO playlist(system_key, name, description, type, category,
        active, auto, refresh_minutes, personalization, status, current_version, created_at, updated_at)
        VALUES(?, ?, ?, 'smart', ?, 1, 1, ?, 'unknown', 'new', NULL, ?, ?)
        ON CONFLICT(system_key) DO UPDATE SET
          name = excluded.name,
          description = CASE WHEN playlist.description = '' THEN excluded.description ELSE playlist.description END,
          category = CASE WHEN playlist.category = '' THEN excluded.category ELSE playlist.category END,
          refresh_minutes = COALESCE(playlist.refresh_minutes, excluded.refresh_minutes),
          updated_at = excluded.updated_at`);
      for (const definition of source) {
        insert.run(definition.systemKey, definition.name, definition.description, definition.category,
          definition.refreshMinutes, at, at);
      }
      const keys = source.map((definition) => definition.systemKey);
      if (!keys.length) return [];
      const placeholders = keys.map(() => '?').join(',');
      const rows = sql('SELECT * FROM playlist WHERE system_key IN (' + placeholders + ')').all(...keys);
      const byKey = new Map(rows.map((row) => [row.system_key, row]));
      return keys.map((key) => byKey.get(key)).filter(Boolean).map(summary);
    });
  }

  function settings() {
    const row = sql("SELECT value FROM playlist_settings WHERE key = 'auto'").get();
    return { auto: !(row && (row.value === '0' || row.value === 'false')) };
  }

  function readIntegerSetting(key, fallback) {
    const row = sql('SELECT value FROM playlist_settings WHERE key = ?').get(key);
    if (!row) return fallback;
    const value = Number(row.value);
    return Number.isSafeInteger(value) ? value : fallback;
  }

  // User-facing quality controls. They live together with `auto` but are
  // returned separately so the original `settings()` shape stays stable.
  function preferences() {
    return {
      mixNovelty: Math.max(0, Math.min(100, readIntegerSetting('mixNovelty', 50))),
      minItems: Math.max(1, Math.min(200, readIntegerSetting('minItems', 10))),
    };
  }

  function setPreference(key, value) {
    const limits = { mixNovelty: [0, 100], minItems: [1, 200] };
    const bounds = limits[key];
    if (!bounds) throw new TypeError('unknown playlist preference');
    if (!Number.isSafeInteger(value)) throw new TypeError(key + ' must be an integer');
    const normalized = Math.max(bounds[0], Math.min(bounds[1], value));
    runTransaction(() => {
      sql(`INSERT INTO playlist_settings(key, value, updated_at) VALUES(?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(key, String(normalized), nowIso());
    });
    return preferences();
  }

  function setAuto(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('auto setting must be a boolean');
    runTransaction(() => {
      sql(`INSERT INTO playlist_settings(key, value, updated_at) VALUES('auto', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(enabled ? '1' : '0', nowIso());
    });
    return settings();
  }

  function setMixNovelty(value) {
    const current = preferences().mixNovelty;
    return setPreference('mixNovelty', Number.isSafeInteger(value) ? value : current);
  }

  function setMinItems(value) {
    const current = preferences().minItems;
    return setPreference('minItems', Number.isSafeInteger(value) ? value : current);
  }

  function runs(playlistId, limit = 20) {
    const id = toId(playlistId);
    playlistRow(id);
    const safeLimit = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : 20));
    return sql(`SELECT * FROM generation_run WHERE playlist_id = ?
      ORDER BY id DESC LIMIT ?`).all(id, safeLimit).map((row) => ({
      id: Number(row.id),
      playlistId: Number(row.playlist_id),
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      reason: row.reason,
      result: row.result,
      candidates: Number(row.candidates),
      matched: Number(row.matched),
      errors: parseJson(row.errors, []),
      versionId: row.version_id === null || row.version_id === undefined ? null : Number(row.version_id),
    }));
  }

  function list() {
    return sql('SELECT * FROM playlist ORDER BY id ASC').all().map(summary);
  }

  function get(playlistId) {
    const id = toId(playlistId);
    const row = playlistRow(id);
    const current = row.current_version === null || row.current_version === undefined
      ? null : versionRow(id, Number(row.current_version));
    return {
      playlist: { ...summary(row), createdAt: row.created_at, updatedAt: row.updated_at },
      version: versionMeta(current),
      items: itemsFor(current),
      overrides: overridesFor(id),
      versions: versionsFor(id),
    };
  }

  function version(playlistId, versionNumber) {
    const id = toId(playlistId);
    const number = toId(versionNumber, 'version');
    const row = playlistRow(id);
    const snapshot = versionRow(id, number);
    if (!snapshot) throw failure('version-not-found', 'playlist version not found');
    return {
      playlist: { ...summary(row), createdAt: row.created_at, updatedAt: row.updated_at },
      version: versionMeta(snapshot),
      items: itemsFor(snapshot),
      overrides: overridesFor(id),
    };
  }

  function createManual(input) {
    if (!isPlainObject(input)) throw new TypeError('playlist input must be an object');
    const name = cleanText(input.name, 'name', { max: MAX_NAME, allowEmpty: false });
    const description = optionalText(input.description, 'description', {
      max: MAX_DESCRIPTION, singleLine: false,
    });
    const at = nowIso();
    const result = runTransaction(() => sql(`INSERT INTO playlist(system_key, name, description,
      type, category, active, auto, refresh_minutes, personalization, status, current_version,
      created_at, updated_at)
      VALUES(NULL, ?, ?, 'manual', '', 1, 0, NULL, 'unknown', 'ready', NULL, ?, ?)`)
      .run(name, description, at, at));
    return summary(playlistRow(Number(result.lastInsertRowid)));
  }

  function rename(playlistId, input) {
    const id = toId(playlistId);
    if (!isPlainObject(input)) throw new TypeError('rename input must be an object');
    const current = playlistRow(id);
    const name = input.name === undefined
      ? current.name
      : cleanText(input.name, 'name', { max: MAX_NAME, allowEmpty: false });
    const description = input.description === undefined
      ? current.description
      : optionalText(input.description, 'description', {
        max: MAX_DESCRIPTION, singleLine: false,
      });
    runTransaction(() => {
      sql('UPDATE playlist SET name = ?, description = ?, updated_at = ? WHERE id = ?')
        .run(name, description, nowIso(), id);
    });
    return summary(playlistRow(id));
  }

  function remove(playlistId) {
    const id = toId(playlistId);
    const row = playlistRow(id);
    if (row.type !== 'manual' || row.system_key !== null) {
      throw failure('system-playlist', 'system playlists cannot be deleted');
    }
    runTransaction(() => {
      // Explicit cleanup keeps deletes safe even if the caller did not enable
      // SQLite foreign keys on a raw connection.
      sql(`DELETE FROM playlist_item WHERE version_id IN
        (SELECT id FROM playlist_version WHERE playlist_id = ?)`).run(id);
      sql('DELETE FROM playlist_version WHERE playlist_id = ?').run(id);
      sql('DELETE FROM playlist_override WHERE playlist_id = ?').run(id);
      sql('DELETE FROM generation_run WHERE playlist_id = ?').run(id);
      sql('DELETE FROM playlist WHERE id = ?').run(id);
    });
    return true;
  }

  function setActive(playlistId, enabled) {
    const id = toId(playlistId);
    if (typeof enabled !== 'boolean') throw new TypeError('active must be a boolean');
    playlistRow(id);
    runTransaction(() => {
      sql('UPDATE playlist SET active = ?, updated_at = ? WHERE id = ?')
        .run(enabled ? 1 : 0, nowIso(), id);
    });
    return summary(playlistRow(id));
  }

  function createVersion(playlistId, input) {
    const id = toId(playlistId);
    if (!isPlainObject(input)) throw new TypeError('version input must be an object');
    const row = playlistRow(id);
    const normalized = normalizeItems(input.items);
    if (row.type === 'smart' && normalized.length === 0) {
      throw failure('empty-version', 'smart playlists require at least one item');
    }
    const status = normalizeStatus(input.status, 'ready');
    const source = optionalText(input.source, 'source', { max: 80 });
    const tasteVersion = input.tasteVersion === undefined || input.tasteVersion === null
      ? null : toId(input.tasteVersion, 'tasteVersion');
    const error = input.error === undefined || input.error === null
      ? null : scrubText(input.error, 500);
    const personalization = normalizePersonalization(input.personalization);

    return runTransaction(() => {
      const next = Number(sql(
        'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM playlist_version WHERE playlist_id = ?'
      ).get(id).next);
      const at = nowIso();
      const result = sql(`INSERT INTO playlist_version(playlist_id, version, created_at, source,
        taste_version, item_count, status, error) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, next, at, source, tasteVersion, normalized.length, status, error);
      const versionId = Number(result.lastInsertRowid);
      const insertItem = sql(`INSERT INTO playlist_item(version_id, recording_id, provider,
        provider_track_id, provider_parent_id, position, source, reason, confidence,
        availability, track_json, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const item of normalized) {
        insertItem.run(versionId, item.recordingId, item.provider, item.providerTrackId,
          item.providerParentId, item.position, item.source, item.reason, item.confidence,
          item.availability, item.trackJson, at);
      }
      sql(`UPDATE playlist SET current_version = ?, status = ?,
        personalization = COALESCE(?, personalization), updated_at = ? WHERE id = ?`)
        .run(next, status, personalization, at, id);
      return { versionId, version: next, itemCount: normalized.length };
    });
  }

  function addManualVersion(playlistId, items, reason) {
    const id = toId(playlistId);
    const row = playlistRow(id);
    if (row.type !== 'manual') throw failure('not-manual', 'manual versions require a manual playlist');
    if (!Array.isArray(items)) throw new TypeError('items must be an array');
    // Manual edits are defined by the array order the caller supplies. Drop
    // stale position fields so a reorder or removal always renumbers 1..n.
    const ordered = items.map((item) => {
      if (!isPlainObject(item)) return item;
      const copy = { ...item };
      delete copy.position;
      return copy;
    });
    return runTransaction(() => {
      const created = createVersion(id, {
        items: ordered,
        source: 'manual-edit',
        status: 'ready',
      });
      const at = nowIso();
      recordRun({
        playlistId: id,
        startedAt: at,
        finishedAt: at,
        reason: normalizeRunReason(reason || 'manual-edit'),
        result: 'manual',
        candidates: items.length,
        matched: items.length,
        errors: [],
        versionId: created.versionId,
      });
      return created;
    });
  }

  function setOverride(playlistId, recordingId, action, position) {
    const id = toId(playlistId);
    playlistRow(id);
    const recording = toId(recordingId, 'recordingId');
    if (action === null) return removeOverride(id, recording);
    if (!ACTIONS.has(action)) throw new TypeError('action must be pinned, excluded or ordered');
    const order = action === 'ordered'
      ? normalizePosition(position, true)
      : normalizePosition(position, false);
    const at = nowIso();
    runTransaction(() => {
      sql(`INSERT INTO playlist_override(playlist_id, recording_id, action, position, updated_at)
        VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(playlist_id, recording_id, action) DO UPDATE SET
          position = excluded.position, updated_at = excluded.updated_at`)
        .run(id, recording, action, order, at);
    });
    return { recordingId: recording, action, position: order, updatedAt: at };
  }

  function removeOverride(playlistId, recordingId, action) {
    const id = toId(playlistId);
    const recording = toId(recordingId, 'recordingId');
    playlistRow(id);
    let result;
    if (action === undefined || action === null) {
      result = sql('DELETE FROM playlist_override WHERE playlist_id = ? AND recording_id = ?')
        .run(id, recording);
    } else {
      if (!ACTIONS.has(action)) throw new TypeError('action must be pinned, excluded or ordered');
      result = sql(`DELETE FROM playlist_override
        WHERE playlist_id = ? AND recording_id = ? AND action = ?`).run(id, recording, action);
    }
    return Number(result.changes || 0);
  }

  function setOverrides(playlistId, overrides) {
    const id = toId(playlistId);
    playlistRow(id);
    if (!Array.isArray(overrides)) throw new TypeError('overrides must be an array');
    if (overrides.length > MAX_ITEMS) throw new TypeError('too many overrides');
    const normalized = overrides.map((entry, index) => {
      if (!isPlainObject(entry)) throw new TypeError('override must be an object');
      const recording = toId(entry.recordingId ?? entry.recording_id, 'recordingId');
      const action = entry.action;
      if (!ACTIONS.has(action)) throw new TypeError('action must be pinned, excluded or ordered');
      const position = action === 'ordered'
        ? normalizePosition(entry.position ?? index + 1, true)
        : normalizePosition(entry.position, false);
      return { recording, action, position };
    });
    const at = nowIso();
    runTransaction(() => {
      sql('DELETE FROM playlist_override WHERE playlist_id = ?').run(id);
      const insert = sql(`INSERT INTO playlist_override(playlist_id, recording_id, action,
        position, updated_at) VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(playlist_id, recording_id, action) DO UPDATE SET
          position = excluded.position, updated_at = excluded.updated_at`);
      for (const entry of normalized) {
        insert.run(id, entry.recording, entry.action, entry.position, at);
      }
    });
    return overridesFor(id);
  }

  function recordRun(input) {
    if (!isPlainObject(input)) throw new TypeError('run input must be an object');
    const playlistId = toId(input.playlistId);
    playlistRow(playlistId);
    const startedAt = normalizeTimestamp(input.startedAt, nowIso());
    const finishedAt = input.finishedAt === undefined || input.finishedAt === null
      ? null : normalizeTimestamp(input.finishedAt, null);
    const reason = normalizeRunReason(input.reason);
    const result = scrubText(input.result === undefined || input.result === null ? '' : input.result, 40);
    if (!result) throw new TypeError('result must not be empty');
    const candidates = toCount(input.candidates, 'candidates');
    const matched = toCount(input.matched, 'matched');
    const errors = normalizeErrors(input.errors);
    const versionId = optionalId(input.versionId, 'versionId');
    if (versionId !== null) {
      const owned = sql('SELECT id FROM playlist_version WHERE id = ? AND playlist_id = ?')
        .get(versionId, playlistId);
      if (!owned) throw failure('version-not-found', 'playlist version not found');
    }
    return runTransaction(() => {
      const inserted = sql(`INSERT INTO generation_run(playlist_id, started_at, finished_at,
        reason, result, candidates, matched, errors, version_id)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(playlistId, startedAt, finishedAt, reason, result, candidates, matched, errors, versionId);
      let status = null;
      const normalizedResult = result.toLowerCase();
      if (normalizedResult === 'error' || normalizedResult === 'failed') status = 'error';
      else if (versionId !== null) status = 'ready';
      if (status) {
        sql('UPDATE playlist SET status = ?, updated_at = ? WHERE id = ?')
          .run(status, nowIso(), playlistId);
      }
      return Number(inserted.lastInsertRowid);
    });
  }

  function setStatus(playlistId, status, personalization, error) {
    const id = toId(playlistId);
    playlistRow(id);
    const nextStatus = normalizeStatus(status, null);
    if (!nextStatus) throw new TypeError('status must not be empty');
    const nextPersonalization = normalizePersonalization(personalization);
    if (error !== undefined && error !== null) scrubText(error, 500);
    runTransaction(() => {
      sql(`UPDATE playlist SET status = ?,
        personalization = COALESCE(?, personalization), updated_at = ? WHERE id = ?`)
        .run(nextStatus, nextPersonalization, nowIso(), id);
    });
    return summary(playlistRow(id));
  }

  function historyRecordingIds(playlistId) {
    const id = toId(playlistId);
    playlistRow(id);
    const rows = sql(`SELECT DISTINCT item.recording_id
      FROM playlist_item AS item
      JOIN playlist_version AS version ON version.id = item.version_id
      WHERE version.playlist_id = ? AND item.recording_id IS NOT NULL`).all(id);
    return new Set(rows.map((row) => Number(row.recording_id)));
  }

  function isDue(playlistOrId, now) {
    let row;
    let versionInfo = null;
    if (typeof playlistOrId === 'number' || typeof playlistOrId === 'string') {
      row = playlistRow(toId(playlistOrId));
    } else if (isPlainObject(playlistOrId)) {
      row = playlistOrId;
    } else {
      throw new TypeError('isDue expects a playlist id or playlist object');
    }

    // The scheduler honours the global auto switch; a disabled engine has no
    // due playlists even when individual refresh intervals have elapsed.
    if (!settings().auto) return false;

    const active = row.active === undefined ? true : Boolean(row.active);
    const auto = row.auto === undefined ? true : Boolean(row.auto);
    if (!active || !auto) return false;

    const currentVersion = row.currentVersion ?? row.current_version;
    if (isPlainObject(row.version)) {
      versionInfo = row.version;
    } else if (currentVersion !== undefined && currentVersion !== null) {
      const stored = versionRow(toId(row.id), Number(currentVersion));
      versionInfo = versionMeta(stored);
    }
    // A missing current version is always due for an active, automatic smart
    // playlist. Manual playlists are excluded above by auto = 0.
    if (!versionInfo) return true;

    const rawRefresh = row.refreshMinutes ?? row.refresh_minutes;
    if (rawRefresh === undefined || rawRefresh === null) return false;
    const refresh = Number(rawRefresh);
    if (!Number.isFinite(refresh) || refresh < 0) return false;
    const created = Date.parse(versionInfo.createdAt);
    if (!Number.isFinite(created)) return true;
    const reference = timestampMs(now, nowMs());
    return reference >= created + refresh * MINUTE_MS;
  }

  function duePlaylists(now) {
    const reference = timestampMs(now, nowMs());
    return list().filter((playlist) => isDue(playlist, reference));
  }

  return {
    ensureSystemPlaylists,
    settings,
    setAuto,
    preferences,
    setMixNovelty,
    setMinItems,
    runs,
    list,
    get,
    version,
    createManual,
    rename,
    remove,
    setActive,
    createVersion,
    addManualVersion,
    setOverride,
    removeOverride,
    setOverrides,
    recordRun,
    setStatus,
    historyRecordingIds,
    isDue,
    duePlaylists,
    sanitizeTrack: (track) => sanitizeTrack(track),
  };
}

module.exports = {
  createPlaylistStore,
  sanitizeTrack,
  SYSTEM_DEFINITIONS,
};
