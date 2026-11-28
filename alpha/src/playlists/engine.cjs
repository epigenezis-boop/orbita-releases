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
  SYSTEM_PLAYLISTS,
  TASTE_VERSION,
  mergeConfig,
} = require('./config.cjs');

const SOURCE = Object.freeze({
  LISTENBRAINZ: 'listenbrainz',
  LOCAL: 'local',
  TASTE: 'taste',
});

const ALLOWED_SOURCES = new Set(Object.values(SOURCE));

const ALLOWED_REASON_CODES = new Set([
  'taste-artist',
  'taste-genre',
  'taste-tag',
  'listenbrainz',
  'new-artist',
  'weekly-discovery',
  'local-library',
  'pinned',
]);

const NON_PLAYABLE = new Set(['unavailable', 'review', 'blocked', 'pending', 'not-found']);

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

function collectTags(candidate) {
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
      const entityId = mapping?.entity_id ?? mapping?.entityId;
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

  const tags = collectTags(candidate);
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
    confirmedLink,
    listenCount,
    source: ALLOWED_SOURCES.has(lower(candidate?.source)) ? lower(candidate.source) : SOURCE.LISTENBRAINZ,
    relaxed: false,
  };
}

function buildCandidateViews(candidates, model, graph) {
  return (Array.isArray(candidates) ? candidates : [])
    .slice(0, Math.max(1, Number(model.limits?.maxCandidates) || DEFAULT_CONFIG.limits.maxCandidates))
    .map((candidate, index) => createCandidateView(candidate, index, model, graph));
}

// ---------------------------------------------------------------------------
// Seeds and Discovery
// ---------------------------------------------------------------------------

function deriveSeeds(model, ruleKey, config) {
  const max = Math.max(1, Math.min(4, Number(config.seeds?.max) || 4));
  const seeds = [];
  const seen = new Set();

  function add(mbid) {
    const key = normKey(mbid);
    if (!key || seen.has(key)) return;
    if (model.negativeArtistKeys.has(key)) return;
    seen.add(key);
    seeds.push(String(mbid));
  }

  // Preferred artists come first for every rule.
  for (const artist of model.preferredArtists) {
    if (!text(artist?.mbid)) continue;
    if (artistIsNegative(model, artistKeysOf(artist))) continue;
    add(artist.mbid);
    if (seeds.length >= max) break;
  }

  // Around favourite explicitly says "use played artists" when the positive
  // profile is too thin. The other rules use the same fallback, which also
  // keeps a new/emerging profile usable.
  if (seeds.length < max) {
    for (const artist of model.positivePlayedArtists) {
      if (ruleKey === 'weekly_discoveries' && seeds.length >= max) break;
      add(artist.mbid);
      if (seeds.length >= max) break;
    }
  }

  return seeds.slice(0, max);
}

function discoveryCount(config) {
  const requested = Number(config.candidateCount);
  if (!Number.isFinite(requested)) return 30;
  // Discovery rejects anything except 10/20/30. 30 is the only value that
  // satisfies the documented 25-30 product range.
  if (requested >= 25) return 30;
  if (requested >= 15) return 20;
  return 10;
}

async function requestDiscovery(discovery, seeds, rule, model, config, signal) {
  const result = { candidates: [], errors: [], seedIds: [] };
  if (!Array.isArray(seeds) || !seeds.length) return result;

  let identified;
  try {
    identified = await discovery.identify(seeds);
    checkAbort(signal);
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    result.errors.push('discovery-identify:' + errorCode(error));
    return result;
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
      rule.mode,
      discoveryCount(config),
      { taste: model.sufficient === true },
    );
    checkAbort(signal);
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    result.errors.push('discovery-recommend:' + errorCode(error));
    return result;
  }

  const candidates = Array.isArray(report?.candidates) ? report.candidates : [];
  result.candidates = candidates.slice(0, Math.max(1, Number(config.limits.maxCandidates) || 30));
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
  const artistCounts = new Map();
  const recordings = new Set();

  for (const view of views) {
    if (picked.length >= limit) break;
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
  return { ...view, relaxed: true, relaxedText: textValue };
}

