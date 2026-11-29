'use strict';

// Playlist Engine 0.1.
//
// Generates the four smart playlists described in ./README.md from an existing
// playlist store, the local Taste profile, a Music Graph snapshot and an
// isolated Discovery instance. The generator is deliberately pure with respect
// to Electron, SQLite, the network and the player queue: every dependency is
// injected and can be replaced by a fixture in a Node test.
//
// Nothing here starts playback, edits the queue, writes remote playlists or
// reads a stream URL. Playability is always decided by the injected provider.

const {
  CONFIG: DEFAULT_CONFIG,
  NOVELTY: DEFAULT_NOVELTY,
  RULE_KEYS,
  SYSTEM_PLAYLISTS,
  TASTE_VERSION,
  mergeConfig,
} = require('./config.cjs');

const { randomInt } = require('node:crypto');
const { THEME_TAGS, themeEvidence, streamingEvidence, variation, familiarWeight, sequenceMix } = require('./autonomous.cjs');

const SOURCE = Object.freeze({
  LISTENBRAINZ: 'listenbrainz',
  LOCAL: 'local',
  TASTE: 'taste',
});

const ALLOWED_SOURCES = new Set(Object.values(SOURCE));

const NOVELTY_CODES = new Set([
  'novelty-familiar',
  'novelty-known-artist',
  'novelty-new-artist',
  'novelty-unknown',
]);

const ALLOWED_REASON_CODES = new Set([
  'taste-artist',
  'taste-genre',
  'taste-tag',
  'listenbrainz',
  'new-artist',
  'weekly-discovery',
  'local-library',
  'zvuk-familiar',
  'theme-match',
  'pinned',
  ...NOVELTY_CODES,
]);

const NON_PLAYABLE = new Set(['unavailable', 'review', 'blocked', 'pending', 'not-found']);

// Bounded diagnostic vocabulary returned by provider.lastRejection(). Unknown
// values are ignored so a provider cannot leak arbitrary text into run rows.
const REJECTION_CODES = new Set([
  'not-found',
  'ambiguous',
  'title-mismatch',
  'artist-mismatch',
  'duration-mismatch',
  'edition-mismatch',
  'insufficient-metadata',
  'network',
]);

const PLAYBACK_EVENTS = new Set(['play', 'complete', 'replay', 'skip']);
const LIKE_EVENTS = new Set(['like', 'favorite_add']);
const DISLIKE_EVENTS = new Set(['dislike']);

const EVENT_SCORE = Object.freeze({
  play: 0.25,
  complete: 1,
  replay: 1.5,
  skip: -1.5,
  like: 3,
  favorite_add: 3,
  dislike: -3,
  unlike: 0,
  favorite_remove: 0,
});

const TRACK_FIELDS = Object.freeze([
  'id', 'title', 'artist', 'album', 'albumId', 'duration', 'artists', 'cover', 'source', 'mbid',
]);

class PlaylistEngineError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PlaylistEngineError';
    this.code = code;
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function lower(value) {
  return text(value).toLowerCase();
}

function entityKey(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'string') {
    const normalized = value.trim();
    return normalized || null;
  }
  return null;
}

function normKey(value) {
  const key = entityKey(value);
  return key === null ? null : key.toLowerCase();
}

function finite(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

function clampInteger(value, min, max, fallback) {
  const numeric = finite(value);
  if (numeric === null) return fallback;
  return Math.max(min, Math.min(max, Math.round(numeric)));
}

// Preferences are owned by the store/service. The engine only clamps the values
// it receives so a bad caller cannot request an absurd target share or minimum.
function normalizePreferences(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    mixNovelty: clampInteger(source.mixNovelty, 0, 100, 50),
    minItems: clampInteger(source.minItems, 1, 200, 10),
  };
}

function targetOf(ruleKey, config) {
  const configured = config?.targets?.[ruleKey];
  if (Number.isFinite(configured) && configured > 0) return Math.round(configured);
  const ruleTarget = config?.rules?.[ruleKey]?.target;
  if (Number.isFinite(ruleTarget) && ruleTarget > 0) return Math.round(ruleTarget);
  return Math.max(1, Number(config?.limits?.maxCandidates) || 30);
}

function emitProgress(onProgress, payload) {
  if (typeof onProgress !== 'function' || !payload || typeof payload !== 'object') return;
  try {
    onProgress(payload);
  } catch {
    // Progress is cosmetic; a broken listener must never abort generation.
  }
}

function nowMsOf(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) {
    const numeric = value.getTime();
    return Number.isFinite(numeric) ? numeric : Date.now();
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const numeric = Date.parse(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return Date.now();
}

function iso(value) {
  return new Date(value).toISOString();
}

function addKey(set, value) {
  const key = normKey(value);
  if (key) set.add(key);
  return key;
}

function hasAny(set, values) {
  for (const value of values || []) {
    const key = normKey(value);
    if (key && set.has(key)) return true;
  }
  return false;
}

function uniqueVisible(values) {
  const output = [];
  const seen = new Set();
  for (const value of values) {
    const display = text(value);
    if (!display) continue;
    const key = lower(display);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(display);
  }
  return output;
}

// A short stable error code. Paths and tokens must never reach a run row or the
// playlist status text, so Windows drive paths are collapsed before storage.
function errorCode(error) {
  if (!error) return 'generation-failed';
  const code = text(error.code);
  if (code) return code.slice(0, 120);
  const message = text(error.message) || String(error);
  return message
    .split('\n')[0]
    .replace(/[A-Za-z]:\\[^\s]+/g, '[path]')
    .slice(0, 160) || 'generation-failed';
}

function pushError(state, code) {
  if (!code) return;
  const value = text(code).slice(0, 200);
  if (!value || state.errors.includes(value)) return;
  if (state.errors.length >= state.maxErrors) return;
  state.errors.push(value);
}

function createAbortError() {
  const error = new Error('cancelled');
  error.name = 'AbortError';
  error.code = 'cancelled';
  return error;
}

function checkAbort(signal) {
  if (!signal) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  else if (signal.aborted) throw createAbortError();
}

function isAbort(error, signal) {
  if (signal?.aborted) return true;
  return error?.name === 'AbortError' || error?.code === 'cancelled' ||
    error?.code === 'ABORT_ERR';
}

// ---------------------------------------------------------------------------
// Listener model
// ---------------------------------------------------------------------------

function normalizeProfile(value) {
  const profile = value && typeof value === 'object' ? value : {};
  const sufficiency = lower(profile.sufficiency);
  const sufficient = typeof profile.sufficient === 'boolean'
    ? profile.sufficient
    : ['emerging', 'usable', 'strong'].includes(sufficiency);
  return {
    ...profile,
    sufficient,
    preferredArtists: Array.isArray(profile.preferredArtists) ? profile.preferredArtists : [],
    negativeArtists: Array.isArray(profile.negativeArtists) ? profile.negativeArtists : [],
    preferredGenres: Array.isArray(profile.preferredGenres) ? profile.preferredGenres : [],
    preferredTags: Array.isArray(profile.preferredTags) ? profile.preferredTags : [],
    negativeGenres: Array.isArray(profile.negativeGenres) ? profile.negativeGenres : [],
    negativeTags: Array.isArray(profile.negativeTags) ? profile.negativeTags : [],
    frequentRecordings: Array.isArray(profile.frequentRecordings) ? profile.frequentRecordings : [],
    newInterests: Array.isArray(profile.newInterests) ? profile.newInterests : [],
  };
}

function buildSnapshotIndex(snapshot) {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const artistsById = new Map();
  const recordingsById = new Map();
  const links = new Map();

  for (const row of Array.isArray(source.artists) ? source.artists : []) {
    const id = entityKey(row?.id);
    if (id) artistsById.set(id, row);
  }
  for (const row of Array.isArray(source.recordings) ? source.recordings : []) {
    const id = entityKey(row?.id);
    if (id) recordingsById.set(id, row);
  }
  for (const row of Array.isArray(source.recordingArtists) ? source.recordingArtists : []) {
    const recordingId = entityKey(row?.recording_id ?? row?.recordingId);
    const artistId = entityKey(row?.artist_id ?? row?.artistId);
    if (!recordingId || !artistId) continue;
    let list = links.get(recordingId);
    if (!list) {
      list = new Set();
      links.set(recordingId, list);
    }
    list.add(artistId);
  }

  return {
    events: Array.isArray(source.events) ? source.events : [],
    ratings: Array.isArray(source.ratings) ? source.ratings : [],
    artistsById,
    recordingsById,
    links,
  };
}

function tagName(entry) {
  return typeof entry === 'string' ? text(entry) : text(entry?.name);
}

function artistKeysOf(artist) {
  return [
    entityKey(artist?.mbid),
    entityKey(artist?.id),
    entityKey(artist?.name),
  ].filter(Boolean);
}

function addArtistKeys(set, artist) {
  for (const key of artistKeysOf(artist)) addKey(set, key);
}

function recordingKeysOf(recording, internalId) {
  return [
    internalId,
    entityKey(recording?.id),
    entityKey(recording?.mbid),
  ].filter(Boolean);
}

function buildModel(snapshot, profileValue, nowMs) {
  const profile = normalizeProfile(profileValue);
  const index = buildSnapshotIndex(snapshot);
  const artistMeta = new Map();
  const artistScores = new Map();
  const artistPlays = new Map();

  const preferredArtistKeys = new Set();
  const negativeArtistKeys = new Set();
  const preferredGenreKeys = new Set();
  const preferredTagKeys = new Set();
  const negativeGenreKeys = new Set();
  const negativeTagKeys = new Set();
  const likedRecordingKeys = new Set();
  const dislikedRecordingKeys = new Set();
  const playedRecordingKeys = new Set();
  const frequentRecordingKeys = new Set();
  const familiarArtistKeys = new Set();

  function ensureArtist(id) {
    const key = entityKey(id);
    if (!key) return null;
    let meta = artistMeta.get(key);
    if (!meta) {
      const row = index.artistsById.get(key) || {};
      meta = {
        id: row.id ?? key,
        mbid: text(row.mbid) || null,
        name: text(row.name),
      };
      artistMeta.set(key, meta);
    }
    return meta;
  }

  function addScore(artistId, score) {
    const key = entityKey(artistId);
    if (!key) return;
    ensureArtist(key);
    artistScores.set(key, (artistScores.get(key) || 0) + score);
  }

  function addPlay(artistId) {
    const key = entityKey(artistId);
    if (!key) return;
    artistPlays.set(key, (artistPlays.get(key) || 0) + 1);
  }

  function addRecordingKeys(target, recordingId) {
    const id = entityKey(recordingId);
    if (!id) return;
    const recording = index.recordingsById.get(id);
    for (const key of recordingKeysOf(recording, id)) addKey(target, key);
  }

  for (const entry of profile.preferredArtists) {
    if (!entry || typeof entry !== 'object') continue;
    addArtistKeys(preferredArtistKeys, entry);
  }
  for (const entry of profile.negativeArtists) {
    if (!entry || typeof entry !== 'object') continue;
    addArtistKeys(negativeArtistKeys, entry);
  }
  for (const entry of profile.preferredGenres) addKey(preferredGenreKeys, tagName(entry));
  for (const entry of profile.preferredTags) addKey(preferredTagKeys, tagName(entry));
  for (const entry of profile.negativeGenres) addKey(negativeGenreKeys, tagName(entry));
  for (const entry of profile.negativeTags) addKey(negativeTagKeys, tagName(entry));
  for (const entry of profile.frequentRecordings) {
    if (!entry || typeof entry !== 'object') continue;
    for (const value of [entry.id, entry.mbid, entry.recordingId, entry.recording_id]) {
      addKey(frequentRecordingKeys, value);
    }
  }

  // Playback events are neutral observations for Taste, but the playlist
  // engine uses them for two different jobs: an artist fallback when the
  // profile has no MBID seeds, and the "already played" filter used by the
  // discovery-oriented rules.
  for (const event of index.events) {
    const type = lower(event?.type);
    const recordingId = entityKey(event?.recording_id ?? event?.recordingId);
    if (!recordingId) continue;
    const recording = index.recordingsById.get(recordingId);
    const recordingKeys = recordingKeysOf(recording, recordingId);
    const artists = index.links.get(recordingId) || new Set();

    if (PLAYBACK_EVENTS.has(type)) addKey(playedRecordingKeys, recordingId);
    if (PLAYBACK_EVENTS.has(type)) {
      for (const key of recordingKeys) addKey(playedRecordingKeys, key);
    }
    if (LIKE_EVENTS.has(type)) {
      for (const key of recordingKeys) addKey(likedRecordingKeys, key);
    }
    if (DISLIKE_EVENTS.has(type)) {
      for (const key of recordingKeys) addKey(dislikedRecordingKeys, key);
    }

    const score = Number.isFinite(EVENT_SCORE[type]) ? EVENT_SCORE[type] : 0;
    for (const artistId of artists) {
      const meta = ensureArtist(artistId);
      if (meta) addArtistKeys(familiarArtistKeys, meta);
      if (PLAYBACK_EVENTS.has(type)) addPlay(artistId);
      if (score) addScore(artistId, score);
    }
  }

  // Ratings are the canonical explicit state. A positive rating also marks the
  // recording as liked; a negative one marks it disliked and contributes to the
  // artist fallback score.
  for (const rating of index.ratings) {
    if (lower(rating?.entity_type ?? rating?.entityType) !== 'recording') continue;
    const recordingId = entityKey(rating?.entity_id ?? rating?.entityId);
    if (!recordingId) continue;
    const value = Number(rating.value);
    if (!Number.isFinite(value) || value === 0) continue;
    const recording = index.recordingsById.get(recordingId);
    const recordingKeys = recordingKeysOf(recording, recordingId);
    for (const key of recordingKeys) {
      if (value > 0) addKey(likedRecordingKeys, key);
      if (value < 0) addKey(dislikedRecordingKeys, key);
    }
    const artists = index.links.get(recordingId) || new Set();
    for (const artistId of artists) {
      const meta = ensureArtist(artistId);
      if (meta) addArtistKeys(familiarArtistKeys, meta);
      addScore(artistId, value > 0 ? 3 : -3);
    }
  }

  const preferredArtists = profile.preferredArtists
    .filter((entry) => entry && typeof entry === 'object')
    .slice()
    .sort((a, b) => (finite(b.score) || 0) - (finite(a.score) || 0));
  for (const entry of preferredArtists) addArtistKeys(preferredArtistKeys, entry);

  const positivePlayedArtists = [];
  for (const [artistId, score] of artistScores) {
    if (!(score > 0)) continue;
    const meta = ensureArtist(artistId);
    if (!meta?.mbid) continue;
    if (hasAny(negativeArtistKeys, artistKeysOf(meta))) continue;
    positivePlayedArtists.push({
      id: meta.id,
      mbid: meta.mbid,
      name: meta.name,
      score,
      plays: artistPlays.get(artistId) || 0,
    });
  }
  positivePlayedArtists.sort((a, b) =>
    b.score - a.score || b.plays - a.plays || a.name.localeCompare(b.name));

  // Negative artists come from the canonical Taste profile. Snapshot dislikes
  // still mark specific recordings as disliked, but a single disliked track
  // must not silently turn every other track by the same artist into a
  // negative preference on its own.
  const negativeNames = new Set();
  for (const entry of profile.negativeArtists) {
    const name = lower(entry?.name);
    if (name) negativeNames.add(name);
  }

  return {
    profile,
    sufficient: profile.sufficient,
    personalization: profile.sufficient ? 'sufficient' : 'insufficient-profile',
    preferredArtists,
    preferredArtistKeys,
    negativeArtistKeys,
    negativeNames,
    preferredGenreKeys,
    preferredTagKeys,
    negativeGenreKeys,
    negativeTagKeys,
    likedRecordingKeys,
    dislikedRecordingKeys,
    playedRecordingKeys,
    frequentRecordingKeys,
    familiarArtistKeys,
    positivePlayedArtists,
    artistScores,
    artistPlays,
    artistMeta,
    index,
    streaming: streamingEvidence(snapshot, nowMs),
    recordingTags: groupTags(snapshot?.recordingTags, 'recording_id'),
    releaseTags: groupTags(snapshot?.releaseTags, 'recording_id'),
    artistTags: groupTags(snapshot?.artistTags, 'artist_id'),
    nowMs,
  };
}

function artistIsNegative(model, keys) {
  return hasAny(model.negativeArtistKeys, keys);
}

// ---------------------------------------------------------------------------
// Discovery candidate views
// ---------------------------------------------------------------------------

function lookupMapping(graph, provider, providerId) {
  if (!graph || typeof graph.findProviderMapping !== 'function') return null;
  const id = entityKey(providerId);
  if (!id) return null;
  try {
    const mapping = graph.findProviderMapping(provider, id);
    return mapping && typeof mapping === 'object' ? mapping : null;
  } catch {
    return null;
  }
}

function groupTags(rows, column) {
  const grouped = new Map();
  for (const row of rows || []) {
    const key = normKey(row[column]);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  return grouped;
}

function collectTags(candidate, inherited = []) {
  const output = new Map();

  function add(value, fallbackKind) {
    if (value === null || value === undefined) return;
    let name = '';
    let kind = fallbackKind;
    if (typeof value === 'string') {
      name = text(value);
    } else if (typeof value === 'object') {
      name = text(value.name);
      const rawKind = lower(value.kind);
      if (rawKind === 'genre') kind = 'genre';
      else if (rawKind === 'tag') kind = 'tag';
    }
    if (!name) return;
    const finalKind = kind === 'genre' ? 'genre' : 'tag';
    const key = finalKind + ':' + lower(name);
    if (!output.has(key)) output.set(key, { name, kind: finalKind, key: lower(name) });
  }

  function fromObject(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.genres)) for (const entry of value.genres) add(entry, 'genre');
    if (Array.isArray(value.tags)) for (const entry of value.tags) add(entry, 'tag');
    if (Array.isArray(value.genre)) for (const entry of value.genre) add(entry, 'genre');
    if (Array.isArray(value.tag)) for (const entry of value.tag) add(entry, 'tag');
  }

  fromObject(candidate);
  fromObject(candidate?.recording);
  for (const tag of inherited) add(tag, tag.kind);
  return [...output.values()];
}

