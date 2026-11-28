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

  const events = sql(`SELECT id, type, recording_id, created_at, played_ms, duration_ms, provider, detail
    FROM user_event WHERE created_at >= ? ORDER BY id DESC LIMIT ?`).all(since, maxEvents)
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

  const byType = Object.fromEntries(sql('SELECT type, COUNT(*) AS count FROM user_event GROUP BY type')
    .all().map((row) => [row.type, Number(row.count)]));
  const totalEvents = Number(sql('SELECT COUNT(*) AS count FROM user_event').get()?.count || 0);
  const linkedEvents = Number(sql('SELECT COUNT(*) AS count FROM user_event WHERE recording_id IS NOT NULL').get()?.count || 0);
  const localEvents = Number(sql("SELECT COUNT(*) AS count FROM user_event WHERE provider = 'local'").get()?.count || 0);
  const zvukEvents = Number(sql("SELECT COUNT(*) AS count FROM user_event WHERE provider = 'zvuk'").get()?.count || 0);
  const ratingRows = sql('SELECT value, COUNT(*) AS count FROM rating GROUP BY value').all();
  const ratingsByValue = { like: 0, dislike: 0 };
  for (const row of ratingRows) {
    if (row.value === 1) ratingsByValue.like += Number(row.count);
    if (row.value === -1) ratingsByValue.dislike += Number(row.count);
  }
  const totals = sql(`SELECT (SELECT COUNT(*) FROM recording) AS recordings,
    (SELECT COUNT(*) FROM artist) AS artists, (SELECT COUNT(*) FROM tag) AS tags,
    (SELECT COUNT(*) FROM local_track) AS localTracks`).get();
  const range = sql('SELECT MIN(created_at) AS first, MAX(created_at) AS last FROM user_event').get();
  const lastUpdated = sql("SELECT value FROM graph_meta WHERE key = 'last_updated'").get()?.value || null;

  return {
    events,
    ratings,
    recordings,
    artists,
    recordingArtists: links.map((row) => ({ recording_id: row.recording_id, artist_id: row.artist_id })),
    recordingTags,
    artistTags,
    counts: {
      events: totalEvents,
      loadedEvents: events.length,
      ratings: Number(sql('SELECT COUNT(*) AS count FROM rating').get()?.count || 0),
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
    (SELECT value FROM graph_meta WHERE key = 'last_updated') AS lastUpdated`).get();
  return [row?.eventCount, row?.eventId, row?.ratingCount, row?.ratingUpdated, row?.lastUpdated].join('|');
}

module.exports = { loadTasteData, loadTasteRevision };