function selectForRule(ruleKey, views, model, config) {
  const limit = Math.max(1, Number(config.limits.maxCandidates) || 30);
  const rule = config.rules[ruleKey] || DEFAULT_CONFIG.rules[ruleKey] || {};
  const allowed = uniqueByRecording(views.filter((view) => !view.negative));

  if (!allowed.length) return [];

  if (ruleKey === 'mix_day') {
    // Balanced familiar/new material. "Recent" is represented by an artist the
    // listener has already played or a recording already played; "new" by an
    // artist with no graph evidence.
    const recent = allowed
      .filter((view) => view.familiarArtist || view.played)
      .slice()
      .sort(byScore);
    const fresh = allowed
      .filter((view) => !(view.familiarArtist || view.played))
      .slice()
      .sort(byScore);
    return pickViews(interleave(recent, fresh), rule, limit);
  }

  if (ruleKey === 'around_favorite') {
    // Do not reproduce the explicit favourites or the frequent-recordings
    // report; use their artists only as recommendation seeds.
    const pool = allowed.filter((view) => !view.liked && !view.frequent);
    return pickViews(pool.slice().sort(byScore), rule, limit);
  }

  if (ruleKey === 'new_horizons') {
    const strict = allowed.filter((view) =>
      view.unknownArtist && !view.played &&
      (view.affinity > 0 || view.confirmedLink));
    const relaxed = allowed.filter((view) =>
      !view.played && !strict.includes(view));

    const orderedStrict = strict.slice().sort(byScore);
    if (orderedStrict.length >= (Number(rule.relaxBelow) || 0)) {
      return pickViews(orderedStrict, rule, limit);
    }

    // Too few genuinely unfamiliar artists: keep the strict prefix, then fill
    // with the least familiar artists. The relaxed items carry an explanatory
    // text and are never allowed to reintroduce played or negative material.
    relaxed.sort((a, b) => {
      const aPlays = model.artistPlays.get(artistKeyOfView(a)) || 0;
      const bPlays = model.artistPlays.get(artistKeyOfView(b)) || 0;
      return aPlays - bPlays || byScore(a, b);
    });
    const pool = orderedStrict.concat(relaxed.map((view) => relaxedCopy(view, 'least-familiar')));
    return pickViews(pool, rule, limit);
  }

  if (ruleKey === 'weekly_discoveries') {
    const strict = allowed.filter((view) =>
      !view.played && !view.historyHit && view.unknownArtist);
    const relaxed = allowed.filter((view) =>
      !view.played && !view.historyHit && !strict.includes(view));

    const orderedStrict = strict.slice().sort(byScore);
    const pool = orderedStrict.length >= (Number(rule.relaxBelow) || 0)
      ? orderedStrict
      : orderedStrict.concat(relaxed
        .slice()
        .sort((a, b) => {
          const aPlays = model.artistPlays.get(artistKeyOfView(a)) || 0;
          const bPlays = model.artistPlays.get(artistKeyOfView(b)) || 0;
          return aPlays - bPlays || byScore(a, b);
        })
        .map((view) => relaxedCopy(view, 'less-familiar')));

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
    return pickViews(firstByGenre.concat(rest), rule, limit);
  }

  return [];
}