function collectArtistRefs(candidate) {
  const refs = [];
  const seen = new Set();

  function add(id, name) {
    const normalizedId = entityKey(id);
    const normalizedName = text(name);
    const key = normKey(normalizedId || normalizedName);
    if (!key || seen.has(key)) return;
    seen.add(key);
    refs.push({ id: normalizedId, name: normalizedName, keys: [normalizedId, normalizedName].filter(Boolean) });
  }

  add(candidate?.artistId ?? candidate?.artist_id ?? candidate?.artistMbid,
    candidate?.artistName ?? candidate?.artist_name ?? candidate?.artist);
  const artists = [
    ...(Array.isArray(candidate?.artists) ? candidate.artists : []),
    ...(Array.isArray(candidate?.recording?.artists) ? candidate.recording.artists : []),
  ];
  for (const entry of artists) {
    if (typeof entry === 'string') add(null, entry);
    else add(entry?.id ?? entry?.mbid, entry?.name ?? entry?.credit);
  }
  if (!refs.length && text(candidate?.recording?.artistCredit)) {
    add(null, candidate.recording.artistCredit);
  }
  return refs;
}

function createCandidateView(candidate, index, model, graph) {
  const recordingKeys = new Set();
  const addRecording = (value) => {
    const key = normKey(value);
    if (key) recordingKeys.add(key);
    return key;
  };

  addRecording(candidate?.id);
  addRecording(candidate?.recording?.id);
  addRecording(candidate?.recording?.mbid);
  addRecording(candidate?.recordingMbid);
  addRecording(candidate?.recordingId ?? candidate?.recording_id);

  let internalRecordingId = candidate?.recordingId ?? candidate?.recording_id ?? null;
  if (internalRecordingId === null) {
    for (const value of [candidate?.id, candidate?.recording?.id, candidate?.recording?.mbid,
      candidate?.recordingMbid]) {
      const mapping = lookupMapping(graph, 'musicbrainz', value);
      const entityId = mapping?.entity_id ?? mapping?.entityId ?? graph.findRecordingByMbid?.(value)?.id;
      if (entityId !== null && entityId !== undefined) {
        internalRecordingId = entityId;
        addRecording(entityId);
        break;
      }
    }
  }
  if (internalRecordingId !== null) addRecording(internalRecordingId);

  const artistRefs = collectArtistRefs(candidate);
  const artistKeys = new Set();
  for (const ref of artistRefs) for (const key of ref.keys) addKey(artistKeys, key);
  const primaryArtist = artistRefs[0] || null;
  const primaryArtistKey = primaryArtist
    ? (normKey(primaryArtist.id) || normKey(primaryArtist.name))
    : null;

  const linkedArtists = model.index.links.get(entityKey(internalRecordingId)) || [];
  const releaseTags = model.releaseTags.get(normKey(internalRecordingId)) || [];
  const tags = collectTags(candidate, [
    ...(model.recordingTags.get(normKey(internalRecordingId)) || []),
    ...[...linkedArtists].flatMap((id) => model.artistTags.get(normKey(id)) || []),
  ]);
  const genreKeys = tags.filter((tag) => tag.kind === 'genre').map((tag) => tag.key);
  const tagKeys = tags.filter((tag) => tag.kind === 'tag').map((tag) => tag.key);

  const preferredArtist = hasAny(model.preferredArtistKeys, artistKeys);
  const negativeArtist = artistIsNegative(model, artistKeys);
  const familiarArtist = hasAny(model.familiarArtistKeys, artistKeys);
  const genreAffinity = hasAny(model.preferredGenreKeys, genreKeys);
  const tagAffinity = hasAny(model.preferredTagKeys, tagKeys);
  const played = hasAny(model.playedRecordingKeys, recordingKeys);
  const liked = hasAny(model.likedRecordingKeys, recordingKeys);
  const dislikedRecording = hasAny(model.dislikedRecordingKeys, recordingKeys);
  const frequent = hasAny(model.frequentRecordingKeys, recordingKeys);
  const unknownArtist = !familiarArtist && !negativeArtist && !preferredArtist;

  let affinity = 0;
  if (preferredArtist) affinity += 3;
  affinity += model.streaming.outcomes.get('recording:' + internalRecordingId) || 0;
  if (genreAffinity) affinity += 1.5;
  if (tagAffinity) affinity += 1;
  const listenCount = finite(candidate?.listenCount ?? candidate?.listen_count);
  if (listenCount !== null && listenCount > 0) affinity += Math.min(Math.log10(listenCount + 1), 1);

  const recordingKey = [...recordingKeys][0] || `candidate:${index}`;
  const confirmedLink = Array.isArray(candidate?.seedArtistIds)
    ? candidate.seedArtistIds.length > 0
    : Boolean(candidate?.seedArtistIds);

  return {
    candidate,
    index,
    recordingKeys,
    recordingKey,
    internalRecordingId,
    artistRefs,
    artistKeys,
    primaryArtistKey,
    tags,
    releaseTags: releaseTags.map((tag) => ({ key: lower(tag.name) })),
    genreKeys,
    tagKeys,
    preferredArtist,
    negativeArtist,
    negativeRecording: dislikedRecording,
    negative: negativeArtist || dislikedRecording,
    familiarArtist,
    unknownArtist,
    genreAffinity,
    tagAffinity,
    affinity,
    played,
    liked,
    dislikedRecording,
    frequent,
    familiarRecording: liked || played || frequent,
    identitySufficient: artistRefs.length > 0 &&
      (recordingKeys.size > 0 || internalRecordingId !== null),
    confirmedLink,
    listenCount,
    source: ALLOWED_SOURCES.has(lower(candidate?.source)) ? lower(candidate.source) : SOURCE.LISTENBRAINZ,
    relaxed: false,
    crossOverlap: false,
    noveltyCode: null,
  };
}

