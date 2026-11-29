'use strict';

// Read-only snapshot for the Taste Engine. Keeps SQL out of the pure engine and
// never exposes absolute paths, tokens, stream URLs or raw SQLite handles.

const DAY = 24 * 60 * 60_000;
const CHUNK = 400;

function chunks(values, size = CHUNK) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function placeholders(values) {
  return values.map(() => '?').join(',');
}

function parseDetail(value) {
  if (!value || typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function loadTasteData(database, options = {}) {
  if (!database?.status?.available) throw new Error('graph-unavailable');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxEvents = Number.isSafeInteger(options.maxEvents) && options.maxEvents > 0
    ? Math.min(options.maxEvents, 100_000) : 50_000;
  const maxHistoryDays = Number.isFinite(options.maxHistoryDays) && options.maxHistoryDays > 0
    ? Math.min(options.maxHistoryDays, 3650) : 730;
  const since = new Date(now - maxHistoryDays * DAY).toISOString();
  const sql = (query) => database.prepare(query);

  const events = sql(`SELECT id, type, recording_id, created_at, played_ms, duration_ms, provider, provider_track_id, detail
    FROM user_event WHERE created_at >= ? AND entity_type <> 'release_group'
    ORDER BY id DESC LIMIT ?`).all(since, maxEvents)
    .map((event) => ({ ...event, detail: parseDetail(event.detail) }));
  const ratings = sql(`SELECT entity_type, entity_id, source, value, updated_at
    FROM rating ORDER BY updated_at DESC`).all();

  const recordingIds = new Set();
  for (const event of events) if (event.recording_id) recordingIds.add(event.recording_id);
  for (const rating of ratings) if (rating.entity_type === 'recording' && rating.entity_id) recordingIds.add(rating.entity_id);
  const idList = [...recordingIds];

  const recordings = [];
  for (const chunk of chunks(idList)) {
    recordings.push(...sql(`SELECT id, title, mbid, duration_ms FROM recording WHERE id IN (${placeholders(chunk)})`).all(...chunk));
  }
  const recordingSet = new Set(recordings.map((recording) => recording.id));

  const links = sql(`SELECT subject_id AS artist_id, object_id AS recording_id
    FROM relation WHERE predicate = 'performed' AND subject_type = 'artist'
      AND object_type = 'recording' AND source IN ('musicbrainz', 'local-library')`).all()
    .filter((row) => recordingSet.has(row.recording_id));
  const artistIds = new Set(links.map((row) => row.artist_id));

  const artists = [];
  for (const chunk of chunks([...artistIds])) {
    artists.push(...sql(`SELECT id, name, mbid FROM artist WHERE id IN (${placeholders(chunk)})`).all(...chunk));
  }
  const artistSet = new Set(artists.map((artist) => artist.id));

  const tags = sql(`SELECT entity_tag.entity_type, entity_tag.entity_id, tag.name, tag.kind
    FROM entity_tag JOIN tag ON tag.id = entity_tag.tag_id`).all().filter((row) =>
    row.entity_type === 'recording' ? recordingSet.has(row.entity_id)
      : row.entity_type === 'artist' ? artistSet.has(row.entity_id) : false);
  const recordingTags = tags.filter((row) => row.entity_type === 'recording')
    .map(({ entity_id, name, kind }) => ({ recording_id: entity_id, name, kind }));
  const artistTags = tags.filter((row) => row.entity_type === 'artist')
    .map(({ entity_id, name, kind }) => ({ artist_id: entity_id, name, kind }));

  // Album-level evidence is kept separate from recording events. It can raise
  // artist/genre affinity but never re-counts a track completion.
  const albumRatings = sql(`SELECT entity_id AS release_group_id, value, updated_at
    FROM rating WHERE entity_type = 'release_group' ORDER BY updated_at DESC LIMIT 2000`).all();
  const albumEvents = sql(`SELECT entity_id AS release_group_id, type, created_at, detail
    FROM user_event WHERE entity_type = 'release_group'
      AND type IN ('album_complete','album_replay','album_like','album_dislike','album_unlike')
    ORDER BY id DESC LIMIT 2000`).all();
  const albumGroupIds = new Set([
    ...albumRatings.map((row) => row.release_group_id),
    ...albumEvents.map((row) => row.release_group_id),
  ].filter(Boolean));
  const albumArtists = new Map();
  const albumTags = new Map();
  if (albumGroupIds.size) {
    const ids = [...albumGroupIds];
    for (let index = 0; index < ids.length; index += CHUNK) {
      const chunk = ids.slice(index, index + CHUNK);
      const marks = placeholders(chunk);
      for (const row of sql(`SELECT r.object_id AS release_group_id, r.subject_id AS artist_id
        FROM relation r WHERE r.subject_type = 'artist' AND r.predicate = 'album_artist'
          AND r.object_type = 'release_group' AND r.object_id IN (${marks})`).all(...chunk)) {
        if (!albumArtists.has(row.release_group_id)) albumArtists.set(row.release_group_id, []);
        albumArtists.get(row.release_group_id).push(row.artist_id);
      }
      for (const row of sql(`SELECT e.entity_id AS release_group_id, t.name, t.kind
        FROM entity_tag e JOIN tag t ON t.id = e.tag_id
        WHERE e.entity_type = 'release_group' AND e.entity_id IN (${marks})`).all(...chunk)) {
        if (!albumTags.has(row.release_group_id)) albumTags.set(row.release_group_id, []);
        albumTags.get(row.release_group_id).push({ name: row.name, kind: row.kind });
      }
    }
  }
  const albumSignals = [
    ...albumRatings.map((row) => ({
      release_group_id: row.release_group_id,
      type: row.value === 1 ? 'album_like' : row.value === -1 ? 'album_dislike' : 'album_unlike',
      value: Number(row.value) || 0,
      at: row.updated_at,
      artist_ids: albumArtists.get(row.release_group_id) || [],
      tags: albumTags.get(row.release_group_id) || [],
    })),
    ...albumEvents.map((row) => ({
      release_group_id: row.release_group_id,
      type: row.type,
      value: row.type === 'album_like' ? 1 : row.type === 'album_dislike' ? -1 : 0,
      at: row.created_at,
      artist_ids: albumArtists.get(row.release_group_id) || [],
      tags: albumTags.get(row.release_group_id) || [],
    })),
  ];

  const albumArtistIds = new Set([...albumArtists.values()].flat().filter(Boolean));
  const missingArtistIds = [...albumArtistIds].filter((id) => !artistSet.has(id));
  for (let index = 0; index < missingArtistIds.length; index += CHUNK) {
    const chunk = missingArtistIds.slice(index, index + CHUNK);
    const rows = sql(`SELECT id, name, mbid FROM artist WHERE id IN (${placeholders(chunk)})`).all(...chunk);
    artists.push(...rows);
    for (const row of rows) artistSet.add(row.id);
  }
  for (let index = 0; index < missingArtistIds.length; index += CHUNK) {
    const chunk = missingArtistIds.slice(index, index + CHUNK);
    const rows = sql(`SELECT entity_tag.entity_type, entity_tag.entity_id, tag.name, tag.kind
      FROM entity_tag JOIN tag ON tag.id = entity_tag.tag_id
      WHERE entity_tag.entity_type = 'artist' AND entity_tag.entity_id IN (${placeholders(chunk)})`).all(...chunk);
    artistTags.push(...rows.filter((row) => row.entity_type === 'artist')
      .map(({ entity_id, name, kind }) => ({ artist_id: entity_id, name, kind })));
  }

  const byType = Object.fromEntries(sql(`SELECT type, COUNT(*) AS count FROM user_event
    WHERE entity_type <> 'release_group' GROUP BY type`).all()
    .map((row) => [row.type, Number(row.count)]));
  const totalEvents = Number(sql(`SELECT COUNT(*) AS count FROM user_event
    WHERE entity_type <> 'release_group'`).get()?.count || 0);
  const linkedEvents = Number(sql(`SELECT COUNT(*) AS count FROM user_event
    WHERE entity_type <> 'release_group' AND recording_id IS NOT NULL`).get()?.count || 0);
  const localEvents = Number(sql(`SELECT COUNT(*) AS count FROM user_event
    WHERE entity_type <> 'release_group' AND provider = 'local'`).get()?.count || 0);
  const zvukEvents = Number(sql(`SELECT COUNT(*) AS count FROM user_event
    WHERE entity_type <> 'release_group' AND provider = 'zvuk'`).get()?.count || 0);
  const ratingRows = sql(`SELECT value, COUNT(*) AS count FROM rating
    WHERE entity_type = 'recording' GROUP BY value`).all();
  const ratingsByValue = { like: 0, dislike: 0 };
  for (const row of ratingRows) {
    if (row.value === 1) ratingsByValue.like += Number(row.count);
    if (row.value === -1) ratingsByValue.dislike += Number(row.count);
  }
  const totals = sql(`SELECT (SELECT COUNT(*) FROM recording) AS recordings,
    (SELECT COUNT(*) FROM artist) AS artists, (SELECT COUNT(*) FROM tag) AS tags,
    (SELECT COUNT(*) FROM local_track) AS localTracks`).get();
  const range = sql(`SELECT MIN(created_at) AS first, MAX(created_at) AS last FROM user_event
    WHERE entity_type <> 'release_group'`).get();
  const lastUpdated = sql("SELECT value FROM graph_meta WHERE key = 'last_updated'").get()?.value || null;

  const releaseTags = options.streaming ? sql(
    "SELECT DISTINCT r.object_id AS recording_id, t.name, t.kind FROM relation r " +
    "JOIN release edition ON edition.id = r.subject_id " +
    "JOIN entity_tag et ON et.entity_id = edition.release_group_id AND et.entity_type = 'release_group' " +
    "JOIN tag t ON t.id = et.tag_id WHERE r.subject_type = 'release' AND r.object_type = 'recording' " +
    "AND r.predicate = 'contains' AND r.source = 'musicbrainz' AND et.source = 'musicbrainz' " +
    "AND NOT EXISTS (SELECT 1 FROM release_group g WHERE g.id = edition.release_group_id " +
    "AND (g.secondary_types LIKE '%Compilation%' OR g.secondary_types LIKE '%Soundtrack%'))"
  ).all() : [];
  const streamingMappings = options.streaming ? sql("SELECT entity_id, provider_id FROM provider_mapping WHERE entity_type = 'recording' AND provider = 'zvuk' AND confidence IN ('identifier', 'confirmed', 'metadata') ORDER BY last_confirmed_at DESC LIMIT 5000").all() : [];

  return {
    events,
    streamingMappings,
    releaseTags,
    ratings,
    recordings,
    artists,
    recordingArtists: links.map((row) => ({ recording_id: row.recording_id, artist_id: row.artist_id })),
    recordingTags,
    artistTags,
    albumSignals,
    counts: {
      events: totalEvents,
      loadedEvents: events.length,
      ratings: Number(sql(`SELECT COUNT(*) AS count FROM rating
        WHERE entity_type = 'recording'`).get()?.count || 0),
      recordings: Number(totals?.recordings || 0),
      artists: Number(totals?.artists || 0),
      tags: Number(totals?.tags || 0),
      localTracks: Number(totals?.localTracks || 0),
      linkedEvents,
      unlinkedEvents: Math.max(0, totalEvents - linkedEvents),
      localEvents,
      zvukEvents,
      byType,
      ratingsByValue,
      firstEventAt: range?.first || null,
      lastEventAt: range?.last || null,
    },
    lastUpdated,
    generatedAt: new Date(now).toISOString(),
  };
}

function loadTasteRevision(database) {
  if (!database?.status?.available) return '0';
  const row = database.prepare(`SELECT
    (SELECT COUNT(*) FROM user_event) AS eventCount,
    (SELECT COALESCE(MAX(id), 0) FROM user_event) AS eventId,
    (SELECT COUNT(*) FROM rating) AS ratingCount,
    (SELECT COALESCE(MAX(updated_at), '') FROM rating) AS ratingUpdated,
    (SELECT COUNT(*) FROM rating WHERE entity_type = 'release_group') AS albumRatingCount,
    (SELECT COALESCE(MAX(entity_id), 0) FROM user_event WHERE entity_type = 'release_group') AS albumEventId,
    (SELECT COALESCE(MAX(created_at), '') FROM user_event WHERE entity_type = 'release_group') AS albumEventUpdated,
    (SELECT value FROM graph_meta WHERE key = 'last_updated') AS lastUpdated`).get();
  return [row?.eventCount, row?.eventId, row?.ratingCount, row?.ratingUpdated,
    row?.albumRatingCount, row?.albumEventId, row?.albumEventUpdated, row?.lastUpdated].join('|');
}

module.exports = { loadTasteData, loadTasteRevision };