function artistKeyOfView(view) {
  return view.primaryArtistKey || view.recordingKey;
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

function buildReason(view, ruleKey, model) {
  const codes = [];
  if (view?.source === SOURCE.LOCAL) {
    codes.push('local-library');
    if (view?.preferredArtist) codes.push('taste-artist');
  } else {
    codes.push('listenbrainz');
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

async function resolveDiscoveryViews(views, context) {
  const { provider, model, ruleKey, playlistId, signal } = context;
  const history = context.history || new Set();
  const items = [];
  const recordings = new Set();
  const providers = new Set();
  const artistCounts = new Map();
  let unavailable = 0;
  const maxPerArtist = Math.max(1, Number(context.rule.maxPerArtist) || 2);

  for (const view of views) {
    checkAbort(signal);
    let item;
    try {
      item = await provider.resolveDiscovery(view.candidate, { playlistId, signal });
      checkAbort(signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      unavailable++;
      continue;
    }
    if (!isPlayable(item)) {
      unavailable++;
      continue;
    }
    const normalized = normalizeProviderItem(item, view, ruleKey, model);
    if (!normalized) {
      unavailable++;
      continue;
    }
    const keys = providerItemKeys(normalized);
    if ((keys.recording && recordings.has(keys.recording)) ||
        (keys.provider && providers.has(keys.provider))) {
      continue;
    }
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
    items.push(normalized);
  }

  return { items, unavailable };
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

function selectLocalTracks(tracks, model, config) {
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
  const pool = matching.length ? matching : sanitized;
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

async function resolveLocalTracks(tracks, context) {
  const { provider, model, ruleKey, signal } = context;
  const positives = positiveArtistNames(model);
  const items = [];
  const recordings = new Set();
  const providers = new Set();
  const artistCounts = new Map();
  let unavailable = 0;
  const maxPerArtist = Math.max(1, Number(context.rule.maxPerArtist) || 2);

  for (const track of tracks) {
    checkAbort(signal);
    let item;
    try {
      item = await provider.resolveLocal(track, { signal });
      checkAbort(signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      unavailable++;
      continue;
    }
    if (!isPlayable(item)) {
      unavailable++;
      continue;
    }
    const view = {
      source: SOURCE.LOCAL,
      preferredArtist: nameMatches(track.artist, positives),
      relaxed: false,
    };
    const normalized = normalizeProviderItem(item, view, ruleKey, model);
    if (!normalized) {
      unavailable++;
      continue;
    }
    normalized.source = SOURCE.LOCAL;
    const reason = buildReason(view, ruleKey, model);
    normalized.reason = mergeReason(reason.codes, reason.text, normalized.reason);
    const keys = providerItemKeys(normalized);
    if ((keys.recording && recordings.has(keys.recording)) ||
        (keys.provider && providers.has(keys.provider))) {
      continue;
    }
    const artistKey = lower(normalized.track.artist) || 'local';
    const count = artistCounts.get(artistKey) || 0;
    if (count >= maxPerArtist) continue;

    if (keys.recording) recordings.add(keys.recording);
    if (keys.provider) providers.add(keys.provider);
    artistCounts.set(artistKey, count + 1);
    items.push(normalized);
  }

  return { items, unavailable };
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
    if (!isPlayable(item)) continue;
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

function createPlaylistEngine({
  store,
  taste,
  graph,
  discovery,
  provider,
  localLibrary = null,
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
      return await graph.tasteData();
    } catch {
      pushError(state, 'graph-unavailable');
      return {};
    }
  }

  async function generateItems({ record, key, rule, model, playlistId, signal, state }) {
    const seeds = deriveSeeds(model, key, settings);
    const history = key === 'weekly_discoveries' ? await historyOf(store, playlistId) : new Set();

    let discoveryData = { candidates: [], errors: [], seedIds: [] };
    if (seeds.length) {
      discoveryData = await requestDiscovery(discovery, seeds, rule, model, settings, signal);
      for (const error of discoveryData.errors) pushError(state, error);
    } else {
      pushError(state, 'no-seeds');
    }

    const views = markHistory(
      buildCandidateViews(discoveryData.candidates, model, graph),
      history,
    );
    const selected = selectForRule(key, views, model, settings);

    if (selected.length) {
      state.candidates = selected.length;
      const resolved = await resolveDiscoveryViews(selected, {
        provider, model, rule, ruleKey: key, playlistId, signal, history,
      });
      if (resolved.unavailable) pushError(state, 'unavailable:' + resolved.unavailable);
      if (resolved.items.length) {
        return { items: resolved.items, candidates: selected.length, error: null };
      }
      pushError(state, 'no-playable-candidates');
    }

    // Local fallback. It covers missing seeds, an empty provider catalog and an
    // offline Zvuk while still producing a locally playable version.
    const localTracks = selectLocalTracks(readLocalTracks(localLibrary), model, settings);
    if (localTracks.length) {
      state.candidates = localTracks.length;
      const resolved = await resolveLocalTracks(localTracks, {
        provider, model, rule, ruleKey: key, signal,
      });
      if (resolved.unavailable) pushError(state, 'unavailable:' + resolved.unavailable);
      return {
        items: resolved.items,
        candidates: localTracks.length,
        error: resolved.items.length ? null : 'local-unavailable',
      };
    }

    if (!seeds.length) pushError(state, 'local-library-empty');
    return {
      items: [],
      candidates: state.candidates,
      error: seeds.length ? 'no-candidates' : 'no-seeds',
    };
  }

  async function generate(idOrKey, options = {}) {
    const signal = options.signal;
    const reason = text(options.reason) || 'manual';
    const startedAt = iso(nowMsOf(now));
    const state = {
      errors: [],
      maxErrors: Math.max(1, Number(settings.limits.maxErrors) || 20),
      candidates: 0,
      matched: 0,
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
      personalization = model.personalization;

      const generated = await generateItems({
        record, key, rule, model, playlistId, signal, state,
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

      const finalItems = applyOverrides(
        generated.items,
        await readOverrides(store, playlistId, record),
        previousItemsOf(record),
      );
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