function buildCandidateViews(candidates, model, graph) {
  const max = Math.max(
    1,
    Number(model.pool?.maxCandidates) ||
      Number(DEFAULT_CONFIG.pool?.maxCandidates) ||
      120,
  );
  return (Array.isArray(candidates) ? candidates : [])
    .slice(0, max)
    .map((candidate, index) => createCandidateView(candidate, index, model, graph));
}

// A Discovery candidate can be identified by a recording MBID, an internal
// recording id, the matched provider track id, or the provider preview. All of
// them are used so two calls cannot inflate the pool with the same recording.
function candidateIdentityKeys(candidate) {
  const keys = new Set();
  const add = (value) => {
    const key = normKey(value);
    if (key) keys.add('rec:' + key);
  };
  add(candidate?.id);
  add(candidate?.recording?.id);
  add(candidate?.recording?.mbid);
  add(candidate?.recordingMbid);
  add(candidate?.recordingId ?? candidate?.recording_id);
  const track = candidate?.match?.choice?.track;
  if (track) {
    add(track.id);
    const providerId = normKey(track.id);
    if (providerId) keys.add('prov:zvuk:' + lower(providerId));
  }
  const options = Array.isArray(candidate?.match?.options) ? candidate.match.options : [];
  for (const option of options) {
    const track = option?.track;
    if (!track) continue;
    add(track.id);
    const providerId = normKey(track.id);
    if (providerId) keys.add('prov:zvuk:' + lower(providerId));
  }
  return keys;
}

function collectNewCandidates(pool, candidates, seen, max) {
  const added = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (pool.length + added.length >= max) break;
    const keys = candidateIdentityKeys(candidate);
    let duplicate = false;
    for (const key of keys) {
      if (seen.has(key)) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    for (const key of keys) seen.add(key);
    added.push(candidate);
  }
  return added;
}

