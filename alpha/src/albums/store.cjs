'use strict';

// Local album storage for schema v5. Albums belong to Orbita: Zvuk is only a
// catalog/cover/stream provider. No stream URL, token, cookie or filesystem
// path is ever written here. Versions are immutable snapshots; generating a
// shelf never touches the playback queue.

const MAX_JSON = 200_000;
const MAX_TRACKS = 200;
const MAX_ITEMS = 60;
const MAX_TEXT = 500;
const SHELF_DEFAULTS = Object.freeze([
  {
    systemKey: 'album_day', name: 'Альбом дня',
    description: 'Один альбом, который стоит послушать целиком',
    category: 'daily', refreshMinutes: 24 * 60,
  },
  {
    systemKey: 'may_like', name: 'Альбомы, которые могут понравиться',
    description: 'Альбомы близких исполнителей и направлений',
    category: 'daily', refreshMinutes: 24 * 60,
  },
  {
    systemKey: 'new_worlds', name: 'Новые музыкальные миры',
    description: 'Альбомы незнакомых исполнителей с близким вкусом',
    category: 'weekly', refreshMinutes: 7 * 24 * 60,
  },
  {
    systemKey: 'return_favorite', name: 'Возвращение к любимому',
    description: 'Альбомы, к которым давно не возвращались',
    category: 'daily', refreshMinutes: 24 * 60,
  },
]);