function candidateProviderKeys(candidate) {
  const keys = [];
  const track = candidate?.match?.choice?.track;
  if (track) {
    const id = normKey(track.id);
    if (id) keys.push('prov:zvuk:' + lower(id));
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Seeds and Discovery
// ---------------------------------------------------------------------------

function seedPoolOf(model) {
  const max = Math.max(1, Math.min(4, Number(model.seeds?.max) || 4));
  const pool = [];
  const seen = new Set();

  function add(mbid) {
    const key = normKey(mbid);
    if (!key || seen.has(key)) return;
    if (model.negativeArtistKeys.has(key)) return;
    seen.add(key);
    pool.push(String(mbid));
  }

  for (const artist of model.preferredArtists) {
    if (!text(artist?.mbid)) continue;
    if (artistIsNegative(model, artistKeysOf(artist))) continue;
    add(artist.mbid);
  }
  for (const artist of model.positivePlayedArtists) {
    if (!text(artist?.mbid)) continue;
    if (artistIsNegative(model, artistKeysOf(artist))) continue;
    add(artist.mbid);
  }
  return { pool, max };
}

// Several seed sets make the adaptive pool real: a second request with the same
// seeds and mode would only consume budget. The first set stays canonical; the
// later sets rotate through the same positive artists, offset by the playlist
// role so the four playlists do not all seed from the identical prefix.
function deriveSeedSets(model, ruleKey, config) {
  const { pool, max } = seedPoolOf(model);
  if (!pool.length) return [];
  const sets = [pool.slice(0, max)];
  const signatures = new Set([sets[0].join('|')]);
  const maxCalls = Math.max(1, Number(config.pool?.maxCalls) || 4);
  const ruleIndex = Math.max(0, RULE_KEYS.indexOf(ruleKey));
  let offset = ruleIndex + 1;

  for (let call = 1; call < maxCalls && pool.length > 1; call++) {
    const seeds = [];
    for (let step = 0; step < pool.length && seeds.length < max; step++) {
      const candidate = pool[(offset + step) % pool.length];
      if (!seeds.includes(candidate)) seeds.push(candidate);
    }
    offset += max;
    const signature = seeds.join('|');
    if (!seeds.length || signatures.has(signature)) continue;
    signatures.add(signature);
    sets.push(seeds);
  }
  return sets;
}

function modesForRule(rule, config) {
  const available = Array.isArray(config.pool?.modes) && config.pool.modes.length
    ? config.pool.modes
    : ['easy', 'medium', 'hard'];
  const first = text(rule.mode) || available[0];
  const ordered = [first];
  for (const mode of available) {
    if (!ordered.includes(mode)) ordered.push(mode);
  }
  return ordered;
}

function discoveryCount(config) {
  const requested = Number(config.pool?.candidateCount ?? config.candidateCount);
  if (!Number.isFinite(requested)) return 30;
  // Discovery rejects anything except 10/20/30. 30 is the only value that
  // satisfies the documented 25-30 product range.
  if (requested >= 25) return 30;
  if (requested >= 15) return 20;
  return 10;
}

async function requestDiscovery(discovery, seeds, mode, model, config, signal, cache) {
  const result = { candidates: [], errors: [], seedIds: [] };
  if (!Array.isArray(seeds) || !seeds.length) return result;
  const count = discoveryCount(config);
  const countCap = Math.max(1, Number(config.limits?.maxCandidates) || count);
  const seedSignature = seeds.join('|');

  let identified = cache?.identify.get(seedSignature);
  if (!identified) {
    try {
      identified = await discovery.identify(seeds);
      checkAbort(signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      result.errors.push('discovery-identify:' + errorCode(error));
      return result;
    }
    if (cache?.identify) cache.identify.set(seedSignature, identified);
  }

  const entries = Array.isArray(identified) ? identified : [];
  for (let index = 0; index < seeds.length; index++) {
    const seed = seeds[index];
    const entry = entries.find((item) => normKey(item?.query) === normKey(seed)) || entries[index];
    const options = Array.isArray(entry?.options) ? entry.options : [];
    const chosen = options.find((option) => normKey(option?.id) === normKey(seed)) || options[0];
    const id = text(chosen?.id);
    if (id && !result.seedIds.includes(id)) result.seedIds.push(id);
  }

  if (!result.seedIds.length) {
    result.errors.push('discovery:no-seed-match');
    return result;
  }

  checkAbort(signal);
  let report;
  try {
    report = await discovery.recommend(
      result.seedIds.slice(0, 4),
      mode,
      count,
      { taste: model.sufficient === true },
    );
    checkAbort(signal);
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    result.errors.push('discovery-recommend:' + errorCode(error));
    return result;
  }

  const candidates = Array.isArray(report?.candidates) ? report.candidates : [];
  // Discovery never returns more than `count` candidates. The cap also keeps a
  // fixture/provider from turning one request into an unbounded pool.
  result.candidates = candidates.slice(0, Math.min(count, countCap));
  return result;
}

// ---------------------------------------------------------------------------
// Selection rules
// ---------------------------------------------------------------------------

function byScore(a, b) {
  return b.affinity - a.affinity ||
    (b.listenCount || 0) - (a.listenCount || 0) ||
    a.index - b.index;
}

// Cross-playlist diversity is a preference, not a hard exclusion: a small
// overlap is acceptable when the pool is thin. Stable sort keeps the rule's own
// ordering inside both groups.
function avoidFirst(views) {
  return views
    .map((view, index) => ({ view, index }))
    .sort((a, b) =>
      (a.view.crossOverlap ? 1 : 0) - (b.view.crossOverlap ? 1 : 0) ||
      a.index - b.index)
    .map((entry) => entry.view);
}

function noveltyCodeForView(view, isLocal = false) {
  if (isLocal || view?.familiarRecording) return 'novelty-familiar';
  if (!view?.identitySufficient) return 'novelty-unknown';
  if (view?.preferredArtist || view?.familiarArtist) return 'novelty-known-artist';
  return 'novelty-new-artist';
}

function noveltyRank(view) {
  const code = view?.noveltyCode;
  if (code === 'novelty-new-artist') return 0;
  if (code === 'novelty-known-artist') return 1;
  if (code === 'novelty-unknown') return 2;
  return 3;
}

function mixUnfamiliarShare(preferences) {
  return Math.max(0, Math.min(100, Number(preferences?.mixNovelty) || 0)) / 100;
}


function interleave(first, second) {
  const output = [];
  let left = 0;
  let right = 0;
  while (left < first.length || right < second.length) {
    if (left < first.length) output.push(first[left++]);
    if (right < second.length) output.push(second[right++]);
  }
  return output;
}

function uniqueByRecording(views) {
  const seen = new Set();
  const output = [];
  for (const view of views) {
    if (seen.has(view.recordingKey)) continue;
    seen.add(view.recordingKey);
    output.push(view);
  }
  return output;
}

function pickViews(views, rule, limit, options = {}) {
  const picked = [];
  // Shortfall rounds pass the artist counts of already-playable items so the
  // per-artist cap is enforced across the whole committed version, not per
  // batch. Recordings are deduped again by the resolver.
  const artistCounts = new Map(options.artistCounts || []);
  const recordings = new Set();

  for (const view of views) {
    if (picked.length >= limit) break;
    if (view.used) continue;
    if (recordings.has(view.recordingKey)) continue;
    const artistKeys = viewArtistKeys(view);
    const artistKey = artistKeys[0] || view.recordingKey;
    const count = Math.max(...artistKeys.map((key) => artistCounts.get(key) || 0), 0);
    if (count >= (Number(rule.maxPerArtist) || 2)) continue;

    picked.push(view);
    recordings.add(view.recordingKey);
    for (const key of artistKeys) artistCounts.set(key, (artistCounts.get(key) || 0) + 1);
    if (!artistKeys.length) artistCounts.set(artistKey, count + 1);
  }
  return picked;
}

function viewArtistKeys(view) {
  const keys = [];
  const primary = normKey(view.primaryArtistKey);
  if (primary) keys.push(primary);
  for (const ref of view.artistRefs || []) {
    for (const value of ref.keys || []) {
      const key = normKey(value);
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  if (!keys.length && view.recordingKey) keys.push(view.recordingKey);
  return keys;
}

function relaxedCopy(view, textValue) {
  return { ...view, baseView: view, relaxed: true, relaxedText: textValue };
}

// Emit slots in the requested familiar/unfamiliar ratio, then append the
// remainder so pickViews can refill artist-cap holes. The resulting version is
// always built from real classifications, never from synthetic filler.
function ratioOrder(familiar, unfamiliar, unfamiliarCount, total) {
  const order = [];
  const unfamiliarSlots = Math.max(0, Math.min(unfamiliarCount, unfamiliar.length, total));
  let familiarIndex = 0;
  let unfamiliarIndex = 0;
  for (let slot = 0; slot < total; slot++) {
    const takeUnfamiliar = Math.floor(((slot + 1) * unfamiliarSlots) / total) >
      Math.floor((slot * unfamiliarSlots) / total);
    if (takeUnfamiliar && unfamiliarIndex < unfamiliar.length) {
      order.push(unfamiliar[unfamiliarIndex++]);
    } else if (!takeUnfamiliar && familiarIndex < familiar.length) {
      order.push(familiar[familiarIndex++]);
    } else if (unfamiliarIndex < unfamiliar.length) {
      order.push(unfamiliar[unfamiliarIndex++]);
    } else if (familiarIndex < familiar.length) {
      order.push(familiar[familiarIndex++]);
    } else {
      break;
    }
  }
  return order;
}

function emptyNovelty(preferences) {
  return {
    familiar: 0, knownArtist: 0, newArtist: 0, unknown: 0, total: 0,
    unfamiliar: 0, unfamiliarShare: 0, target: preferences?.mixNovelty ?? 50,
  };
}

function summarizeNovelty(views, preferences) {
  const summary = emptyNovelty(preferences);
  for (const view of views) {
    const code = view.noveltyCode || noveltyCodeForView(view, view.source === SOURCE.LOCAL);
    if (code === 'novelty-familiar') summary.familiar += 1;
    else if (code === 'novelty-known-artist') summary.knownArtist += 1;
    else if (code === 'novelty-new-artist') summary.newArtist += 1;
    else summary.unknown += 1;
    summary.total += 1;
  }
  summary.unfamiliar = summary.total - summary.familiar;
  summary.unfamiliarShare = summary.total
    ? Math.round((summary.unfamiliar / summary.total) * 100)
    : 0;
  return summary;
}

// The committed version is the source of truth for the reported ratio: pins and
// overrides can change the mix after selection, and the codes are what the UI
// actually reads.
function summarizeItemNovelty(items, preferences) {
  const summary = emptyNovelty(preferences);
  for (const item of Array.isArray(items) ? items : []) {
    const codes = Array.isArray(item?.reason?.codes) ? item.reason.codes : [];
    if (codes.includes('novelty-familiar')) summary.familiar += 1;
    else if (codes.includes('novelty-known-artist')) summary.knownArtist += 1;
    else if (codes.includes('novelty-new-artist')) summary.newArtist += 1;
    else summary.unknown += 1;
    summary.total += 1;
  }
  summary.unfamiliar = summary.total - summary.familiar;
  summary.unfamiliarShare = summary.total
    ? Math.round((summary.unfamiliar / summary.total) * 100)
    : 0;
  return summary;
}

// mix_day is the only rule with a user-visible novelty target. The local
// library is a genuine familiar source (up to novelty.mixLocalShare of the
// mix), not an emergency fallback. Selection is two-pass: first learn how many
// slots the pool can actually fill, then ask for the closest honest ratio.
function selectMixDay(discoveryViews, localViews, model, config, preferences, options = {}) {
  const rule = config.rules.mix_day || {};
  const target = targetOf('mix_day', config);
  const limit = Math.max(1, Number(options.limit) || target);
  const views = uniqueByRecording(
    (Array.isArray(discoveryViews) ? discoveryViews : [])
      .filter((view) => !view.negative && !view.used),
  );
  const localPool = uniqueByRecording(
    (Array.isArray(localViews) ? localViews : [])
      .filter((view) => !view.negative && !view.used && view.source === SOURCE.LOCAL),
  );
  for (const view of views) view.noveltyCode = noveltyCodeForView(view, false);
  for (const view of localPool) view.noveltyCode = 'novelty-familiar';

  const familiar = avoidFirst(views
    .filter((view) => view.noveltyCode === 'novelty-familiar')
    .sort(byScore));
  const unfamiliar = avoidFirst(views
    .filter((view) => view.noveltyCode !== 'novelty-familiar')
    .sort((a, b) => noveltyRank(a) - noveltyRank(b) || byScore(a, b)));
  const localChosenPool = avoidFirst(localPool.slice().sort(byScore));

  // How many real slots can each side fill under the artist cap? The target is
  // a share, not a reason to pad a 0%-novelty mix with new music (or the
  // reverse). When one side is empty the other is used honestly in full.
  const familiarCapacity = pickViews(
    avoidFirst([...localChosenPool, ...familiar]),
    rule,
    limit,
    options,
  ).length;
  const unfamiliarCapacity = unfamiliar.length
    ? pickViews(unfamiliar, rule, limit, options).length
    : 0;

  const share = mixUnfamiliarShare(preferences);
  const explicit = options.desired && typeof options.desired === 'object';
  const desiredUnfamiliar = explicit
    ? Math.max(0, Math.min(limit, Number(options.desired.unfamiliar) || 0))
    : Math.round(limit * share);
  const desiredFamiliar = explicit
    ? Math.max(0, Math.min(limit, Number(options.desired.familiar) || 0))
    : limit - desiredUnfamiliar;
  let total;
  let familiarTarget;
  let unfamiliarTarget;
  if (explicit) {
    unfamiliarTarget = Math.min(unfamiliarCapacity, desiredUnfamiliar);
    familiarTarget = Math.min(familiarCapacity, desiredFamiliar);
    total = familiarTarget + unfamiliarTarget;
    // A requested side can be empty in a streaming-only catalog. Keep the
    // refresh alive with the available side and let the UI show the real ratio.
    if (!total && options.allowEmptySideFallback && unfamiliarCapacity > 0) {
      unfamiliarTarget = Math.min(unfamiliarCapacity, limit);
      total = unfamiliarTarget;
    } else if (!total && options.allowEmptySideFallback && familiarCapacity > 0) {
      familiarTarget = Math.min(familiarCapacity, limit);
      total = familiarTarget;
    }
  } else if (unfamiliarCapacity === 0) {
    // No unfamiliar material at all: use the available familiar side and show
    // the actual ratio honestly instead of failing the refresh.
    total = familiarCapacity;
    familiarTarget = total;
    unfamiliarTarget = 0;
  } else if (familiarCapacity === 0) {
    // Streaming-only catalogs can have no familiar match yet. Returning an
    // honest all-unfamiliar mix is better than keeping an older version or
    // padding with local files.
    total = unfamiliarCapacity;
    familiarTarget = 0;
    unfamiliarTarget = total;
  } else {
    unfamiliarTarget = Math.min(unfamiliarCapacity, desiredUnfamiliar);
    familiarTarget = Math.min(familiarCapacity, desiredFamiliar);
    total = familiarTarget + unfamiliarTarget;
  }
  if (!total) {
    return { views: [], novelty: emptyNovelty(preferences), target };
  }

  const localShare = Number(config.novelty?.mixLocalShare);
  const localSoftLimit = Math.ceil(
    total * (Number.isFinite(localShare) ? localShare : DEFAULT_NOVELTY.mixLocalShare),
  );
  const localLimit = explicit
    // Shortfall rounds are correcting a familiar deficit; use available local
    // familiar material up to that deficit instead of the overall soft share.
    ? Math.min(localChosenPool.length, familiarTarget)
    : (unfamiliarCapacity === 0
      ? Math.min(localChosenPool.length, familiarTarget)
      : Math.max(0, Math.min(localChosenPool.length, localSoftLimit, familiarTarget)));
  const localChosen = localChosenPool.slice(0, localLimit);
  const order = ratioOrder(
    [...localChosen, ...familiar],
    unfamiliar,
    unfamiliarTarget,
    total,
  );
  const selected = pickViews(order, rule, limit, options);
  return {
    views: selected,
    novelty: summarizeNovelty(selected, preferences),
    target,
  };
}

function themeLevel(ruleKey, view) {
  if (themeEvidence(ruleKey, view.tags)) return 3;
  if (themeEvidence(ruleKey, view.releaseTags || [])) return 2;
  if (view.candidate?.thematicSource === 'recording') return 3;
  if (view.candidate?.thematicSource === 'release-group') return 2;
  return Number(Boolean(view.artistTheme || view.candidate?.thematicSource === 'artist'));
}

function selectForRule(ruleKey, views, model, config, target, options = {}) {
  const goal = Math.max(1, Number(target) || targetOf(ruleKey, config));
  const rule = config.rules[ruleKey] || DEFAULT_CONFIG.rules[ruleKey] || {};
  const allowed = avoidFirst(uniqueByRecording(
    views.filter((view) => !view.negative && !view.used),
  ));
  const pick = (list, limit = goal) => pickViews(list, rule, limit, options);

  if (!allowed.length) return [];
  if (themeEvidence(ruleKey, []) !== null) {
    return pick(allowed.filter((view) => themeLevel(ruleKey, view) > 0)
      .sort((a, b) => (themeLevel(ruleKey, b) - themeLevel(ruleKey, a)) * 2 +
        Number(b.liked) - Number(a.liked) || byScore(a, b)));
  }

  if (ruleKey === 'mix_day') {
    // Balanced familiar/new material. "Recent" is represented by an artist the
    // listener has already played or a recording already played; "new" by an
    // artist with no graph evidence. selectMixDay is the normal entry point;
    // this remains a safe fallback for direct callers.
    const recent = allowed
      .filter((view) => view.familiarArtist || view.played)
      .slice()
      .sort(byScore);
    const fresh = allowed
      .filter((view) => !(view.familiarArtist || view.played))
      .slice()
      .sort(byScore);
    return pick(interleave(recent, fresh));
  }

  if (ruleKey === 'around_favorite') {
    // Do not reproduce the explicit favourites or the frequent-recordings
    // report; use their artists only as recommendation seeds.
    const pool = allowed.filter((view) => !view.liked && !view.frequent);
    return pick(orderedByScore(pool, byScore));
  }

  if (ruleKey === 'new_horizons') {
    const strict = strictViewsFor(ruleKey, allowed, model);
    const relaxed = allowed.filter((view) =>
      !view.played && !strict.includes(view));
    const allowRelaxed = options.allowRelaxed !== false;

    const orderedStrict = orderedByScore(strict, byScore);
    if (orderedStrict.length >= (Number(rule.relaxBelow) || 0) || !allowRelaxed) {
      return pick(orderedStrict);
    }

    // Too few genuinely unfamiliar artists in the whole pool: keep the strict
    // prefix, then fill with the least familiar artists. The relaxed items
    // carry an explanatory text and are never allowed to reintroduce played or
    // negative material.
    relaxed.sort((a, b) => {
      const aPlays = model.artistPlays.get(artistKeyOfView(a)) || 0;
      const bPlays = model.artistPlays.get(artistKeyOfView(b)) || 0;
      return aPlays - bPlays || byScore(a, b);
    });
    const pool = orderedStrict.concat(
      avoidFirst(relaxed).map((view) => relaxedCopy(view, 'least-familiar')),
    );
    return pick(pool);
  }

  if (ruleKey === 'weekly_discoveries') {
    const strict = strictViewsFor(ruleKey, allowed, model);
    const relaxed = allowed.filter((view) =>
      !view.played && !view.historyHit && !strict.includes(view));
    const allowRelaxed = options.allowRelaxed !== false;

    const orderedStrict = orderedByScore(strict, byScore);
    const pool = orderedStrict.length < (Number(rule.relaxBelow) || 0) && allowRelaxed
      ? orderedStrict.concat(avoidFirst(relaxed)
        .slice()
        .sort((a, b) => {
          const aPlays = model.artistPlays.get(artistKeyOfView(a)) || 0;
          const bPlays = model.artistPlays.get(artistKeyOfView(b)) || 0;
          return aPlays - bPlays || byScore(a, b);
        })
        .map((view) => relaxedCopy(view, 'less-familiar')))
      : orderedStrict;

    // Prefer one track per distinctly new genre first, then fill normally.
    const firstByGenre = [];
    const rest = [];
    const seenGenres = new Set();
    for (const view of pool) {
      const novel = view.genreKeys.some((genre) => !seenGenres.has(genre));
      if (novel) {
        for (const genre of view.genreKeys) seenGenres.add(genre);
        firstByGenre.push(view);
      } else {
        rest.push(view);
      }
    }
    return pick(firstByGenre.concat(rest));
  }

  return [];
}

// Sort by the rule's own score, then prefer non-overlapping recordings.
function orderedByScore(views, comparator) {
  return avoidFirst(views.slice().sort(comparator));
}

function artistKeyOfView(view) {
  return view.primaryArtistKey || view.recordingKey;
}

// Strict candidate policy for the discovery-oriented rules. Shortfall rounds
// must not silently reintroduce familiar/played/history material merely to hit
// a count once the strict part of the pool was already sufficient.
function strictViewsFor(ruleKey, views, model) {
  if (ruleKey === 'new_horizons') {
    return views.filter((view) =>
      view.unknownArtist && !view.played &&
      (view.affinity > 0 || view.confirmedLink));
  }
  if (ruleKey === 'weekly_discoveries') {
    return views.filter((view) =>
      !view.played && !view.historyHit && view.unknownArtist);
  }
  return views;
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

function safeCover(value) {
  const cover = text(value);
  if (!cover) return '';
  if (/^[A-Za-z]:[\\/]/.test(cover)) return '';
  if (cover.startsWith('/') || cover.startsWith('\\')) return '';
  if (/^file:/i.test(cover)) return '';
  return cover;
}

function sanitizeTrack(track) {
  const source = track && typeof track === 'object' ? track : {};
  const output = {};
  for (const field of TRACK_FIELDS) {
    if (!(field in source)) continue;
    if (field === 'duration') {
      const duration = finite(source.duration);
      if (duration !== null) output.duration = duration;
    } else if (field === 'artists') {
      if (Array.isArray(source.artists)) {
        output.artists = source.artists.map((entry) => {
          if (typeof entry === 'string') return text(entry);
          if (!entry || typeof entry !== 'object') return null;
          const name = text(entry.name ?? entry.title ?? entry.credit);
          return name ? { id: text(entry.id), name, mbid: text(entry.mbid) } : null;
        }).filter(Boolean);
      }
    } else if (field === 'cover') {
      const cover = safeCover(source.cover);
      if (cover) output.cover = cover;
    } else if (field === 'id') {
      const id = entityKey(source.id);
      if (id) output.id = id;
    } else {
      const value = text(source[field]);
      if (value) output[field] = value;
    }
  }
  return output;
}

function sanitizeLocalInput(track) {
  const output = sanitizeTrack(track);
  const format = text(track?.format);
  if (format) output.format = format;
  output.source = 'local';
  return output;
}

function providerTrackIdOf(item) {
  return entityKey(item?.providerTrackId ?? item?.provider_track_id) || '';
}

function availabilityOf(item) {
  return lower(item?.availability ?? item?.status);
}

function isPlayable(item) {
  if (!item || typeof item !== 'object') return false;
  if (!providerTrackIdOf(item)) return false;
  const track = item.track;
  if (!track || typeof track !== 'object') return false;
  if (!text(track.title) && !text(track.id)) return false;
  const availability = availabilityOf(item);
  if (availability && NON_PLAYABLE.has(availability)) return false;
  return true;
}

// Automatic playlists are streaming-only. Manual playlists keep their local
// entries; this guard applies only to generated smart versions.
function isStreamingItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (lower(item.provider) !== 'zvuk') return false;
  if (lower(item.source) === SOURCE.LOCAL) return false;
  if (lower(item.track?.source) === SOURCE.LOCAL) return false;
  const providerTrackId = providerTrackIdOf(item);
  return Boolean(providerTrackId) && !/^local-/i.test(providerTrackId);
}

function providerItemKeys(item) {
  const recordingId = item.recordingId ?? item.recording_id ?? item.recordingMbid ?? item.track?.mbid;
  const providerTrackId = providerTrackIdOf(item);
  return {
    recording: normKey(recordingId),
    provider: providerTrackId ? lower(item.provider) + ':' + providerTrackId : null,
  };
}

function normalizeReason(value) {
  let raw = value;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      raw = JSON.parse(trimmed);
    } catch {
      raw = [trimmed];
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) raw = raw.codes;
  if (!Array.isArray(raw)) return [];
  return raw.filter((code) => typeof code === 'string' && ALLOWED_REASON_CODES.has(code));
}

function mergeReason(codes, textValue, previous) {
  const output = [...normalizeReason(previous), ...codes];
  const unique = [];
  for (const code of output) if (!unique.includes(code)) unique.push(code);
  const reason = { codes: unique };
  const previousText = text(previous?.text);
  if (textValue) reason.text = textValue;
  else if (previousText) reason.text = previousText.slice(0, 160);
  return reason;
}

// Exactly one novelty code per mix_day item. Any older novelty code is removed
// first so a re-classified item never carries two contradictory labels.
function applyNoveltyReason(reason, code) {
  if (!NOVELTY_CODES.has(code)) return reason;
  const cleaned = {
    codes: normalizeReason(reason).filter((entry) => !NOVELTY_CODES.has(entry)),
    text: text(reason?.text),
  };
  return mergeReason([code], cleaned.text, cleaned);
}

function buildReason(view, ruleKey, model) {
  const codes = [];
  if (view?.source === SOURCE.LOCAL) {
    codes.push('local-library');
    if (view?.preferredArtist) codes.push('taste-artist');
  } else {
    codes.push(view?.familiarItem ? 'zvuk-familiar' : 'listenbrainz');
    if (themeEvidence(ruleKey, []) !== null && themeLevel(ruleKey, view)) codes.push('theme-match');
    if (view?.preferredArtist) codes.push('taste-artist');
    if (view?.genreAffinity) codes.push('taste-genre');
    if (view?.tagAffinity) codes.push('taste-tag');
    if (ruleKey === 'new_horizons' && view?.unknownArtist) {
      codes.push('new-artist');
    }
    if (ruleKey === 'weekly_discoveries') codes.push('weekly-discovery');
  }
  return mergeReason(codes, view?.relaxed ? (view.relaxedText || 'less-familiar') : null, view?.candidate?.reason);
}

function normalizeProviderItem(item, view, ruleKey, model) {
  if (!item || typeof item !== 'object') return null;
  const availability = availabilityOf(item) || 'available';
  if (NON_PLAYABLE.has(availability)) return null;
  const track = sanitizeTrack(item.track);
  if (!track || (!track.title && !track.id)) return null;

  const provider = lower(item.provider) || (view?.source === SOURCE.LOCAL ? 'local' : 'zvuk');
  const providerTrackId = providerTrackIdOf(item);
  if (!providerTrackId) return null;

  let recordingId = item.recordingId ?? item.recording_id ?? view?.internalRecordingId ?? null;
  if (recordingId === null || recordingId === undefined) {
    for (const key of view?.recordingKeys || []) {
      if (/^-?\d+$/.test(key)) {
        recordingId = Number(key);
        break;
      }
    }
  }

  const reason = buildReason(view, ruleKey, model);

  return {
    recordingId: recordingId === null || recordingId === undefined ? null : recordingId,
    provider,
    providerTrackId,
    providerParentId: text(item.providerParentId ?? item.provider_parent_id),
    position: 0,
    source: ALLOWED_SOURCES.has(lower(item.source)) ? lower(item.source)
      : (provider === 'local' ? SOURCE.LOCAL : (view?.source || SOURCE.LISTENBRAINZ)),
    reason: mergeReason(reason.codes, reason.text, item.reason),
    confidence: text(item.confidence) || 'metadata',
    availability,
    track,
  };
}

function dedupeItems(items) {
  const recordings = new Set();
  const providers = new Set();
  const output = [];
  for (const item of items) {
    const keys = providerItemKeys(item);
    if (keys.recording && recordings.has(keys.recording)) continue;
    if (keys.provider && providers.has(keys.provider)) continue;
    if (keys.recording) recordings.add(keys.recording);
    if (keys.provider) providers.add(keys.provider);
    output.push(item);
  }
  return output;
}

async function lastRejectionFor(provider, view, signal) {
  if (!provider || typeof provider.lastRejection !== 'function') return null;
  const recordingMbid = text(view?.candidate?.id);
  if (!recordingMbid) return null;
  try {
    const value = await provider.lastRejection(recordingMbid);
    checkAbort(signal);
    const reason = lower(value);
    return REJECTION_CODES.has(reason) ? reason : null;
  } catch {
    return null;
  }
}

// One aggregate per reason, e.g. rejected:not-found:12. Never one error per
// candidate: the run row must stay compact and readable in settings.
function rejectionErrors(counts) {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([reason, count]) => `rejected:${reason}:${count}`);
}

async function resolveDiscoveryViews(views, context) {
  const { provider, model, ruleKey, playlistId, signal } = context;
  const history = context.history || new Set();
  const accumulator = context.accumulator || null;
  const items = [];
  // Shortfall rounds share these sets/maps so a recording, provider track or
  // artist cap cannot be exceeded across separately resolved batches.
  const recordings = accumulator?.recordings || new Set();
  const providers = accumulator?.providers || new Set();
  const artistCounts = accumulator?.artistCounts || new Map();
  const rejections = new Map();
  let unavailable = 0;
  const maxPerArtist = Math.max(1, Number(context.rule.maxPerArtist) || 2);
  const limit = Number.isFinite(context.limit) ? Math.max(0, context.limit) : Infinity;
  let attempted = 0;

  for (const view of views) {
    if (items.length >= limit) break;
    checkAbort(signal);
    attempted++;
    context.onAttempt?.(view);
    let item;
    try {
      item = view.source === SOURCE.LOCAL
        ? await provider.resolveLocal(view.localTrack, { signal })
        : view.familiarItem || await provider.resolveDiscovery(view.candidate, { playlistId, signal, searchMemo: context.searchMemo });
      checkAbort(signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      unavailable++;
      continue;
    }
    if (!item) {
      const reason = await lastRejectionFor(provider, view, signal);
      if (reason) rejections.set(reason, (rejections.get(reason) || 0) + 1);
      unavailable++;
      continue;
    }
    if (!isPlayable(item)) {
      unavailable++;
      continue;
    }
    const normalized = normalizeProviderItem(item, view, ruleKey, model);
    if (!normalized || !isStreamingItem(normalized)) {
      unavailable++;
      continue;
    }
    const keys = providerItemKeys(normalized);
    if ((keys.recording && recordings.has(keys.recording)) ||
        (keys.provider && providers.has(keys.provider))) {
      continue;
    }
    if (history.has('zvuk:' + normalized.providerTrackId)) continue;
    if (history.size) {
      let seen = false;
      for (const key of itemRecordingKeys(normalized)) {
        if (history.has(key)) {
          seen = true;
          break;
        }
      }
      if (seen) continue;
    }

    const artistKeys = viewArtistKeys(view);
    const count = Math.max(...artistKeys.map((key) => artistCounts.get(key) || 0), 0);
    if (count >= maxPerArtist) continue;

    if (keys.recording) recordings.add(keys.recording);
    if (keys.provider) providers.add(keys.provider);
    for (const key of artistKeys) artistCounts.set(key, (artistCounts.get(key) || 0) + 1);
    const reason = buildReason(view, ruleKey, model);
    normalized.reason = mergeReason(reason.codes, reason.text, normalized.reason);
    if (ruleKey === 'mix_day') {
      normalized.reason = applyNoveltyReason(
        normalized.reason,
        model.streaming.signals.has(normalized.providerTrackId)
          ? 'novelty-familiar' : view.noveltyCode || noveltyCodeForView(view),
      );
    }
    if (view.source === SOURCE.LOCAL) normalized.source = SOURCE.LOCAL;
    items.push(normalized);
    context.onMatch?.(normalized);
  }

  return { items, unavailable, rejections, attempted };
}

// ---------------------------------------------------------------------------
// Local fallback
// ---------------------------------------------------------------------------

function readLocalTracks(localLibrary) {
  if (!localLibrary || typeof localLibrary.list !== 'function') return [];
  try {
    const list = localLibrary.list();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function positiveArtistNames(model) {
  const names = new Set();
  for (const artist of model.preferredArtists) {
    const name = lower(artist?.name);
    if (name) names.add(name);
  }
  for (const artist of model.positivePlayedArtists) {
    const name = lower(artist?.name);
    if (name) names.add(name);
  }
  return names;
}

function nameMatches(artistName, positiveNames) {
  const name = lower(artistName);
  if (!name) return false;
  if (positiveNames.has(name)) return true;
  for (const positive of positiveNames) {
    if (positive.length < 4) continue;
    if (name.includes(positive) || positive.includes(name)) return true;
  }
  return false;
}

function selectLocalTracks(tracks, model, config, options = {}) {
  const limit = Math.max(1, Number(config.limits?.maxLocalTracks) || 30);
  const positives = positiveArtistNames(model);
  const sanitized = [];
  const seen = new Set();
  for (const track of tracks) {
    const input = sanitizeLocalInput(track);
    if (!input.id || !input.title) continue;
    if (seen.has(input.id)) continue;
    seen.add(input.id);
    const artistKey = lower(input.artist);
    if (artistKey && model.negativeNames.has(artistKey)) continue;
    sanitized.push({ input, positive: nameMatches(input.artist, positives) });
  }

  const matching = sanitized.filter((entry) => entry.positive);
  const rest = sanitized.filter((entry) => !entry.positive);
  // `broad` is used by mix_day: the whole non-negative library is a real
  // familiar source, with preferred artists ordered first. The narrow pool is
  // kept for the emergency fallback of the other rules.
  const pool = options.broad === true
    ? matching.concat(rest)
    : (matching.length ? matching : sanitized);
  // Local fallback should still look like a mix: cap each artist before filling
  // any remaining slots. Without this a library sorted by one artist could
  // produce a two-track playlist.
  const selected = [];
  const counts = new Map();
  for (const entry of pool) {
    const key = lower(entry.input.artist) || '\u0000';
    const used = counts.get(key) || 0;
    if (used >= 2) continue;
    counts.set(key, used + 1);
    selected.push(entry.input);
    if (selected.length >= limit) return selected;
  }
  return selected;
}

// Local library tracks become ordinary selectable views. That keeps one shared
// artist cap and one dedupe path for "local familiar" + Discovery, instead of
// resolving two independent lists and exceeding the cap after concatenation.
function buildLocalViews(tracks, model, config, options = {}) {
  const positives = positiveArtistNames(model);
  return selectLocalTracks(tracks, model, config, options).map((input, index) => {
    const artistKey = lower(input.artist);
    const preferred = nameMatches(input.artist, positives);
    const negative = Boolean(artistKey && model.negativeNames.has(artistKey));
    const recordingKey = 'local:' + lower(input.id);
    return {
      source: SOURCE.LOCAL,
      localTrack: input,
      index,
      recordingKeys: new Set([recordingKey]),
      recordingKey,
      internalRecordingId: null,
      artistRefs: artistKey ? [{ id: null, name: input.artist, keys: [artistKey] }] : [],
      artistKeys: new Set(artistKey ? [artistKey] : []),
      primaryArtistKey: artistKey || null,
      tags: [],
      genreKeys: [],
      tagKeys: [],
      preferredArtist: preferred,
      negativeArtist: negative,
      negativeRecording: false,
      negative,
      familiarArtist: preferred,
      unknownArtist: !preferred,
      genreAffinity: false,
      tagAffinity: false,
      affinity: preferred ? 3 : 0,
      played: false,
      liked: false,
      dislikedRecording: false,
      frequent: false,
      familiarRecording: true,
      identitySufficient: true,
      confirmedLink: false,
      listenCount: null,
      relaxed: false,
      crossOverlap: false,
      noveltyCode: 'novelty-familiar',
    };
  });
}

// ---------------------------------------------------------------------------
// Overrides
// ---------------------------------------------------------------------------

function readOverrides(store, playlistId, record) {
  if (Array.isArray(record?.overrides)) return record.overrides;
  if (typeof store.overrides === 'function') {
    try {
      return Promise.resolve(store.overrides(playlistId)).then((list) => (Array.isArray(list) ? list : []))
        .catch(() => []);
    } catch {
      return [];
    }
  }
  if (Array.isArray(store.overrides)) return store.overrides;
  if (store.overrides instanceof Map) {
    const list = store.overrides.get(playlistId);
    return Array.isArray(list) ? list : [];
  }
  return [];
}

function normalizeOverrides(list) {
  const pins = [];
  const exclusions = new Set();
  const ordered = new Map();
  let order = 0;

  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== 'object') continue;
    const recordingId = entry.recording_id ?? entry.recordingId;
    const key = normKey(recordingId);
    if (!key) continue;
    const action = lower(entry.action);
    const position = finite(entry.position);
    if (action === 'pinned') {
      pins.push({ key, position, order: order++ });
    } else if (action === 'excluded') {
      exclusions.add(key);
    } else if (action === 'ordered') {
      if (position !== null) ordered.set(key, position);
    }
  }

  pins.sort((a, b) =>
    (a.position === null ? Number.MAX_SAFE_INTEGER : a.position) -
      (b.position === null ? Number.MAX_SAFE_INTEGER : b.position) ||
    a.order - b.order);
  return { pins, exclusions, ordered };
}

function itemRecordingKeys(item) {
  const keys = new Set();
  for (const value of [item?.recordingId, item?.recording_id, item?.recordingMbid,
    item?.track?.mbid]) {
    const key = normKey(value);
    if (key) keys.add(key);
  }
  return keys;
}

function itemMatchesRecording(item, recordingKey) {
  const target = normKey(recordingKey);
  if (!target) return false;
  return itemRecordingKeys(item).has(target);
}

function markPinned(item) {
  const reason = mergeReason(['pinned'], null, item.reason);
  return {
    ...item,
    source: ALLOWED_SOURCES.has(lower(item.source)) ? lower(item.source) : SOURCE.TASTE,
    reason,
  };
}

function previousItemFor(previousItems, recordingKey) {
  for (const item of Array.isArray(previousItems) ? previousItems : []) {
    if (!itemMatchesRecording(item, recordingKey)) continue;
    if (!isPlayable(item) || !isStreamingItem(item)) continue;
    return {
      ...item,
      position: 0,
      track: sanitizeTrack(item.track),
      reason: mergeReason(normalizeReason(item.reason), text(item.reason?.text), item.reason),
    };
  }
  return null;
}

function applyOverrides(items, overrideList, previousItems) {
  const { pins, exclusions, ordered } = normalizeOverrides(overrideList);
  const base = items.filter((item) => {
    for (const key of itemRecordingKeys(item)) if (exclusions.has(key)) return false;
    return true;
  });

  let result = dedupeItems(base);

  // Ordered positions are applied to the algorithm output before pins are
  // prepended. This makes "position 0" mean the first non-pinned slot.
  for (const [key, position] of [...ordered.entries()].sort((a, b) => a[1] - b[1])) {
    const index = result.findIndex((item) => itemMatchesRecording(item, key));
    if (index === -1) continue;
    const [item] = result.splice(index, 1);
    const slot = position > 0 ? Math.round(position) - 1 : 0;
    const target = Math.max(0, Math.min(slot, result.length));
    result.splice(target, 0, item);
  }

  const pinned = [];
  for (const pin of pins) {
    if (exclusions.has(pin.key)) continue;
    let item = result.find((entry) => itemMatchesRecording(entry, pin.key));
    if (item) result = result.filter((entry) => entry !== item);
    else item = previousItemFor(previousItems, pin.key);
    if (!item) continue;
    pinned.push(markPinned({ ...item, position: 0 }));
  }

  result = dedupeItems(pinned.concat(result));
  return result.map((item, index) => ({ ...item, position: index + 1 }));
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function playlistKeyOf(playlist, fallback) {
  return text(playlist?.system_key) || text(playlist?.systemKey) ||
    text(playlist?.key) || text(fallback);
}

function safeGet(store, value) {
  try {
    return store.get(value);
  } catch {
    return null;
  }
}

async function resolvePlaylistRecord(store, idOrKey) {
  const direct = await safeGet(store, idOrKey);
  if (direct?.playlist) return direct;
  if (direct && typeof direct === 'object' && (direct.id !== undefined || direct.system_key)) {
    return { playlist: direct, version: null, items: [], overrides: [], versions: [] };
  }

  let list = [];
  try {
    const value = await store.list();
    list = Array.isArray(value) ? value : (Array.isArray(value?.playlists) ? value.playlists : []);
  } catch {
    list = [];
  }
  const key = text(idOrKey);
  const found = list.find((playlist) =>
    entityKey(playlist?.id) === key ||
    text(playlist?.system_key) === key ||
    text(playlist?.systemKey) === key ||
    text(playlist?.key) === key);
  if (!found) return null;

  const full = await safeGet(store, found.id);
  if (full?.playlist) return full;
  if (full && typeof full === 'object' && full.id !== undefined) {
    return { ...full, playlist: found, version: full.version || null,
      items: Array.isArray(full.items) ? full.items : [],
      overrides: Array.isArray(full.overrides) ? full.overrides : [],
      versions: Array.isArray(full.versions) ? full.versions : [] };
  }
  return { playlist: found, version: null, items: [], overrides: [], versions: [] };
}

function previousItemsOf(record) {
  if (Array.isArray(record?.items)) return record.items;
  if (Array.isArray(record?.version?.items)) return record.version.items;
  return [];
}

async function historyOf(store, playlistId) {
  const history = new Set();
  if (typeof store.historyRecordingIds !== 'function') return history;
  try {
    const value = await store.historyRecordingIds(playlistId);
    for (const entry of Array.isArray(value) ? value : (value instanceof Set ? value : [])) {
      addKey(history, entry);
    }
  } catch {
    return history;
  }
  return history;
}

function markHistory(views, history) {
  for (const view of views) {
    view.historyHit = false;
    if (!history.size) continue;
    for (const key of view.recordingKeys) {
      if (history.has(key)) {
        view.historyHit = true;
        break;
      }
    }
  }
  return views;
}

// ---------------------------------------------------------------------------
// Cross-playlist diversity
// ---------------------------------------------------------------------------

function storedItemIdentityKeys(item) {
  const keys = new Set();
  for (const key of itemRecordingKeys(item)) keys.add(key);
  const provider = lower(item?.provider);
  const providerId = entityKey(item?.providerTrackId ?? item?.provider_track_id);
  if (provider && providerId) keys.add('prov:' + provider + ':' + lower(providerId));
  return keys;
}

async function readOtherRecordings(store, playlistId, key) {
  const avoid = new Set();
  if (!store || typeof store.list !== 'function') return avoid;
  let list;
  try {
    list = await store.list();
  } catch {
    return avoid;
  }
  if (!Array.isArray(list)) return avoid;

  for (const summary of list) {
    if (!summary || typeof summary !== 'object') continue;
    const systemKey = text(summary.systemKey) || text(summary.system_key) || text(summary.key);
    if (!systemKey || systemKey === key || !RULE_KEYS.includes(systemKey)) continue;
    const id = summary.id;
    if (id === undefined || id === null) continue;
    if (playlistId !== null && playlistId !== undefined && String(id) === String(playlistId)) continue;
    let record;
    try {
      record = await store.get(id);
    } catch {
      continue;
    }
    const items = Array.isArray(record?.items) ? record.items : [];
    for (const item of items) {
      for (const entry of storedItemIdentityKeys(item)) avoid.add(entry);
    }
  }
  return avoid;
}

function markCrossOverlap(views, avoid) {
  for (const view of views) {
    view.crossOverlap = false;
    if (!avoid || !avoid.size) continue;
    for (const key of view.recordingKeys) {
      if (avoid.has(key)) {
        view.crossOverlap = true;
        break;
      }
    }
    if (view.crossOverlap) continue;
    for (const key of candidateProviderKeys(view.candidate)) {
      if (avoid.has(key)) {
        view.crossOverlap = true;
        break;
      }
    }
    if (view.crossOverlap) continue;
    if (view.source === SOURCE.LOCAL) {
      const id = normKey(view.localTrack?.id);
      if (id && avoid.has('prov:local:' + id)) view.crossOverlap = true;
    }
  }
  return views;
}

function createPlaylistEngine({
  store,
  taste,
  graph,
  discovery,
  provider,
  localLibrary = null,
  familiarTracks = async () => [],
  artistTags,
  now = () => Date.now(),
  config = DEFAULT_CONFIG,
} = {}) {
  if (!store || typeof store !== 'object') throw new TypeError('createPlaylistEngine requires a playlist store');
  if (!taste || typeof taste.profile !== 'function') throw new TypeError('createPlaylistEngine requires a taste engine');
  if (!graph || typeof graph.tasteData !== 'function') throw new TypeError('createPlaylistEngine requires a music graph');
  if (!discovery || typeof discovery.recommend !== 'function') throw new TypeError('createPlaylistEngine requires a Discovery service');
  if (!provider || typeof provider.resolveDiscovery !== 'function' || typeof provider.resolveLocal !== 'function') {
    throw new TypeError('createPlaylistEngine requires a provider resolver');
  }

  const settings = mergeConfig(config);
  settings.limits = { ...settings.limits, maxCandidates: Math.max(1, Number(settings.limits.maxCandidates) || 30) };

  async function ensureSystemDefinitions() {
    if (typeof store.ensureSystemPlaylists !== 'function') return;
    try {
      await store.ensureSystemPlaylists(SYSTEM_PLAYLISTS);
    } catch {
      // A missing definition is reported later as playlist-not-found. The
      // engine must not crash merely because the store is read-only.
    }
  }

  async function recordRunSafely(payload) {
    if (typeof store.recordRun !== 'function') return;
    try {
      await store.recordRun(payload);
    } catch {
      // Generation already produced a result; a failed analytics write must
      // not turn a committed version into a reported failure.
    }
  }

  async function setStatusSafely(playlistId, status, personalization, error) {
    if (typeof store.setStatus !== 'function' || playlistId === null || playlistId === undefined) return;
    try {
      await store.setStatus(playlistId, status, personalization, error);
    } catch {
      // Same boundary as recordRunSafely.
    }
  }

  async function safeProfile() {
    try {
      return normalizeProfile(await taste.profile());
    } catch {
      return normalizeProfile(null);
    }
  }

  async function safeSnapshot(state) {
    try {
      return await graph.tasteData({ streaming: true });
    } catch {
      pushError(state, 'graph-unavailable');
      return {};
    }
  }

  async function generateItems({
    key, rule, model, playlistId, signal: userSignal, state, preferences, onProgress, avoid, target,
    mixHistory, tail = [], budget,
  }) {
    const mix = key === 'mix_day';
    const tagGroups = THEME_TAGS[key];
    const deadline = AbortSignal.timeout(budget?.ms ?? settings.pool.maxMs);
    const signal = userSignal ? AbortSignal.any([userSignal, deadline]) : deadline;
    const history = mixHistory || (key === 'weekly_discoveries' ? await historyOf(store, playlistId) : new Set());
    const maxCalls = Math.min(budget?.calls ?? 10, settings.pool.maxCalls);
    const maxCandidates = Math.min(budget?.candidates ?? 300, settings.pool.maxCandidates);
    const seen = new Set(), identities = new Set(), queried = new Set(), requested = new Set();
    const searchMemo = new Map(), themeArtists = new Map();
    const views = [], items = [];
    const rejections = new Map();
    const accumulator = { recordings: new Set(), providers: new Set(), artistCounts: new Map() };
    const modes = modesForRule(rule, settings);
    const seeds = deriveSeedSets(model, key, settings);
    const desiredNew = Math.round(target * preferences.mixNovelty / 100);
    let calls = 0, selectedTotal = 0, unavailable = 0, familiarExamined = 0;
    const salt = randomInt(0x7fffffff);

    function addViews(incoming) {
      views.push(...markCrossOverlap(markHistory(incoming.filter(view => !hasAny(history, view.recordingKeys)), history), avoid));
    }

    async function fill({ relaxed = false, fallback = false, overlap = false } = {}) {
      while (items.length < target) {
        checkAbort(signal);
        const remaining = views.filter(view => !view.used && (overlap || !view.crossOverlap));
        if (!remaining.length) break;
        const slots = target - items.length;
        const pickOptions = { artistCounts: accumulator.artistCounts, allowRelaxed: relaxed };
        let selected;
        if (mix) {
          const counts = summarizeItemNovelty(items, preferences);
          const desired = {
            unfamiliar: Math.max(0, desiredNew - counts.unfamiliar),
            familiar: Math.max(0, target - desiredNew - counts.familiar),
          };
          selected = selectMixDay(remaining, [], model, settings, preferences, {
            ...pickOptions, limit: slots, desired,
          }).views;
          if (!selected.length && fallback) {
            selected = selectMixDay(remaining, [], model, settings, preferences, {
              ...pickOptions, limit: slots, desired: { familiar: slots, unfamiliar: slots },
            }).views;
          }
        } else {
          selected = selectForRule(key, remaining, model, settings, slots, pickOptions);
        }
        if (!selected.length) break;
        emitProgress(onProgress, { stage: 'select', round: calls, candidates: selected.length, target, remaining: slots });
        emitProgress(onProgress, { stage: 'resolve', round: calls, candidates: selected.length, matched: items.length, target });
        const resolved = await resolveDiscoveryViews(selected, {
          provider, model, rule, ruleKey: key, playlistId, signal, history, accumulator, searchMemo,
          limit: slots,
          onAttempt(view) { (view.baseView || view).used = true; selectedTotal++; state.candidates = selectedTotal; },
          onMatch(item) { items.push(item); },
        });
        unavailable += resolved.unavailable;
        for (const [reason, count] of resolved.rejections) rejections.set(reason, (rejections.get(reason) || 0) + count);
        emitProgress(onProgress, { stage: 'resolve', round: calls, candidates: selected.length, matched: items.length, target });
      }
    }

    async function fetchBatch(request) {
      if (calls >= maxCalls || seen.size + familiarExamined >= maxCandidates || items.length >= target) return;
      const signature = request.tags
        ? request.tags.slice().sort().join('|') + ':' + request.popularity.join('-')
        : request.seeds.slice().sort().join('|') + ':' + request.mode;
      if (requested.has(signature) || (!request.tags && request.seeds.every(seed => queried.has(seed + ':' + request.mode)))) return;
      requested.add(signature);
      calls++;
      const count = Math.min(discoveryCount(settings), maxCandidates - familiarExamined - seen.size);
      let report;
      try {
        report = discovery.playlistBatch
          ? await discovery.playlistBatch(request, { count, seen, queried, signal, tasteProfile: model.profile })
          : await requestDiscovery(discovery, request.seeds, request.mode, model, settings, signal, lookupCache);
      } catch (error) {
        checkAbort(signal);
        pushError(state, 'discovery:' + errorCode(error));
        return;
      }
      for (const error of report.errors || report.notices || []) pushError(state, error);
      if (!discovery.playlistBatch) for (const candidate of report.candidates.slice(0, count)) seen.add(normKey(candidate.id));
      const fresh = collectNewCandidates([], report.candidates.slice(0, count), identities, count);
      const batch = buildCandidateViews(fresh, model, graph);
      addViews(batch);
      await addArtistEvidence(batch);
      emitProgress(onProgress, { stage: 'pool', call: calls, candidates: seen.size, matched: items.length, target });
      await fill();
    }

    async function addArtistEvidence(batch) {
      if (!tagGroups || !artistTags) return;
      for (const view of batch.filter(view => !view.negative && !themeLevel(key, view)).sort(byScore)) {
        const artist = view.candidate?.recording?.artists?.[0]?.id || view.artistRefs[0]?.id;
        if (!/^[0-9a-f-]{36}$/i.test(artist || '')) continue;
        if (!themeArtists.has(artist)) {
          if (themeArtists.size >= 12) continue;
          try {
            const tags = await artistTags(artist, signal);
            themeArtists.set(artist, themeEvidence(key, tags.map(name => ({ key: lower(name) }))));
          } catch (error) {
            checkAbort(signal);
            themeArtists.set(artist, false);
            if (error.code === 'rate-limited') break;
          }
        }
        view.artistTheme = themeArtists.get(artist);
      }
    }
    const lookupCache = { identify: new Map() };

    try {
      if (mix || tagGroups) {
        const familiarLimit = Math.min(tagGroups ? 45 : 120, Math.floor(maxCandidates / 2));
        const collection = await familiarTracks([...model.streaming.signals.values()], { signal, history, salt, limit: familiarLimit });
        for (const id of collection.favoriteIds || []) {
          if (!model.streaming.signals.has(id)) model.streaming.signals.set(id, { weight: 3.4 });
        }
        const tracks = (Array.isArray(collection) ? collection : collection.tracks).slice(0, familiarLimit);
        familiarExamined = tracks.length;
        const familiar = [];
        for (const track of tracks) {
          const item = provider.resolveCurrentTrack?.({ ...track, source: 'zvuk' });
          if (!item || !isStreamingItem(item)) continue;
          const prior = model.streaming.signals.get(item.providerTrackId);
          const recordingId = item.recordingId ?? prior?.recordingId;
          if (history.has('zvuk:' + item.providerTrackId) || history.has(String(recordingId))) continue;
          const recording = model.index.recordingsById.get(entityKey(recordingId));
          const candidate = { id: recording?.mbid || 'zvuk:' + item.providerTrackId, recordingId,
            artist: track.artist, artists: (track.artists || []).map(a => ({ name: a.title })), source: SOURCE.TASTE };
          const view = createCandidateView(candidate, familiar.length, model, graph);
          view.familiarRecording = true;
          view.affinity += familiarWeight(prior || { weight: 3 }, model.nowMs) +
            variation(item.providerTrackId, salt) * 1.3 +
            (recordingId == null ? model.streaming.outcomes.get(item.providerTrackId) || 0 : 0);
          view.familiarItem = item;
          if (!prior) model.streaming.signals.set(item.providerTrackId, { weight: 4 });
          familiar.push(view);
        }
        addViews(familiar);
        if (mix) await fill();
      }

      if (tagGroups && discovery.playlistBatch) {
        for (const tags of tagGroups) {
          if (items.length >= target) break;
          await fetchBatch({ tags, popularity: [65, 100], mode: rule.mode });
        }
        if (items.length < target && calls < maxCalls) {
          const thematicIds = new Set();
          const addThemeArtist = artist => {
            if (artist?.mbid && !artistIsNegative(model, artistKeysOf(artist))) thematicIds.add(artist.mbid);
          };
          for (const id of [...model.preferredArtists, ...model.index.artistsById.values()]) {
            const tags = model.artistTags.get(normKey(id.id)) || [];
            if (themeEvidence(key, tags.map(tag => ({ key: lower(tag.name) })))) addThemeArtist(id);
          }
          for (const view of views.filter(view => themeLevel(key, view) > 0 && !view.negative).sort(byScore)) {
            addThemeArtist({ mbid: view.artistRefs[0]?.id, name: view.artistRefs[0]?.name });
          }
          if (thematicIds.size < 8 && discovery.themeArtists) {
            for (const tags of tagGroups.slice(0, 2)) {
              try {
                const found = await discovery.themeArtists(tags, signal);
                for (const artist of found) addThemeArtist({ mbid: artist.id, name: artist.name });
              } catch (error) {
                checkAbort(signal);
                pushError(state, 'theme-artists:' + errorCode(error));
              }
              if (thematicIds.size >= 8) break;
            }
          }
          const themed = [...thematicIds].slice(0, 24);
          for (let pos = 0; pos < themed.length && calls < maxCalls - 2 && items.length < target; pos += 4) {
            await fetchBatch({ seeds: themed.slice(pos, pos + 4), mode: modes[(pos / 4) % modes.length], thematic: true });
          }
        }
        for (const tags of tagGroups) {
          if (items.length >= target || calls >= maxCalls) break;
          await fetchBatch({ tags, popularity: [0, 65], mode: rule.mode });
        }
      }
      // Rotate seed groups and modes independently so a duplicate or empty
      // response never prevents trying an untried combination.
      for (let offset = 0; offset < modes.length && calls < maxCalls && items.length < target; offset++) {
        for (const [index, group] of seeds.entries()) {
          if (items.length >= target || calls >= maxCalls || seen.size + familiarExamined >= maxCandidates) break;
          await fetchBatch({ seeds: group, mode: modes[(index + offset) % modes.length], thematic: Boolean(tagGroups) });
        }
      }
      if (!seeds.length && !calls && !items.length) pushError(state, 'no-seeds');

      // Preserve the existing strict rules for novelty/history. Relax only
      // after looking for additional candidates, and only below the same floor.
      if (items.length < target) await fill({ overlap: true });
      const strict = ['new_horizons', 'weekly_discoveries'].includes(key);
      if (!mix && items.length < target && strict &&
          strictViewsFor(key, views.filter(view => !view.negative), model).length < rule.relaxBelow) {
        await fill({ relaxed: true, overlap: true });
      }
      if (mix && items.length < target &&
          (preferences.mixNovelty > 0 && preferences.mixNovelty < 100 || items.length === 0)) {
        await fill({ fallback: true, overlap: true });
      }
    } catch (error) {
      checkAbort(userSignal);
      if (!deadline.aborted) throw error;
      pushError(state, 'generation-budget-time');
    }

    if (unavailable) pushError(state, 'unavailable:' + unavailable);
    for (const error of rejectionErrors(rejections)) pushError(state, error);
    return {
      items: mix ? sequenceMix(items, tail) : items,
      candidates: selectedTotal,
      novelty: mix ? summarizeItemNovelty(items, preferences) : null,
      target,
      pool: { calls, candidates: seen.size },
      rejections: Object.fromEntries(rejections),
      error: items.length ? null : 'no-playable-candidates',
    };
  }

  async function generate(idOrKey, options = {}) {
    const signal = options.signal;
    const reason = text(options.reason) || 'manual';
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const preferences = normalizePreferences(options.preferences);
    const startedAt = iso(nowMsOf(now));
    const state = {
      errors: [],
      maxErrors: Math.max(1, Number(settings.limits.maxErrors) || 20),
      candidates: 0,
      matched: 0,
      onProgress,
    };

    let playlistId = null;
    let key = null;
    let personalization = 'unknown';
    let record = null;

    try {
      await ensureSystemDefinitions();
      record = await resolvePlaylistRecord(store, idOrKey);
      if (!record) {
        return {
          result: 'failed',
          version: null,
          candidates: 0,
          matched: 0,
          errors: ['playlist-not-found'],
          personalization,
        };
      }

      const playlist = record.playlist;
      playlistId = playlist.id;
      key = playlistKeyOf(playlist, idOrKey);
      const rule = settings.rules[key];
      if (!rule) throw new PlaylistEngineError('unsupported-playlist');

      if ((playlist.active === 0 || playlist.active === false) && reason !== 'manual') {
        await recordRunSafely({
          playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
          result: 'skipped', candidates: 0, matched: 0,
          errors: ['inactive'], versionId: null,
        });
        return {
          result: 'skipped', version: null, candidates: 0, matched: 0,
          errors: ['inactive'], playlistId, key, personalization,
        };
      }

      checkAbort(signal);
      const model = buildModel(await safeSnapshot(state), await safeProfile(), nowMsOf(now));
      model.limits = settings.limits;
      model.pool = settings.pool;
      model.seeds = settings.seeds;
      model.novelty = settings.novelty;
      personalization = model.personalization;
      const target = targetOf(key, settings);
      const avoid = await readOtherRecordings(store, playlistId, key);

      const generated = await generateItems({
        record, key, rule, model, playlistId, signal, state, preferences, onProgress, avoid, target,
      });
      state.candidates = generated.candidates;
      state.matched = generated.items.length;
      checkAbort(signal);

      if (!generated.items.length) {
        const error = generated.error || 'no-playable-candidates';
        pushError(state, error);
        await setStatusSafely(playlistId, 'error', personalization, error);
        await recordRunSafely({
          playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
          result: 'failed', candidates: state.candidates, matched: 0,
          errors: state.errors, versionId: null,
        });
        return {
          result: 'failed', version: null, candidates: state.candidates,
          matched: 0, errors: state.errors, playlistId, key, personalization,
        };
      }

      const previousItems = previousItemsOf(record);
      const previousHadLocal = previousItems.some((item) => !isStreamingItem(item));
      const finalItems = applyOverrides(
        generated.items,
        await readOverrides(store, playlistId, record),
        previousItems,
      ).filter(isStreamingItem);
      checkAbort(signal);

      if (!finalItems.length) {
        pushError(state, 'no-playable-items');
        await setStatusSafely(playlistId, 'error', personalization, 'no-playable-items');
        await recordRunSafely({
          playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
          result: 'failed', candidates: state.candidates, matched: 0,
          errors: state.errors, versionId: null,
        });
        return {
          result: 'failed', version: null, candidates: state.candidates,
          matched: 0, errors: state.errors, playlistId, key, personalization,
        };
      }

      const playable = finalItems.filter(isPlayable).length;
      const previousPlayable = previousItems.filter(isStreamingItem).filter(isPlayable).length;
      // A previous good version is a quality floor for automatic/scheduled
      // refreshes. An explicit manual action is allowed to produce a shorter
      // version (for example Mix novelty 0 legitimately trims the new side);
      // the old version stays in history. With no previous playable baseline
      // (first run, or a previous version that was entirely unavailable) a
      // partial version with at least one playable item is allowed.
      if (reason !== 'manual' && previousPlayable > 0 && !previousHadLocal) {
        const threshold = Math.max(preferences.minItems, Math.ceil(previousPlayable * 0.5));
        if (playable < threshold) {
          pushError(state, 'below-minimum');
          state.matched = playable;
          await setStatusSafely(playlistId, 'error', personalization, 'below-minimum');
          await recordRunSafely({
            playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
            result: 'failed', candidates: state.candidates, matched: playable,
            errors: state.errors, versionId: null,
          });
          return {
            result: 'failed', version: null, candidates: state.candidates,
            matched: playable, errors: state.errors, playlistId, key, personalization,
            target, pool: generated.pool || null,
            novelty: key === 'mix_day' ? summarizeItemNovelty(finalItems, preferences) : null,
            rejections: generated.rejections || {},
          };
        }
      }

      const novelty = key === 'mix_day' ? summarizeItemNovelty(finalItems, preferences) : null;
      emitProgress(onProgress, {
        stage: 'commit',
        items: finalItems.length,
        playable,
        target,
        novelty,
      });

      let version;
      try {
        version = await store.createVersion(playlistId, {
          items: finalItems,
          source: 'smart:' + key,
          tasteVersion: settings.tasteVersion ?? TASTE_VERSION,
          status: 'ready',
          error: null,
          personalization,
        });
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        pushError(state, 'version-write:' + errorCode(error));
        await setStatusSafely(playlistId, 'error', personalization, 'version-write');
        await recordRunSafely({
          playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
          result: 'failed', candidates: state.candidates, matched: 0,
          errors: state.errors, versionId: null,
        });
        return {
          result: 'failed', version: null, candidates: state.candidates,
          matched: 0, errors: state.errors, playlistId, key, personalization,
        };
      }

      if (typeof version === 'number') version = { id: version, versionId: version };
      if (version && version.id === undefined && version.versionId !== undefined) {
        version = { ...version, id: version.versionId };
      }
      // `matched` counts provider-resolved playable candidates. Pins carried
      // over from the previous version are committed in addition but are not
      // provider matches for this run.
      await setStatusSafely(playlistId, 'ready', personalization, null);
      await recordRunSafely({
        playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
        result: 'updated', candidates: state.candidates, matched: state.matched,
        errors: state.errors,
        versionId: version?.id ?? version?.versionId ?? null,
      });

      return {
        result: 'updated',
        version: version || null,
        candidates: state.candidates,
        matched: state.matched,
        errors: state.errors,
        playlistId,
        key,
        personalization,
        target,
        pool: generated.pool || null,
        novelty,
        rejections: generated.rejections || {},
      };
    } catch (error) {
      if (isAbort(error, signal)) {
        const errors = state.errors.includes('cancelled')
          ? state.errors.slice()
          : [...state.errors, 'cancelled'];
        if (playlistId !== null) {
          await recordRunSafely({
            playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
            result: 'cancelled', candidates: state.candidates, matched: state.matched,
            errors, versionId: null,
          });
        }
        return {
          result: 'cancelled', version: null, candidates: state.candidates,
          matched: state.matched, errors, playlistId, key, personalization,
        };
      }

      pushError(state, errorCode(error));
      if (playlistId !== null) {
        await setStatusSafely(playlistId, 'error', personalization, errorCode(error));
        await recordRunSafely({
          playlistId, startedAt, finishedAt: iso(nowMsOf(now)), reason,
          result: 'failed', candidates: state.candidates, matched: 0,
          errors: state.errors, versionId: null,
        });
      }
      return {
        result: 'failed', version: null, candidates: state.candidates,
        matched: 0, errors: state.errors, playlistId, key, personalization,
      };
    }
  }

  return {
    generate,
    async mix({ novelty, refill, excluded, signal, tail }) {
      const state = { errors: [], maxErrors: 20 };
      const model = buildModel(await safeSnapshot(state), await safeProfile(), nowMsOf(now));
      Object.assign(model, { limits: settings.limits, pool: settings.pool, seeds: settings.seeds, novelty: settings.novelty });
      const preferences = normalizePreferences({ mixNovelty: novelty });
      const mixHistory = new Set([...model.streaming.recent, ...excluded.map((id) => 'zvuk:' + id)]);
      return generateItems({ key: 'mix_day', rule: settings.rules.mix_day, model, signal, state,
        preferences, avoid: new Set(), target: refill ? 10 : 18, mixHistory, tail,
        budget: refill ? { calls: 4, candidates: 120, ms: 90_000 } : { calls: 6, candidates: 180, ms: 120_000 } });
    },
    updateNow(idOrKey, options = {}) {
      return generate(idOrKey, { ...options, reason: text(options.reason) || 'manual' });
    },
    config: settings,
    systemPlaylists: SYSTEM_PLAYLISTS,
    tasteVersion: settings.tasteVersion ?? TASTE_VERSION,
  };
}

module.exports = {
  createPlaylistEngine,
  CONFIG: DEFAULT_CONFIG,
  SYSTEM_PLAYLISTS,
  SOURCE,
  ALLOWED_REASON_CODES,
  // Exported for focused unit tests. They do not read the filesystem or open a
  // database and never expose snapshot rows by themselves.
  isPlayable,
  sanitizeTrack,
};