function failure(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function cleanText(value, max = MAX_TEXT) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function titleKey(value) {
  return cleanText(value, 300).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function safeCover(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href.slice(0, 2048);
  } catch {
    return '';
  }
}

function parseJson(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function encoded(value, fallback = 'null') {
  let text;
  try { text = JSON.stringify(value); }
  catch { return fallback; }
  return typeof text === 'string' && text.length <= MAX_JSON ? text : fallback;
}

function safeId(value) {
  const text = String(value === undefined || value === null ? '' : value);
  return /^\d{1,24}$/.test(text) ? text : '';
}

function safeTrackId(value) {
  const text = String(value === undefined || value === null ? '' : value);
  return /^\d{1,24}$/.test(text) || /^local-[\w-]{1,80}$/.test(text) ? text : '';
}

function sanitizeArtist(value) {
  if (!value || typeof value !== 'object') return null;
  const title = cleanText(value.title || value.name, 300);
  if (!title) return null;
  return { id: safeId(value.id), title };
}

function sanitizeTrack(value, fallbackPosition = 0) {
  if (!value || typeof value !== 'object') return null;
  const id = safeTrackId(value.id);
  const title = cleanText(value.title, 400);
  if (!title) return null;
  const artists = Array.isArray(value.artists)
    ? value.artists.map(sanitizeArtist).filter(Boolean).slice(0, 20)
    : [];
  return {
    id,
    title,
    artist: cleanText(value.artist || artists.map((artist) => artist.title).join(', '), 500),
    artists,
    duration: Number.isFinite(value.duration) && value.duration >= 0 ? Math.min(value.duration, 1e8) : 0,
    recordingId: Number.isSafeInteger(value.recordingId) && value.recordingId > 0 ? value.recordingId : null,
    disc: Number.isSafeInteger(value.disc) && value.disc > 0 ? value.disc : 1,
    track: Number.isSafeInteger(value.track) && value.track > 0 ? value.track : fallbackPosition,
    trackTotal: Number.isSafeInteger(value.trackTotal) && value.trackTotal > 0 ? value.trackTotal : null,
    available: value.available !== false,
  };
}

function sanitizeAlbum(value) {
  if (!value || typeof value !== 'object') return null;
  const releaseGroupId = Number(value.releaseGroupId);
  if (!Number.isSafeInteger(releaseGroupId) || releaseGroupId <= 0) return null;
  const tracks = Array.isArray(value.tracks)
    ? value.tracks.map((track, index) => sanitizeTrack(track, index + 1)).filter(Boolean).slice(0, MAX_TRACKS)
    : [];
  return {
    releaseGroupId,
    releaseId: Number.isSafeInteger(value.releaseId) && value.releaseId > 0 ? value.releaseId : null,
    title: cleanText(value.title, 400) || 'Альбом',
    artist: cleanText(value.artist, 500),
    artistId: safeId(value.artistId),
    artistZvukId: safeId(value.artistZvukId),
    year: Number.isSafeInteger(value.year) && value.year > 0 ? value.year : null,
    type: cleanText(value.type, 80),
    edition: cleanText(value.edition, 80),
    editionLabel: cleanText(value.editionLabel, 120),
    cover: safeCover(value.cover),
    trackCount: Number.isSafeInteger(value.trackCount) && value.trackCount > 0 ? value.trackCount : tracks.length,
    durationMs: Number.isSafeInteger(value.durationMs) && value.durationMs > 0 ? value.durationMs : null,
    availability: ['full', 'partial', 'unconfirmed', 'unavailable'].includes(value.availability)
      ? value.availability : 'unconfirmed',
    provider: value.provider === 'zvuk' ? 'zvuk' : value.provider === 'local' ? 'local' : '',
    providerAlbumId: safeId(value.providerAlbumId),
    tracks,
  };
}

function sanitizeReason(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const output = {};
  if (Array.isArray(value.codes)) {
    output.codes = value.codes.map((code) => cleanText(code, 80)).filter(Boolean).slice(0, 20);
  }
  if (value.explanation && typeof value.explanation === 'object') {
    output.explanation = {};
    for (const [key, item] of Object.entries(value.explanation).slice(0, 20)) {
      if (typeof item === 'number' && Number.isFinite(item)) {
        output.explanation[cleanText(key, 60)] = Math.round(item * 1000) / 1000;
      }
    }
  }
  return output;
}

function createAlbumStore(database, repository) {
  if (!database?.status?.available) throw failure('graph-unavailable');
  const sql = (query) => database.prepare(query);
  const now = () => new Date().toISOString();

  function settingValue(key, fallback) {
    try {
      const row = sql('SELECT value FROM album_settings WHERE key = ?').get(String(key));
      return row ? row.value : fallback;
    } catch { return fallback; }
  }

  function setSetting(key, value) {
    const at = now();
    sql(`INSERT INTO album_settings(key, value, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(String(key), String(value), at);
    return value;
  }

  function settings() {
    return {
      auto: settingValue('auto', '1') === '1',
    };
  }

  function setAuto(enabled) {
    setSetting('auto', enabled === true ? '1' : '0');
    return settings();
  }

  function ensureSystemShelves() {
    const at = now();
    for (const shelf of SHELF_DEFAULTS) {
      sql(`INSERT INTO album_shelf(system_key, name, description, category, refresh_minutes,
        auto, active, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 1, 1, ?, ?)
        ON CONFLICT(system_key) DO UPDATE SET
          name = excluded.name, description = excluded.description,
          category = excluded.category, refresh_minutes = excluded.refresh_minutes`)
        .run(shelf.systemKey, shelf.name, shelf.description, shelf.category, shelf.refreshMinutes, at, at);
    }
    return true;
  }

  function shelfRow(key) {
    return sql('SELECT * FROM album_shelf WHERE system_key = ?').get(String(key));
  }

  function shelfById(id) {
    return sql('SELECT * FROM album_shelf WHERE id = ?').get(Number(id));
  }

  function currentVersion(shelfId) {
    const shelf = shelfById(shelfId);
    if (!shelf || !shelf.current_version) return null;
    return sql('SELECT * FROM album_shelf_version WHERE shelf_id = ? AND version = ?')
      .get(shelf.id, Number(shelf.current_version));
  }

  function versionItems(versionId) {
    return sql(`SELECT * FROM album_shelf_item WHERE version_id = ? ORDER BY position ASC`)
      .all(Number(versionId))
      .map((row) => ({
        id: row.id,
        position: row.position,
        releaseGroupId: row.release_group_id,
        releaseId: row.release_id,
        availability: row.availability,
        album: parseJson(row.album_json, null),
        score: parseJson(row.score_json, {}),
        reason: parseJson(row.reason_json, {}),
      }));
  }

  function shelfView(key, version = null) {
    const shelf = shelfRow(key);
    if (!shelf) return null;
    let chosen = null;
    if (version !== null && version !== undefined) {
      chosen = sql('SELECT * FROM album_shelf_version WHERE shelf_id = ? AND version = ?')
        .get(shelf.id, Number(version));
    } else {
      chosen = currentVersion(shelf.id);
    }
    return {
      shelf: {
        id: shelf.id,
        systemKey: shelf.system_key,
        name: shelf.name,
        description: shelf.description,
        category: shelf.category,
        refreshMinutes: shelf.refresh_minutes,
        auto: shelf.auto === 1,
        active: shelf.active === 1,
        currentVersion: shelf.current_version,
        status: shelf.status,
        updatedAt: shelf.updated_at,
      },
      version: chosen ? {
        id: chosen.id,
        version: chosen.version,
        createdAt: chosen.created_at,
        source: chosen.source,
        itemCount: chosen.item_count,
        fullCount: chosen.full_count,
        partialCount: chosen.partial_count,
        unconfirmedCount: chosen.unconfirmed_count,
        status: chosen.status,
        error: chosen.error,
      } : null,
      items: chosen ? versionItems(chosen.id) : [],
    };
  }

  function list() {
    return SHELF_DEFAULTS.map((definition) => {
      const value = shelfView(definition.systemKey);
      return value ? { ...value.shelf, version: value.version, items: value.items } : null;
    }).filter(Boolean);
  }

  function history(shelfKey, limit = 10) {
    const shelf = shelfRow(shelfKey);
    if (!shelf) return [];
    return sql(`SELECT id, version, created_at AS createdAt, item_count AS itemCount,
      full_count AS fullCount, partial_count AS partialCount, unconfirmed_count AS unconfirmedCount,
      status, error FROM album_shelf_version WHERE shelf_id = ? ORDER BY version DESC LIMIT ?`)
      .all(shelf.id, Math.max(1, Math.min(Number(limit) || 10, 50)));
  }

  function runs(shelfId, limit = 10) {
    return sql(`SELECT id, started_at AS startedAt, finished_at AS finishedAt, reason, result,
      candidates, matched, full_count AS fullCount, partial_count AS partialCount,
      unconfirmed_count AS unconfirmedCount, errors, version_id AS versionId
      FROM album_run WHERE shelf_id = ? ORDER BY id DESC LIMIT ?`)
      .all(Number(shelfId), Math.max(1, Math.min(Number(limit) || 10, 50)))
      .map((row) => ({ ...row, errors: parseJson(row.errors, []) }));
  }

  function lastRun(shelfId) {
    return runs(shelfId, 1)[0] || null;
  }

  function dueShelves(at = Date.now()) {
    const rows = sql(`SELECT s.* FROM album_shelf s WHERE s.active = 1 AND s.auto = 1
      AND (s.current_version IS NULL OR NOT EXISTS (
        SELECT 1 FROM album_shelf_version v
        WHERE v.shelf_id = s.id AND v.version = s.current_version
          AND (julianday(?) - julianday(v.created_at)) * 1440 < COALESCE(s.refresh_minutes, 1440)
      )) ORDER BY s.id`).all(new Date(at).toISOString());
    return rows.map((row) => ({
      id: row.id, systemKey: row.system_key, name: row.name,
      category: row.category, auto: row.auto === 1, active: row.active === 1,
    })).filter((row) => isDue(row.id, at));
  }

  function isDue(shelfId, at = Date.now()) {
    const shelf = shelfById(shelfId);
    if (!shelf || !shelf.active || !shelf.auto) return false;
    const lastRun = sql(`SELECT finished_at AS finishedAt, result FROM album_run
      WHERE shelf_id = ? ORDER BY id DESC LIMIT 1`).get(shelf.id);
    if (lastRun && ['kept', 'failed', 'no-candidates', 'no-full-edition', 'below-minimum',
      'cancelled', 'catalog-unavailable'].includes(lastRun.result) && lastRun.finishedAt) {
      const since = (at - Date.parse(lastRun.finishedAt)) / 60_000;
      if (Number.isFinite(since) && since < 6 * 60) return false;
    }
    if (!shelf.current_version) return true;
    const version = currentVersion(shelf.id);
    if (!version) return true;
    const ageMinutes = (at - Date.parse(version.created_at)) / 60_000;
    return !Number.isFinite(ageMinutes) || ageMinutes >= Number(shelf.refresh_minutes || 1440);
  }

  function commit(shelfKey, albums, meta = {}) {
    const shelf = shelfRow(shelfKey);
    if (!shelf) throw failure('album-shelf-not-found');
    const clean = (Array.isArray(albums) ? albums : [])
      .map(sanitizeAlbum).filter(Boolean).slice(0, MAX_ITEMS);
    if (!clean.length) throw failure('album-empty');
    const at = now();
    const version = Number(sql('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM album_shelf_version WHERE shelf_id = ?')
      .get(shelf.id).next);
    const fullCount = clean.filter((album) => album.availability === 'full').length;
    const partialCount = clean.filter((album) => album.availability === 'partial').length;
    const unconfirmedCount = clean.filter((album) => album.availability === 'unconfirmed').length;
    const source = cleanText(meta.source || 'album-discovery', 120);
    return database.transaction(() => {
      const result = sql(`INSERT INTO album_shelf_version(shelf_id, version, created_at, source, item_count,
        full_count, partial_count, unconfirmed_count, status, error)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL)`)
        .run(shelf.id, version, at, source, clean.length, fullCount, partialCount, unconfirmedCount);
      const versionId = Number(result.lastInsertRowid);
      clean.forEach((album, position) => {
        sql(`INSERT INTO album_shelf_item(version_id, release_group_id, release_id, position,
          album_json, score_json, reason_json, availability) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(versionId,
            Number.isSafeInteger(album.releaseGroupId) ? album.releaseGroupId : null,
            Number.isSafeInteger(album.releaseId) ? album.releaseId : null,
            position, encoded(album), encoded(meta.scores?.[position] || {}), encoded(meta.reasons?.[position] || {}),
            album.availability);
      });
      sql(`UPDATE album_shelf SET current_version = ?, status = 'ready', updated_at = ? WHERE id = ?`)
        .run(version, at, shelf.id);
      if (meta.reason && typeof meta.reason === 'object') {
        sql(`INSERT INTO album_run(shelf_id, started_at, finished_at, reason, result, candidates,
          matched, full_count, partial_count, unconfirmed_count, errors, version_id)
          VALUES(?, ?, ?, ?, 'updated', ?, ?, ?, ?, ?, ?, ?)`)
          .run(shelf.id, cleanText(meta.reason.startedAt || at, 40), at,
            cleanText(meta.reason.reason || 'manual', 40),
            Number(meta.reason.candidates) || 0,
            Number(meta.reason.matched) || clean.length,
            fullCount, partialCount, unconfirmedCount,
            encoded(Array.isArray(meta.reason.errors) ? meta.reason.errors.slice(0, 30) : []),
            versionId);
      }
      return { committed: true, shelfId: shelf.id, version, versionId, count: clean.length,
        fullCount, partialCount, unconfirmedCount };
    });
  }

  function reject(shelfKey, meta = {}) {
    const shelf = shelfRow(shelfKey);
    if (!shelf) throw failure('album-shelf-not-found');
    const at = now();
    const reason = meta.reason && typeof meta.reason === 'object' ? meta.reason : {};
    return database.transaction(() => {
      sql(`UPDATE album_shelf SET status = ?, updated_at = ? WHERE id = ?`)
        .run(cleanText(meta.status || 'kept', 40), at, shelf.id);
      sql(`INSERT INTO album_run(shelf_id, started_at, finished_at, reason, result, candidates,
        matched, full_count, partial_count, unconfirmed_count, errors, version_id)
        VALUES(?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, NULL)`)
        .run(shelf.id, cleanText(reason.startedAt || at, 40), at,
          cleanText(reason.reason || 'manual', 40), cleanText(meta.result || 'kept', 40),
          Number(reason.candidates) || 0,
          encoded(Array.isArray(reason.errors) ? reason.errors.slice(0, 30) : []));
      return { committed: false, kept: true, result: meta.result || 'kept', shelfId: shelf.id };
    });
  }

  function rememberArtist(value) {
    return repository.upsertArtist(value);
  }

  function rememberRecording(value) {
    return repository.upsertRecording(value);
  }

  function rememberReleaseGroup(value) {
    return repository.upsertReleaseGroup(value);
  }

  function rememberRelease(value, groupId) {
    return repository.upsertRelease(value, groupId);
  }

  function rememberReleaseTrack(value) {
    return repository.upsertReleaseTrack(value);
  }

  function artistById(artistId) {
    return sql('SELECT id, mbid, name FROM artist WHERE id = ?').get(Number(artistId)) || null;
  }

  function artistIdsForRecordings(recordingIds) {
    const ids = [...new Set((Array.isArray(recordingIds) ? recordingIds : [])
      .filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number))];
    if (!ids.length) return [];
    const result = new Set();
    for (let index = 0; index < ids.length; index += 300) {
      const chunk = ids.slice(index, index + 300);
      const marks = chunk.map(() => '?').join(',');
      for (const row of sql(`SELECT DISTINCT subject_id AS artistId FROM relation
        WHERE subject_type = 'artist' AND predicate = 'performed'
          AND object_type = 'recording' AND object_id IN (${marks})`).all(...chunk)) {
        result.add(row.artistId);
      }
    }
    return [...result];
  }

  function positiveRecordingIds(limit = 200) {
    return sql(`SELECT entity_id AS recordingId FROM rating
      WHERE entity_type = 'recording' AND value = 1 ORDER BY updated_at DESC LIMIT ?`)
      .all(Math.max(1, Number(limit) || 200))
      .map((row) => row.recordingId);
  }

  function mappedZvukArtistFromRecordings(artistId) {
    const rows = sql(`SELECT pm.provider_id AS trackId, pm.provider_parent_id AS albumId
      FROM relation r
      JOIN provider_mapping pm ON pm.entity_type = 'recording' AND pm.entity_id = r.object_id
      WHERE r.subject_type = 'artist' AND r.subject_id = ?
        AND r.object_type = 'recording' AND r.predicate = 'performed'
        AND pm.provider = 'zvuk'
      LIMIT 8`).all(Number(artistId));
    return rows;
  }

  function mappedRecordings(artistId, limit = 8) {
    return sql(`SELECT r.object_id AS recordingId, rec.mbid AS recordingMbid, rec.title
      FROM relation r JOIN recording rec ON rec.id = r.object_id
      WHERE r.subject_type = 'artist' AND r.subject_id = ?
        AND r.object_type = 'recording' AND r.predicate = 'performed'
      ORDER BY rec.updated_at DESC LIMIT ?`).all(Number(artistId), Math.max(1, Number(limit) || 8));
  }

  function findMapping(entityType, provider, providerId) {
    const row = sql(`SELECT entity_type, entity_id, provider, provider_id, provider_parent_id,
      basis, confidence, created_at, last_confirmed_at, confirmations
      FROM provider_mapping WHERE entity_type = ? AND provider = ? AND provider_id = ?`)
      .get(String(entityType), String(provider), String(providerId));
    return row || null;
  }

  function mappingsFor(entityType, entityId, provider = null) {
    const rows = provider
      ? sql(`SELECT * FROM provider_mapping WHERE entity_type = ? AND entity_id = ? AND provider = ?`)
        .all(String(entityType), Number(entityId), String(provider))
      : sql('SELECT * FROM provider_mapping WHERE entity_type = ? AND entity_id = ?')
        .all(String(entityType), Number(entityId));
    return rows;
  }

  function mapProvider(value) {
    if (!value || !value.entityType || !value.entityId || !value.provider || !value.providerId) return false;
    const existing = sql(`SELECT confidence FROM provider_mapping
      WHERE entity_type = ? AND entity_id = ? AND provider = ? AND provider_id = ?`)
      .get(String(value.entityType), Number(value.entityId), String(value.provider), String(value.providerId));
    if (existing?.confidence === 'confirmed' && value.confidence !== 'confirmed') {
      sql('UPDATE provider_mapping SET last_confirmed_at = ? WHERE entity_type = ? AND entity_id = ? AND provider = ? AND provider_id = ?')
        .run(now(), String(value.entityType), Number(value.entityId), String(value.provider), String(value.providerId));
      return true;
    }
    // Reuse the graph repository's confidence-rank rules: an automatic metadata
    // match can never downgrade a confirmed/manual album mapping.
    return Boolean(repository.mapProvider({
      entityType: value.entityType,
      entityId: value.entityId,
      provider: value.provider,
      providerId: value.providerId,
      parentId: value.parentId,
      basis: value.basis,
      confidence: value.confidence,
      evidenceKey: value.evidenceKey,
    }));
  }

  function linkGroupArtist(groupId, artistId, source = 'musicbrainz', confidence = 'metadata', basis = 'album-credit') {
    if (!groupId || !artistId) return false;
    return Boolean(repository.link({
      subjectType: 'artist', subjectId: Number(artistId),
      predicate: 'album_artist', objectType: 'release_group', objectId: Number(groupId),
      source, confidence, basis,
    }));
  }

  function linkGroupRelease(groupId, releaseId, source = 'musicbrainz') {
    if (!groupId || !releaseId) return false;
    return Boolean(repository.link({
      subjectType: 'release_group', subjectId: Number(groupId),
      predicate: 'has_release', objectType: 'release', objectId: Number(releaseId),
      source, confidence: 'metadata', basis: 'release-group',
    }));
  }

  function tagGroup(groupId, name, kind = 'tag', source = 'musicbrainz') {
    return Boolean(repository.tagEntity({
      entityType: 'release_group', entityId: Number(groupId),
      name, kind, source, confidence: 'tagged',
    }));
  }

  function groupArtists(groupId) {
    return sql(`SELECT a.id, a.mbid, a.name FROM relation r
      JOIN artist a ON a.id = r.subject_id
      WHERE r.subject_type = 'artist' AND r.predicate IN ('album_artist', 'associated_with')
        AND r.object_type = 'release_group' AND r.object_id = ?
      GROUP BY a.id ORDER BY a.name`).all(Number(groupId));
  }

  function groupTags(groupId) {
    return sql(`SELECT t.name, t.kind FROM entity_tag e JOIN tag t ON t.id = e.tag_id
      WHERE e.entity_type = 'release_group' AND e.entity_id = ? ORDER BY t.kind, t.name`)
      .all(Number(groupId));
  }

  function releasesForGroup(groupId) {
    return sql(`SELECT id, mbid, title, date, country, status, track_count AS trackCount,
      medium_count AS mediumCount, total_duration_ms AS totalDurationMs, edition,
      release_type AS releaseType, metadata_source AS metadataSource, updated_at AS updatedAt
      FROM release WHERE release_group_id = ? ORDER BY date ASC, id ASC`).all(Number(groupId));
  }

  function tracksForRelease(releaseId) {
    return sql(`SELECT rt.id, rt.recording_id AS recordingId, rt.medium_position AS disc,
      rt.track_position AS track, rt.title, rt.duration_ms AS durationMs, rt.artist_credit AS artistCredit,
      rt.track_total AS trackTotal, rt.medium_total AS mediumTotal,
      rec.mbid AS recordingMbid, rec.title AS recordingTitle
      FROM release_track rt JOIN recording rec ON rec.id = rt.recording_id
      WHERE rt.release_id = ? ORDER BY rt.medium_position ASC, rt.track_position ASC`).all(Number(releaseId));
  }

  function recordingArtists(recordingIds) {
    const ids = [...new Set((Array.isArray(recordingIds) ? recordingIds : []).filter(Number.isSafeInteger))];
    if (!ids.length) return new Map();
    const map = new Map();
    for (let index = 0; index < ids.length; index += 400) {
      const chunk = ids.slice(index, index + 400);
      const rows = sql(`SELECT r.object_id AS recording_id, a.id, a.name FROM relation r
        JOIN artist a ON a.id = r.subject_id
        WHERE r.predicate = 'performed' AND r.subject_type = 'artist'
          AND r.object_type = 'recording'
          AND r.object_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const row of rows) {
        if (!map.has(row.recording_id)) map.set(row.recording_id, []);
        const list = map.get(row.recording_id);
        if (!list.some((artist) => artist.id === row.id)) list.push({ id: row.id, name: row.name });
      }
    }
    return map;
  }

  function releaseTracksWithArtists(releaseId) {
    const rows = tracksForRelease(releaseId);
    const artists = recordingArtists(rows.map((row) => row.recordingId));
    return rows.map((row) => ({
      ...row,
      artist: (artists.get(row.recordingId) || []).map((artist) => artist.name).join(', '),
      artists: artists.get(row.recordingId) || [],
    }));
  }

  function groupCover(groupId) {
    const mapping = sql(`SELECT provider_id FROM provider_mapping
      WHERE entity_type = 'release' AND provider = 'zvuk' AND entity_id IN (
        SELECT id FROM release WHERE release_group_id = ?
      ) LIMIT 1`).get(Number(groupId));
    return mapping ? mapping.provider_id : '';
  }

  function albumRow(groupId) {
    return sql(`SELECT rg.id, rg.mbid, rg.title, rg.primary_type AS primaryType,
      rg.secondary_types AS secondaryTypes, rg.first_release_date AS firstReleaseDate,
      rg.artist_credit AS artistCredit, rg.disambiguation, rg.cover, rg.metadata_source AS metadataSource,
      rg.updated_at AS updatedAt,
      (SELECT MIN(r.date) FROM release r WHERE r.release_group_id = rg.id AND r.date <> '') AS firstDate,
      (SELECT COUNT(*) FROM release r WHERE r.release_group_id = rg.id) AS releaseCount
      FROM release_group rg WHERE rg.id = ?`).get(Number(groupId));
  }

  function albumDetail(groupId) {
    const group = albumRow(groupId);
    if (!group) return null;
    const artists = groupArtists(group.id);
    const tags = groupTags(group.id);
    const releases = releasesForGroup(group.id);
    return {
      group: {
        id: group.id,
        mbid: group.mbid,
        title: group.title,
        primaryType: group.primaryType,
        secondaryTypes: parseJson(group.secondaryTypes, []),
        firstReleaseDate: group.firstReleaseDate,
        firstDate: group.firstDate || group.firstReleaseDate,
        artistCredit: group.artistCredit,
        disambiguation: group.disambiguation,
        cover: safeCover(group.cover),
        metadataSource: group.metadataSource,
        updatedAt: group.updatedAt,
        releaseCount: Number(group.releaseCount) || 0,
      },
      artists,
      tags,
      releases: releases.map((release) => ({
        ...release,
        tracks: releaseTracksWithArtists(release.id),
      })),
    };
  }

  function candidateGroups(limit = 240) {
    const rows = sql(`SELECT rg.id, rg.mbid, rg.title, rg.primary_type AS primaryType,
      rg.secondary_types AS secondaryTypes, rg.first_release_date AS firstReleaseDate,
      rg.artist_credit AS artistCredit, rg.disambiguation, rg.cover, rg.metadata_source AS metadataSource,
      rg.updated_at AS updatedAt,
      (SELECT MIN(r.date) FROM release r WHERE r.release_group_id = rg.id AND r.date <> '') AS firstDate,
      (SELECT COUNT(*) FROM release r WHERE r.release_group_id = rg.id) AS releaseCount,
      (SELECT MAX(r.track_count) FROM release r WHERE r.release_group_id = rg.id) AS trackCount,
      (SELECT MAX(r.total_duration_ms) FROM release r WHERE r.release_group_id = rg.id) AS durationMs
      FROM release_group rg
      WHERE rg.title <> '' AND (rg.mbid IS NOT NULL OR rg.artist_credit <> '' OR EXISTS (
        SELECT 1 FROM relation r WHERE r.object_type = 'release_group' AND r.object_id = rg.id
          AND r.predicate IN ('album_artist', 'associated_with')
      ))
      ORDER BY rg.updated_at DESC LIMIT ?`).all(Math.max(1, Math.min(Number(limit) || 240, 500)));
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const artistRows = sql(`SELECT r.object_id AS group_id, a.id, a.mbid, a.name
      FROM relation r JOIN artist a ON a.id = r.subject_id
      WHERE r.subject_type = 'artist' AND r.predicate IN ('album_artist', 'associated_with')
        AND r.object_type = 'release_group'
        AND r.object_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const tagRows = sql(`SELECT e.entity_id AS group_id, t.name, t.kind
      FROM entity_tag e JOIN tag t ON t.id = e.tag_id
      WHERE e.entity_type = 'release_group'
        AND e.entity_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const artistMap = new Map();
    for (const row of artistRows) {
      if (!artistMap.has(row.group_id)) artistMap.set(row.group_id, []);
      artistMap.get(row.group_id).push({ id: row.id, mbid: row.mbid, name: row.name });
    }
    const tagMap = new Map();
    for (const row of tagRows) {
      if (!tagMap.has(row.group_id)) tagMap.set(row.group_id, []);
      tagMap.get(row.group_id).push({ name: row.name, kind: row.kind });
    }
    return rows.map((row) => ({
      id: row.id,
      mbid: row.mbid,
      title: row.title,
      primaryType: row.primaryType,
      secondaryTypes: parseJson(row.secondaryTypes, []),
      firstReleaseDate: row.firstReleaseDate,
      firstDate: row.firstDate || row.firstReleaseDate,
      artistCredit: row.artistCredit,
      disambiguation: row.disambiguation,
      cover: safeCover(row.cover),
      metadataSource: row.metadataSource,
      updatedAt: row.updatedAt,
      releaseCount: Number(row.releaseCount) || 0,
      trackCount: Number(row.trackCount) || 0,
      durationMs: Number(row.durationMs) || 0,
      artists: artistMap.get(row.id) || [],
      tags: tagMap.get(row.id) || [],
    }));
  }

  function candidateGroup(groupId) {
    const row = albumRow(groupId);
    if (!row) return null;
    const artists = groupArtists(row.id);
    const tags = groupTags(row.id);
    const releases = releasesForGroup(row.id);
    return {
      id: row.id,
      groupId: row.id,
      mbid: row.mbid,
      title: row.title,
      primaryType: row.primaryType,
      secondaryTypes: parseJson(row.secondaryTypes, []),
      firstReleaseDate: row.firstReleaseDate,
      firstDate: row.firstDate || row.firstReleaseDate,
      artistCredit: row.artistCredit,
      disambiguation: row.disambiguation,
      cover: safeCover(row.cover),
      metadataSource: row.metadataSource,
      updatedAt: row.updatedAt,
      releaseCount: Number(row.releaseCount) || 0,
      trackCount: Math.max(0, ...releases.map((release) => Number(release.trackCount) || 0)),
      durationMs: Math.max(0, ...releases.map((release) => Number(release.totalDurationMs) || 0)),
      artists: artists.map((artist) => ({ id: artist.id, mbid: artist.mbid, name: artist.name })),
      tags,
      releases,
      metadata: Boolean(row.mbid),
    };
  }

  function latestAlbumSnapshot(groupId) {
    const row = sql(`SELECT album_json FROM album_shelf_item
      WHERE release_group_id = ? ORDER BY version_id DESC, position ASC LIMIT 1`).get(Number(groupId));
    return row ? parseJson(row.album_json, null) : null;
  }

  function recentRecommendations(days = 21, limit = 300) {
    const since = new Date(Date.now() - Math.max(1, Number(days) || 21) * 86_400_000).toISOString();
    const rows = sql(`SELECT i.release_group_id AS releaseGroupId, MAX(v.created_at) AS recommendedAt
      FROM album_shelf_item i JOIN album_shelf_version v ON v.id = i.version_id
      WHERE v.created_at >= ? AND i.release_group_id IS NOT NULL
      GROUP BY i.release_group_id ORDER BY recommendedAt DESC LIMIT ?`).all(since, limit);
    return rows;
  }

  function recentlyRecommended(groupId, days = 10) {
    const since = new Date(Date.now() - Math.max(1, Number(days) || 10) * 86_400_000).toISOString();
    return Boolean(sql(`SELECT 1 FROM album_shelf_item i JOIN album_shelf_version v ON v.id = i.version_id
      WHERE i.release_group_id = ? AND v.created_at >= ? LIMIT 1`).get(Number(groupId), since));
  }

  function favorites() {
    return sql(`SELECT f.release_group_id AS releaseGroupId, f.created_at AS createdAt
      FROM album_favorite f ORDER BY f.created_at DESC`).all();
  }

  function isFavorite(groupId) {
    return Boolean(sql('SELECT 1 FROM album_favorite WHERE release_group_id = ?').get(Number(groupId)));
  }

  function ratingFor(groupId, source = 'album') {
    const row = sql(`SELECT value FROM rating WHERE entity_type = 'release_group'
      AND entity_id = ? AND source = ?`).get(Number(groupId), String(source));
    return row ? Number(row.value) : 0;
  }

  function setFavorite(groupId, liked) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) throw failure('album-invalid');
    if (liked) {
      sql(`INSERT INTO album_favorite(release_group_id, created_at) VALUES(?, ?)
        ON CONFLICT(release_group_id) DO NOTHING`).run(id, now());
    } else {
      sql('DELETE FROM album_favorite WHERE release_group_id = ?').run(id);
    }
    return isFavorite(id);
  }

  function recordEvent(type, groupId, detail = {}) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    const at = now();
    return Boolean(repository.event({
      type: cleanText(type, 40),
      entityType: 'release_group',
      entityId: id,
      createdAt: at,
      detail,
    }));
  }

  function openSession(groupId, releaseId, trackTotal) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const at = now();
    const result = sql(`INSERT INTO album_session(release_group_id, release_id, started_at, updated_at,
      track_total, completed_tracks, listened_ms, status, detail)
      VALUES(?, ?, ?, ?, ?, 0, 0, 'active', '{}')`)
      .run(id, Number.isSafeInteger(releaseId) ? releaseId : null, at, at,
        Number.isSafeInteger(trackTotal) && trackTotal > 0 ? trackTotal : 0);
    return Number(result.lastInsertRowid);
  }

  function updateSession(sessionId, value = {}) {
    const id = Number(sessionId);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    const at = now();
    sql(`UPDATE album_session SET updated_at = ?, track_total = COALESCE(?, track_total),
      completed_tracks = COALESCE(?, completed_tracks), listened_ms = COALESCE(?, listened_ms),
      status = COALESCE(?, status), detail = COALESCE(?, detail) WHERE id = ?`)
      .run(at,
        Number.isSafeInteger(value.trackTotal) && value.trackTotal > 0 ? value.trackTotal : null,
        Number.isSafeInteger(value.completedTracks) && value.completedTracks >= 0 ? value.completedTracks : null,
        Number.isSafeInteger(value.listenedMs) && value.listenedMs >= 0 ? value.listenedMs : null,
        value.status ? cleanText(value.status, 40) : null,
        value.detail ? encoded(value.detail, '{}') : null,
        id);
    return true;
  }

  function groupsForRecordingIds(recordingIds) {
    const ids = [...new Set((Array.isArray(recordingIds) ? recordingIds : [])
      .filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number))];
    if (!ids.length) return [];
    const result = new Set();
    for (let index = 0; index < ids.length; index += 300) {
      const chunk = ids.slice(index, index + 300);
      const marks = chunk.map(() => '?').join(',');
      for (const row of sql(`SELECT DISTINCT r.release_group_id AS groupId
        FROM release_track rt JOIN release r ON r.id = rt.release_id
        WHERE rt.recording_id IN (${marks}) AND r.release_group_id IS NOT NULL`).all(...chunk)) {
        result.add(row.groupId);
      }
      for (const row of sql(`SELECT DISTINCT rel.release_group_id AS groupId
        FROM relation r JOIN release rel ON rel.id = r.subject_id
        WHERE r.subject_type = 'release' AND r.predicate = 'contains'
          AND r.object_type = 'recording' AND r.object_id IN (${marks})
          AND rel.release_group_id IS NOT NULL`).all(...chunk)) {
        result.add(row.groupId);
      }
    }
    return [...result];
  }

  function groupsFromRatings(value = 1, limit = 200) {
    const rows = sql(`SELECT entity_id AS recordingId FROM rating
      WHERE entity_type = 'recording' AND value = ? ORDER BY updated_at DESC LIMIT ?`)
      .all(value, Math.max(1, Number(limit) || 200));
    return groupsForRecordingIds(rows.map((row) => row.recordingId));
  }

  function groupSignals(groupId) {
    const id = Number(groupId);
    const recordingIds = sql(`SELECT DISTINCT rt.recording_id AS recordingId
      FROM release_track rt JOIN release r ON r.id = rt.release_id
      WHERE r.release_group_id = ?
      UNION SELECT r.object_id FROM relation r JOIN release rel ON rel.id = r.subject_id
        WHERE r.subject_type = 'release' AND r.predicate = 'contains'
          AND rel.release_group_id = ?`).all(id, id).map((row) => row.recordingId);
    const signals = {
      recordingIds,
      likes: 0, dislikes: 0, completions: 0, plays: 0, skips: 0,
      lastPlayedAt: null, albumCompletes: 0, albumReplays: 0, albumPartials: 0,
      albumPlays: 0, lastAlbumAt: null, favorite: isFavorite(id),
    };
    if (recordingIds.length) {
      for (let index = 0; index < recordingIds.length; index += 300) {
        const chunk = recordingIds.slice(index, index + 300);
        const marks = chunk.map(() => '?').join(',');
        const ratings = sql(`SELECT value, COUNT(*) AS count FROM rating
          WHERE entity_type = 'recording' AND entity_id IN (${marks}) GROUP BY value`).all(...chunk);
        for (const row of ratings) {
          if (row.value === 1) signals.likes += Number(row.count) || 0;
          if (row.value === -1) signals.dislikes += Number(row.count) || 0;
        }
        const events = sql(`SELECT type, COUNT(*) AS count, MAX(created_at) AS lastAt
          FROM user_event WHERE recording_id IN (${marks}) GROUP BY type`).all(...chunk);
        for (const row of events) {
          const count = Number(row.count) || 0;
          if (row.type === 'complete') signals.completions += count;
          else if (row.type === 'play') signals.plays += count;
          else if (row.type === 'skip') signals.skips += count;
          if ((row.type === 'play' || row.type === 'complete') && row.lastAt &&
            (!signals.lastPlayedAt || row.lastAt > signals.lastPlayedAt)) signals.lastPlayedAt = row.lastAt;
        }
      }
    }
    const albumEvents = sql(`SELECT type, COUNT(*) AS count, MAX(created_at) AS lastAt
      FROM user_event WHERE entity_type = 'release_group' AND entity_id = ? GROUP BY type`).all(id);
    for (const row of albumEvents) {
      const count = Number(row.count) || 0;
      if (row.type === 'album_complete') signals.albumCompletes += count;
      else if (row.type === 'album_replay') signals.albumReplays += count;
      else if (row.type === 'album_partial') signals.albumPartials += count;
      else if (row.type === 'album_play') signals.albumPlays += count;
      if (row.lastAt && (!signals.lastAlbumAt || row.lastAt > signals.lastAlbumAt)) {
        signals.lastAlbumAt = row.lastAt;
      }
    }
    return signals;
  }

  function localArtistNames(limit = 20) {
    return sql(`SELECT artist, COUNT(*) AS trackCount FROM local_track
      WHERE artist <> '' AND artist <> 'Неизвестный исполнитель' AND artist <> 'Unknown Artist'
      GROUP BY artist ORDER BY COUNT(*) DESC LIMIT ?`).all(Math.max(1, Math.min(Number(limit) || 20, 60)))
      .map((row) => ({ name: row.artist, trackCount: Number(row.trackCount) || 0 }));
  }

  function localAlbums(limit = 80) {
    const rows = sql(`SELECT album, artist, COUNT(*) AS trackCount,
      SUM(COALESCE(duration_ms, 0)) AS durationMs, MAX(updated_at) AS updatedAt
      FROM local_track WHERE album <> '' AND artist <> ''
        AND artist <> 'Неизвестный исполнитель' AND artist <> 'Unknown Artist'
      GROUP BY album, artist HAVING COUNT(*) >= 2
      ORDER BY MAX(updated_at) DESC LIMIT ?`).all(Math.max(1, Math.min(Number(limit) || 80, 200)));
    return rows.map((row) => ({
      album: row.album,
      artist: row.artist,
      trackCount: Number(row.trackCount) || 0,
      durationMs: Number(row.durationMs) || 0,
      updatedAt: row.updatedAt,
    }));
  }

  function localAlbumTracks(album, artist) {
    const rows = sql(`SELECT local_id AS id, title, artist, album, duration_ms AS durationMs, format
      FROM local_track WHERE album = ? AND artist = ? ORDER BY title COLLATE NOCASE, local_id`)
      .all(String(album), String(artist));
    return rows.map((row, index) => ({
      id: row.id,
      title: row.title,
      artist: row.artist,
      artists: [],
      duration: row.durationMs ? Math.round(Number(row.durationMs) / 1000) : 0,
      recordingId: null,
      disc: 1,
      track: index + 1,
      trackTotal: rows.length,
      available: true,
      local: true,
    }));
  }

  function ensureLocalGroup(album, artist) {
    const title = cleanText(album, 300);
    const artistName = cleanText(artist, 300);
    if (!title || !artistName) return null;
    const key = titleKey(title);
    let existing = sql(`SELECT rg.id FROM release_group rg JOIN relation r
      ON r.object_type = 'release_group' AND r.object_id = rg.id
      AND r.predicate IN ('album_artist', 'associated_with')
      JOIN artist a ON a.id = r.subject_id
      WHERE rg.title = ? AND a.name = ? AND rg.mbid IS NULL LIMIT 1`).get(title, artistName);
    if (!existing) {
      // A local album may already exist as a local-identity release group
      // without an artist relation. Reuse only that null-MBID row; a MusicBrainz
      // album with the same title is a different work unless the artist matched.
      existing = sql(`SELECT id FROM release_group
        WHERE title_key = ? AND primary_type = 'Album' AND mbid IS NULL LIMIT 1`).get(key);
    }
    if (existing) {
      const artistId = repository.upsertArtist({ name: artistName });
      if (artistId) linkGroupArtist(existing.id, artistId, 'local-library', 'metadata', 'local-album');
      return existing.id;
    }
    const at = now();
    const groupResult = sql(`INSERT INTO release_group(title, title_key, primary_type, secondary_types,
      first_release_date, artist_credit, metadata_source, metadata_updated_at, created_at, updated_at)
      VALUES(?, ?, 'Album', '[]', '', ?, 'local-library', ?, ?, ?)`)
      .run(title, key, artistName, at, at, at);
    const groupId = Number(groupResult.lastInsertRowid);
    const artistId = repository.upsertArtist({ name: artistName });
    if (artistId) linkGroupArtist(groupId, artistId, 'local-library', 'metadata', 'local-album');
    const releaseResult = sql(`INSERT INTO release(release_group_id, title, title_key, date, country,
      status, track_count, medium_count, edition, release_type, metadata_source, metadata_updated_at,
      created_at, updated_at) VALUES(?, ?, ?, '', '', '', ?, 1, 'local', 'local-library',
      'local-library', ?, ?, ?)`).run(groupId, title, titleKey(title), 0, at, at, at);
    const releaseId = Number(releaseResult.lastInsertRowid);
    linkGroupRelease(groupId, releaseId, 'local-library');
    return groupId;
  }

  function localAlbumCandidates(limit = 40) {
    return localAlbums(limit).map((album) => {
      let groupId;
      try { groupId = ensureLocalGroup(album.album, album.artist); }
      catch { groupId = null; }
      if (!groupId) return null;
      const group = albumRow(groupId);
      if (!group) return null;
      return {
        groupId,
        mbid: null,
        title: group.title,
        baseTitle: group.title,
        primaryType: 'Album',
        secondaryTypes: [],
        firstReleaseDate: '',
        year: null,
        artistCredit: album.artist,
        artistIds: groupArtists(groupId).map((item) => item.id),
        artists: groupArtists(groupId).map((item) => ({ mbid: item.mbid, name: item.name })),
        edition: 'local',
        editionLabel: 'Локальный альбом · порядок не подтверждён',
        tags: [],
        releases: [],
        metadata: false,
        local: true,
        localAlbum: album,
      };
    }).filter(Boolean);
  }

  function albumStats() {
    const history = sql(`SELECT
      (SELECT COUNT(*) FROM release_group) AS releaseGroups,
      (SELECT COUNT(*) FROM release) AS releases,
      (SELECT COUNT(*) FROM release_track) AS releaseTracks,
      (SELECT COUNT(*) FROM release_track WHERE medium_position IS NOT NULL AND track_position IS NOT NULL) AS positionedTracks,
      (SELECT COUNT(*) FROM album_favorite) AS favorites,
      (SELECT COUNT(*) FROM album_shelf_version) AS versions,
      (SELECT COUNT(*) FROM album_session WHERE status = 'complete' AND completed_tracks >= 2) AS completedSessions,
      (SELECT COUNT(*) FROM user_event WHERE type = 'album_complete') AS albumCompletes,
      (SELECT COUNT(*) FROM user_event WHERE type = 'album_partial') AS albumPartials,
      (SELECT COUNT(*) FROM user_event WHERE type = 'album_play') AS albumPlays,
      (SELECT COUNT(*) FROM user_event WHERE type = 'album_open') AS albumOpens,
      (SELECT COUNT(*) FROM provider_mapping WHERE entity_type = 'release_group') AS mappedGroups,
      (SELECT COUNT(*) FROM provider_mapping WHERE entity_type = 'release') AS mappedReleases`).get();
    const byAvailability = sql(`SELECT i.availability, COUNT(*) AS count
      FROM album_shelf_item i
      JOIN album_shelf_version v ON v.id = i.version_id
      JOIN album_shelf s ON s.id = v.shelf_id AND s.current_version = v.version
      GROUP BY i.availability`).all();
    return {
      releaseGroups: Number(history.releaseGroups) || 0,
      releases: Number(history.releases) || 0,
      releaseTracks: Number(history.releaseTracks) || 0,
      positionedTracks: Number(history.positionedTracks) || 0,
      favorites: Number(history.favorites) || 0,
      versions: Number(history.versions) || 0,
      completedSessions: Number(history.completedSessions) || 0,
      albumCompletes: Number(history.albumCompletes) || 0,
      albumPartials: Number(history.albumPartials) || 0,
      albumPlays: Number(history.albumPlays) || 0,
      albumOpens: Number(history.albumOpens) || 0,
      mappedGroups: Number(history.mappedGroups) || 0,
      mappedReleases: Number(history.mappedReleases) || 0,
      availability: Object.fromEntries(byAvailability.map((row) => [row.availability, Number(row.count)])),
    };
  }

  function diagnostics() {
    const shelves = list().map((shelf) => ({
      id: shelf.id,
      systemKey: shelf.systemKey,
      name: shelf.name,
      currentVersion: shelf.currentVersion,
      status: shelf.status,
      updatedAt: shelf.updatedAt,
      version: shelf.version,
      items: shelf.items.map((item) => ({
        releaseGroupId: item.releaseGroupId,
        title: item.album?.title || '',
        artist: item.album?.artist || '',
        year: item.album?.year || null,
        availability: item.availability,
        edition: item.album?.editionLabel || '',
        providerAlbumId: item.album?.providerAlbumId || '',
        reason: item.reason,
      })),
      lastRun: lastRun(shelf.id),
      history: history(shelf.systemKey, 5),
    }));
    return {
      available: true,
      settings: settings(),
      stats: albumStats(),
      shelves,
    };
  }

  ensureSystemShelves();

  return {
    ensureSystemShelves,
    settings,
    setAuto,
    list,
    shelf: shelfView,
    history,
    runs,
    dueShelves,
    // Compatibility alias so the existing serial scheduler can be reused.
    duePlaylists: dueShelves,
    isDue,
    commit,
    reject,
    rememberArtist,
    rememberRecording,
    rememberReleaseGroup,
    rememberRelease,
    rememberReleaseTrack,
    artistById,
    artistIdsForRecordings,
    positiveRecordingIds,
    mappedZvukArtistFromRecordings,
    mappedRecordings,
    groupsForRecordingIds,
    groupsFromRatings,
    groupSignals,
    localArtistNames,
    localAlbums,
    localAlbumTracks,
    localAlbumCandidates,
    findMapping,
    mappingsFor,
    mapProvider,
    linkGroupArtist,
    linkGroupRelease,
    tagGroup,
    groupArtists,
    groupTags,
    releasesForGroup,
    releaseTracks: releaseTracksWithArtists,
    albumDetail,
    candidateGroups,
    candidateGroup,
    latestAlbumSnapshot,
    recentRecommendations,
    recentlyRecommended,
    favorites,
    isFavorite,
    ratingFor,
    setFavorite,
    recordEvent,
    openSession,
    updateSession,
    albumStats,
    diagnostics,
    get repository() { return repository; },
    get database() { return database; },
  };
}

module.exports = {
  createAlbumStore,
  SHELF_DEFAULTS,
  sanitizeAlbum,
  sanitizeTrack,
  safeCover,
  cleanText,
};
