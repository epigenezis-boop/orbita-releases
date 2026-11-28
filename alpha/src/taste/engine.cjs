'use strict';

// Taste Engine 0.1.
//
// A pure, local aggregation of a Music Graph snapshot into an explainable
// listener profile, plus the optional Discovery re-ranking described in
// ./README.md. This module deliberately has no Electron, SQLite, filesystem,
// network, LLM or paid-API dependency.

const { PROFILE_VERSION, CONFIG } = require('./config.cjs');

const DAY_MS = CONFIG.dayMs;

const RATING_PRIORITY = new Map([
  ['discovery', 3],
  ['player', 2],
  ['discovery-legacy', 1],
]);

const EXPLICIT_EVENT_TYPES = new Set([
  'like', 'favorite_add', 'dislike', 'unlike', 'favorite_remove',
]);

const BEHAVIORAL_EVENT_TYPES = new Set(['complete', 'replay', 'skip']);

const PLAYBACK_EVENT_TYPES = new Set(['play', 'complete', 'replay', 'skip']);

// Reason codes allowed by the README. The engine never emits an invented code
// and never puts an internal id or MBID into an explanation.
const ALLOWED_REASON_CODES = new Set([
  'artist_positive',
  'artist_negative',
  'genre_affinity',
  'tag_affinity',
  'new_artist',
  'known_artist',
  'repeat_artist',
  'recording_disliked',
  'profile_insufficient',
]);

const EPSILON = 1e-12;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function lowerText(value) {
  return text(value).toLowerCase();
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function entityKey(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  const output = String(value).trim();
  return output || null;
}

function publicId(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (/^-?\d+$/.test(normalized)) {
      const numeric = Number(normalized);
      if (Number.isSafeInteger(numeric)) return numeric;
    }
    if (normalized) return normalized;
  }
  return fallback;
}

function timeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const numeric = value.getTime();
    return Number.isFinite(numeric) ? numeric : null;
  }
  if (typeof value === 'string') {
    const numeric = Date.parse(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

function nowMsOf(now) {
  const numeric = timeMs(typeof now === 'function' ? now() : now);
  return numeric === null ? Date.now() : numeric;
}

function isoOrNull(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function roundValue(value, digits = 6) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(digits));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function confidenceOf(evidence) {
  if (!Number.isFinite(evidence) || evidence <= 0) return 0;
  return roundValue(evidence / (evidence + CONFIG.confidenceSaturation));
}

function normalizeRatingValue(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  if (numeric > 0) return 1;
  if (numeric < 0) return -1;
  return 0;
}

function normalizeSnapshot(value) {
  const snapshot = value && typeof value === 'object' ? value : {};
  return {
    events: Array.isArray(snapshot.events) ? snapshot.events : [],
    ratings: Array.isArray(snapshot.ratings) ? snapshot.ratings : [],
    recordings: Array.isArray(snapshot.recordings) ? snapshot.recordings : [],
    artists: Array.isArray(snapshot.artists) ? snapshot.artists : [],
    recordingArtists: Array.isArray(snapshot.recordingArtists) ? snapshot.recordingArtists : [],
    recordingTags: Array.isArray(snapshot.recordingTags) ? snapshot.recordingTags : [],
    artistTags: Array.isArray(snapshot.artistTags) ? snapshot.artistTags : [],
    albumSignals: Array.isArray(snapshot.albumSignals) ? snapshot.albumSignals : [],
  };
}

// Builds the small in-memory graph used by aggregation. Only referenced rows are
// read; recommendation relations are intentionally absent because the README
// forbids using them as preference evidence.
function buildGraphIndex(snapshot) {
  const recordings = new Map();
  const artists = new Map();
  const tagNames = new Set();

  function ensureRecording(key, seed = null) {
    let entry = recordings.get(key);
    if (!entry) {
      entry = {
        key,
        id: publicId(seed?.id, key),
        mbid: text(seed?.mbid) || null,
        title: text(seed?.title),
        durationMs: finite(seed?.duration_ms ?? seed?.durationMs),
        artistKeys: [],
        artistSet: new Set(),
        tags: [],
        tagSet: new Set(),
      };
      recordings.set(key, entry);
    } else if (seed) {
      if (!entry.mbid && text(seed.mbid)) entry.mbid = text(seed.mbid);
      if (!entry.title && text(seed.title)) entry.title = text(seed.title);
      if (entry.durationMs === null) entry.durationMs = finite(seed.duration_ms ?? seed.durationMs);
    }
    return entry;
  }

  function ensureArtist(key, seed = null) {
    let entry = artists.get(key);
    if (!entry) {
      entry = {
        key,
        id: publicId(seed?.id, key),
        mbid: text(seed?.mbid) || null,
        name: text(seed?.name),
        tags: [],
        tagSet: new Set(),
      };
      artists.set(key, entry);
    } else if (seed) {
      if (!entry.mbid && text(seed.mbid)) entry.mbid = text(seed.mbid);
      if (!entry.name && text(seed.name)) entry.name = text(seed.name);
    }
    return entry;
  }

  function addTag(target, name, kind) {
    const display = text(name);
    if (!display) return;
    const normalizedKind = lowerText(kind) === 'genre' ? 'genre' : 'tag';
    const key = normalizedKind + '\u0000' + lowerText(display);
    if (target.tagSet.has(key)) return;
    target.tagSet.add(key);
    target.tags.push({ key, name: display, kind: normalizedKind });
    tagNames.add(key);
  }

  for (const row of snapshot.recordings) {
    const key = entityKey(row?.id);
    if (key) ensureRecording(key, row);
  }
  for (const row of snapshot.artists) {
    const key = entityKey(row?.id);
    if (key) ensureArtist(key, row);
  }
  for (const row of snapshot.recordingArtists) {
    const recordingKey = entityKey(row?.recording_id);
    const artistKey = entityKey(row?.artist_id);
    if (!recordingKey || !artistKey) continue;
    const recording = ensureRecording(recordingKey);
    ensureArtist(artistKey);
    if (recording.artistSet.has(artistKey)) continue;
    recording.artistSet.add(artistKey);
    recording.artistKeys.push(artistKey);
  }
  for (const row of snapshot.recordingTags) {
    const recordingKey = entityKey(row?.recording_id);
    if (!recordingKey) continue;
    addTag(ensureRecording(recordingKey), row?.name, row?.kind);
  }
  for (const row of snapshot.artistTags) {
    const artistKey = entityKey(row?.artist_id);
    if (!artistKey) continue;
    addTag(ensureArtist(artistKey), row?.name, row?.kind);
  }

  return { recordings, artists, tagNames, ensureRecording, ensureArtist };
}

// Ratings are canonical explicit state. Only one rating per recording survives:
// the highest source priority (discovery > player > discovery-legacy), and
// within that source the latest updated_at. A rating row with value 0 is a
// neutral canonical state and suppresses lower-priority rows.
function canonicalRatings(rows) {
  const selected = new Map();
  let order = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const entityType = lowerText(row.entity_type) || 'recording';
    if (entityType !== 'recording') continue;
    const key = entityKey(row.entity_id);
    if (!key) continue;
    const value = normalizeRatingValue(row.value);
    if (value === null) continue;
    const source = lowerText(row.source);
    const priority = RATING_PRIORITY.get(source) || 0;
    const at = timeMs(row.updated_at ?? row.created_at);
    const candidate = { key, value, source, priority, at, order: order++ };
    const current = selected.get(key);
    if (!current ||
        candidate.priority > current.priority ||
        (candidate.priority === current.priority &&
          ((candidate.at ?? -Infinity) > (current.at ?? -Infinity) ||
            ((candidate.at ?? -Infinity) === (current.at ?? -Infinity) && candidate.order > current.order)))) {
      selected.set(key, candidate);
    }
  }
  return selected;
}

// Deduplicates events by id and records neutral observations. Explicit events
// are collapsed to the latest one per recording only when no canonical rating
// exists; this keeps a rating and its like event from both counting and makes
// unlike/favorite_remove neutral.
function collectEvents(rows, index) {
  const seen = new Set();
  const unique = [];
  const byType = new Map();
  const latestExplicit = new Map();
  const playback = new Map();
  let linked = 0;
  let unlinked = 0;
  let local = 0;
  let zvuk = 0;
  let firstEventAt = null;
  let lastEventAt = null;
  let plays = 0;

  for (let order = 0; order < rows.length; order++) {
    const row = rows[order];
    if (!row || typeof row !== 'object') continue;
    const id = row.id === null || row.id === undefined || row.id === ''
      ? `\u0000index:${order}`
      : String(row.id);
    if (seen.has(id)) continue;
    seen.add(id);

    const type = lowerText(row.type) || 'unknown';
    byType.set(type, (byType.get(type) || 0) + 1);

    const recordingKey = entityKey(row.recording_id ?? row.recordingId);
    if (recordingKey) {
      linked++;
      index.ensureRecording(recordingKey);
    } else {
      unlinked++;
    }

    const provider = lowerText(row.provider);
    if (provider === 'local') local++;
    else if (provider === 'zvuk') zvuk++;

    const at = timeMs(row.created_at ?? row.createdAt);
    if (at !== null) {
      firstEventAt = firstEventAt === null ? at : Math.min(firstEventAt, at);
      lastEventAt = lastEventAt === null ? at : Math.max(lastEventAt, at);
    }

    const event = {
      type,
      recordingKey,
      at,
      order,
      playedMs: finite(row.played_ms ?? row.playedMs),
    };
    unique.push(event);

    if (type === 'play') plays++;

    if (EXPLICIT_EVENT_TYPES.has(type) && recordingKey) {
      const current = latestExplicit.get(recordingKey);
      const candidateAt = at ?? -Infinity;
      const currentAt = current ? (current.at ?? -Infinity) : -Infinity;
      if (!current || candidateAt > currentAt ||
          (candidateAt === currentAt && order > current.order)) {
        latestExplicit.set(recordingKey, event);
      }
    }

    if (PLAYBACK_EVENT_TYPES.has(type) && recordingKey) {
      let stat = playback.get(recordingKey);
      if (!stat) {
        stat = { plays: 0, completions: 0, skips: 0, lastPlayedAt: null };
        playback.set(recordingKey, stat);
      }
      if (type === 'play') stat.plays++;
      else if (type === 'complete') stat.completions++;
      else if (type === 'skip') stat.skips++;
      if (at !== null && (stat.lastPlayedAt === null || at > stat.lastPlayedAt)) {
        stat.lastPlayedAt = at;
      }
    }
  }

  return {
    unique,
    byType,
    latestExplicit,
    playback,
    linked,
    unlinked,
    local,
    zvuk,
    firstEventAt,
    lastEventAt,
    plays,
  };
}

function addEntity(map, key, meta, score, evidence, observedAt, signalKind) {
  let entry = map.get(key);
  if (!entry) {
    entry = {
      key,
      id: publicId(meta?.id, key),
      mbid: text(meta?.mbid) || null,
      name: text(meta?.name),
      score: 0,
      evidence: 0,
      explicit: 0,
      behavioral: 0,
      firstPositiveAt: null,
      lastSeenAt: null,
    };
    map.set(key, entry);
  }
  entry.score += score;
  entry.evidence += evidence;
  if (signalKind === 'explicit') entry.explicit++;
  else if (signalKind === 'behavioral') entry.behavioral++;
  if (observedAt !== null && observedAt !== undefined) {
    if (entry.lastSeenAt === null || observedAt > entry.lastSeenAt) entry.lastSeenAt = observedAt;
    if (score > 0 && (entry.firstPositiveAt === null || observedAt < entry.firstPositiveAt)) {
      entry.firstPositiveAt = observedAt;
    }
  }
  return entry;
}

function addTagEntity(genres, tags, tag, score, evidence, observedAt) {
  const map = tag.kind === 'genre' ? genres : tags;
  addEntity(map, tag.key, { name: tag.name }, score, evidence, observedAt, null);
}

function createAggregator(index, nowMs) {
  const artists = new Map();
  const genres = new Map();
  const tags = new Map();
  const dislikedRecordings = new Map();
  const explicit = { positives: 0, negatives: 0, evidence: 0 };
  const behavioral = { positives: 0, negatives: 0, evidence: 0 };

  function applySignal(recordingKey, score, at, kind, halfLifeDays) {
    if (!recordingKey || !Number.isFinite(score) || score === 0) return;
    const observedAt = at === null || at === undefined ? nowMs : Math.min(at, nowMs);
    const ageDays = Math.max(0, (nowMs - observedAt) / DAY_MS);
    const decay = 0.5 ** (ageDays / halfLifeDays);
    const weightedScore = score * decay;
    const evidence = Math.abs(weightedScore);

    if (kind === 'explicit') {
      explicit.evidence += evidence;
      if (weightedScore > 0) explicit.positives++;
      else explicit.negatives++;
    } else if (kind === 'behavioral') {
      behavioral.evidence += evidence;
      if (weightedScore > 0) behavioral.positives++;
      else behavioral.negatives++;
    }

    const recording = index.ensureRecording(recordingKey);

    if (recording.artistKeys.length) {
      const perArtist = weightedScore / recording.artistKeys.length;
      const perArtistEvidence = evidence / recording.artistKeys.length;
      for (const artistKey of recording.artistKeys) {
        const artist = index.artists.get(artistKey) || index.ensureArtist(artistKey);
        addEntity(artists, artistKey, artist, perArtist, perArtistEvidence, observedAt, kind);
        // Artist tags are a secondary signal, so they carry half of the
        // artist's split recording score. A tag shared by both artists of a
        // collaboration therefore accumulates both halves.
        if (artist.tags.length) {
          const perTag = (perArtist * 0.5) / artist.tags.length;
          const perTagEvidence = (perArtistEvidence * 0.5) / artist.tags.length;
          for (const tag of artist.tags) {
            addTagEntity(genres, tags, tag, perTag, perTagEvidence, observedAt);
          }
        }
      }
    }

    if (recording.tags.length) {
      const perTag = weightedScore / recording.tags.length;
      const perTagEvidence = evidence / recording.tags.length;
      for (const tag of recording.tags) {
        addTagEntity(genres, tags, tag, perTag, perTagEvidence, observedAt);
      }
    }
  }

  // Album-level evidence raises artist/genre affinity once per album signal.
  // It is deliberately separate from recording events, so a completed album
  // does not re-count every contained track completion.
  function applyAlbumSignal(artistIds, albumTagList, score, at, kind, halfLifeDays) {
    if (!Number.isFinite(score) || score === 0) return;
    const observedAt = at === null || at === undefined ? nowMs : Math.min(at, nowMs);
    const ageDays = Math.max(0, (nowMs - observedAt) / DAY_MS);
    const decay = 0.5 ** (ageDays / halfLifeDays);
    const weightedScore = score * decay;
    const evidence = Math.abs(weightedScore);
    if (kind === 'explicit') {
      explicit.evidence += evidence;
      if (weightedScore > 0) explicit.positives++;
      else explicit.negatives++;
    } else if (kind === 'behavioral') {
      behavioral.evidence += evidence;
      if (weightedScore > 0) behavioral.positives++;
      else behavioral.negatives++;
    }
    const artistKeys = [...new Set((Array.isArray(artistIds) ? artistIds : [])
      .map(entityKey).filter(Boolean))];
    if (artistKeys.length) {
      const perArtist = weightedScore / artistKeys.length;
      const perArtistEvidence = evidence / artistKeys.length;
      for (const artistKey of artistKeys) {
        const artist = index.artists.get(artistKey) || index.ensureArtist(artistKey);
        addEntity(artists, artistKey, artist, perArtist, perArtistEvidence, observedAt, kind);
        if (artist.tags.length) {
          const perTag = (perArtist * 0.5) / artist.tags.length;
          const perTagEvidence = (perArtistEvidence * 0.5) / artist.tags.length;
          for (const tag of artist.tags) {
            addTagEntity(genres, tags, tag, perTag, perTagEvidence, observedAt);
          }
        }
      }
    }
    const albumTags = Array.isArray(albumTagList) ? albumTagList : [];
    if (albumTags.length) {
      const perTag = weightedScore / albumTags.length;
      const perTagEvidence = evidence / albumTags.length;
      for (const tag of albumTags) {
        const name = text(tag?.name);
        if (!name) continue;
        const normalizedKind = lowerText(tag?.kind) === 'genre' ? 'genre' : 'tag';
        addTagEntity(genres, tags, {
          key: normalizedKind + '\u0000' + lowerText(name), name, kind: normalizedKind,
        }, perTag, perTagEvidence, observedAt);
      }
    }
  }

  function markDisliked(recordingKey) {
    if (!recordingKey || dislikedRecordings.has(recordingKey)) return;
    const recording = index.ensureRecording(recordingKey);
    dislikedRecordings.set(recordingKey, {
      key: recordingKey,
      id: recording.id,
      mbid: recording.mbid,
    });
  }

  return {
    artists,
    genres,
    tags,
    dislikedRecordings,
    explicit,
    behavioral,
    applySignal,
    applyAlbumSignal,
    markDisliked,
  };
}

function sufficiencyOf(totalEvents, signals) {
  const tiers = CONFIG.sufficiency;
  if (totalEvents >= tiers.strong.minEvents && signals >= tiers.strong.minSignals) return 'strong';
  if (totalEvents >= tiers.usable.minEvents && signals >= tiers.usable.minSignals) return 'usable';
  if (totalEvents >= tiers.emerging.minEvents && signals >= tiers.emerging.minSignals) return 'emerging';
  return 'insufficient';
}

function isSufficientLevel(level) {
  return level === 'emerging' || level === 'usable' || level === 'strong';
}

function isProfileSufficient(profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (typeof profile.sufficient === 'boolean') return profile.sufficient;
  return isSufficientLevel(profile.sufficiency);
}

function computeProfile(snapshot, nowMs) {
  const index = buildGraphIndex(snapshot);
  const events = collectEvents(snapshot.events, index);
  const ratings = canonicalRatings(snapshot.ratings);
  const aggregate = createAggregator(index, nowMs);

  // Canonical ratings are the explicit state. They are applied first and
  // suppress any like/dislike/unlike event for the same recording.
  let ratingLikes = 0;
  let ratingDislikes = 0;
  for (const rating of ratings.values()) {
    if (rating.value === 1) {
      ratingLikes++;
      aggregate.applySignal(rating.key, CONFIG.weights.like, rating.at, 'explicit',
        CONFIG.halfLives.explicitDays);
    } else if (rating.value === -1) {
      ratingDislikes++;
      aggregate.applySignal(rating.key, CONFIG.weights.dislike, rating.at, 'explicit',
        CONFIG.halfLives.explicitDays);
      aggregate.markDisliked(rating.key);
    }
    // value 0 is a removed rating: neutral, and it still blocks fallback events.
  }

  // Explicit events are a fallback for recordings without a canonical rating.
  // Only the latest state counts: like/favorite_add positive, dislike negative,
  // unlike/favorite_remove neutral.
  for (const [recordingKey, event] of events.latestExplicit) {
    if (ratings.has(recordingKey)) continue;
    let score = 0;
    if (event.type === 'like' || event.type === 'favorite_add') score = CONFIG.weights[event.type];
    else if (event.type === 'dislike') score = CONFIG.weights.dislike;
    if (!score) continue;
    aggregate.applySignal(recordingKey, score, event.at, 'explicit',
      CONFIG.halfLives.explicitDays);
    if (event.type === 'dislike') aggregate.markDisliked(recordingKey);
  }

  // Album evidence. A canonical album rating suppresses the matching event;
  // album completion and replay are separate album-level signals, not a second
  // count of each contained track.
  const seenAlbumExplicit = new Set();
  for (const signal of Array.isArray(snapshot.albumSignals) ? snapshot.albumSignals : []) {
    const type = lowerText(signal?.type);
    const key = entityKey(signal?.release_group_id);
    if (!key) continue;
    const at = timeMs(signal.at ?? signal.updated_at);
    const artistIds = Array.isArray(signal.artist_ids) ? signal.artist_ids : [];
    const tags = Array.isArray(signal.tags) ? signal.tags : [];
    if (type === 'album_like' || type === 'album_dislike' || type === 'album_unlike') {
      if (seenAlbumExplicit.has(key)) continue;
      seenAlbumExplicit.add(key);
      if (type === 'album_unlike') continue;
      const score = (type === 'album_like' ? CONFIG.weights.like : CONFIG.weights.dislike) * 0.6;
      aggregate.applyAlbumSignal(artistIds, tags, score, at, 'explicit',
        CONFIG.halfLives.explicitDays);
    } else if (type === 'album_complete') {
      aggregate.applyAlbumSignal(artistIds, tags, CONFIG.weights.complete * 0.5, at, 'behavioral',
        CONFIG.halfLives.completeDays);
    } else if (type === 'album_replay') {
      aggregate.applyAlbumSignal(artistIds, tags, CONFIG.weights.replay * 0.4, at, 'behavioral',
        CONFIG.halfLives.replayDays);
    }
  }

  // Behavioural signals. Each unique event contributes at most once. A skip is
  // negative only after the documented minimum listened time; short skips and
  // seeks remain neutral observations.
  for (const event of events.unique) {
    if (!event.recordingKey || !BEHAVIORAL_EVENT_TYPES.has(event.type)) continue;
    if (event.type === 'complete') {
      aggregate.applySignal(event.recordingKey, CONFIG.weights.complete, event.at, 'behavioral',
        CONFIG.halfLives.completeDays);
    } else if (event.type === 'replay') {
      aggregate.applySignal(event.recordingKey, CONFIG.weights.replay, event.at, 'behavioral',
        CONFIG.halfLives.replayDays);
    } else if (event.type === 'skip' &&
      event.playedMs !== null && event.playedMs >= CONFIG.skipMinPlayedMs) {
      aggregate.applySignal(event.recordingKey, CONFIG.weights.skip, event.at, 'behavioral',
        CONFIG.halfLives.skipDays);
    }
  }

  const generatedAt = new Date(nowMs).toISOString();
  const preferredArtists = [];
  const negativeArtists = [];
  const preferredGenres = [];
  const negativeGenres = [];
  const preferredTags = [];
  const negativeTags = [];

  for (const entry of aggregate.artists.values()) {
    const base = {
      id: entry.id,
      mbid: entry.mbid,
      name: entry.name,
      score: roundValue(entry.score),
      confidence: confidenceOf(entry.evidence),
      evidence: roundValue(entry.evidence),
    };
    if (entry.score >= CONFIG.thresholds.preferred) {
      preferredArtists.push({
        ...base,
        explicit: entry.explicit,
        behavioral: entry.behavioral,
        firstSeenAt: isoOrNull(entry.firstPositiveAt ?? entry.lastSeenAt),
        lastSeenAt: isoOrNull(entry.lastSeenAt),
      });
    }
    if (entry.score <= -CONFIG.thresholds.negative) negativeArtists.push(base);
  }

  for (const entry of aggregate.genres.values()) {
    const base = {
      name: entry.name,
      score: roundValue(entry.score),
      confidence: confidenceOf(entry.evidence),
      evidence: roundValue(entry.evidence),
    };
    if (entry.score >= CONFIG.thresholds.preferred) preferredGenres.push(base);
    if (entry.score <= -CONFIG.thresholds.negative) negativeGenres.push(base);
  }

  for (const entry of aggregate.tags.values()) {
    const base = {
      name: entry.name,
      score: roundValue(entry.score),
      confidence: confidenceOf(entry.evidence),
      evidence: roundValue(entry.evidence),
    };
    if (entry.score >= CONFIG.thresholds.preferred) preferredTags.push(base);
    if (entry.score <= -CONFIG.thresholds.negative) negativeTags.push(base);
  }

  preferredArtists.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  negativeArtists.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  preferredGenres.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  negativeGenres.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  preferredTags.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  negativeTags.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));

  const newInterestCutoff = nowMs - CONFIG.newInterestDays * DAY_MS;
  const newInterests = [];
  const newInterestKeys = new Set();

  function addNewInterest(type, entry, name) {
    if (entry.firstPositiveAt === null || entry.firstPositiveAt < newInterestCutoff) return;
    const key = type + '\u0000' + name;
    if (!name || newInterestKeys.has(key)) return;
    newInterestKeys.add(key);
    newInterests.push({
      type,
      name,
      score: roundValue(entry.score),
      confidence: confidenceOf(entry.evidence),
      firstSeenAt: isoOrNull(entry.firstPositiveAt),
    });
  }

  for (const entry of aggregate.artists.values()) {
    if (entry.score < CONFIG.thresholds.preferred) continue;
    addNewInterest('artist', entry, entry.name || entry.mbid || String(entry.id));
  }
  for (const entry of aggregate.genres.values()) {
    if (entry.score < CONFIG.thresholds.preferred) continue;
    addNewInterest('genre', entry, entry.name);
  }
  for (const entry of aggregate.tags.values()) {
    if (entry.score < CONFIG.thresholds.preferred) continue;
    addNewInterest('tag', entry, entry.name);
  }
  newInterests.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  const frequentRecordings = [];
  for (const [recordingKey, stat] of events.playback) {
    const recording = index.recordings.get(recordingKey) || index.ensureRecording(recordingKey);
    const artistNames = recording.artistKeys
      .map((artistKey) => index.artists.get(artistKey)?.name)
      .filter(Boolean);
    frequentRecordings.push({
      id: recording.id,
      mbid: recording.mbid,
      title: recording.title,
      artist: artistNames.join(', '),
      plays: stat.plays,
      completions: stat.completions,
      skips: stat.skips,
      lastPlayedAt: isoOrNull(stat.lastPlayedAt),
    });
  }
  frequentRecordings.sort((a, b) =>
    b.plays - a.plays ||
    b.completions - a.completions ||
    b.skips - a.skips ||
    String(b.lastPlayedAt || '').localeCompare(String(a.lastPlayedAt || '')) ||
    a.title.localeCompare(b.title));
  frequentRecordings.splice(CONFIG.limits.frequentRecordings);

  const signals = aggregate.explicit.positives + aggregate.explicit.negatives +
    aggregate.behavioral.positives + aggregate.behavioral.negatives;
  const sufficiency = sufficiencyOf(events.unique.length, signals);
  const sufficient = isSufficientLevel(sufficiency);

  const byType = Object.fromEntries(
    [...events.byType.entries()].sort(([a], [b]) => a.localeCompare(b)));

  const profile = {
    profileVersion: PROFILE_VERSION,
    generatedAt,
    sufficient,
    sufficiency,
    data: {
      totalEvents: events.unique.length,
      byType,
      linked: events.linked,
      unlinked: events.unlinked,
      local: events.local,
      zvuk: events.zvuk,
      ratings: { like: ratingLikes, dislike: ratingDislikes },
      recordings: index.recordings.size,
      artists: index.artists.size,
      tags: index.tagNames.size,
      firstEventAt: isoOrNull(events.firstEventAt),
      lastEventAt: isoOrNull(events.lastEventAt),
    },
    preferredArtists,
    preferredGenres,
    preferredTags,
    negativeArtists,
    negativeGenres,
    negativeTags,
    frequentRecordings,
    newInterests,
    explicit: {
      positives: aggregate.explicit.positives,
      negatives: aggregate.explicit.negatives,
      evidence: roundValue(aggregate.explicit.evidence),
    },
    behavioral: {
      positives: aggregate.behavioral.positives,
      negatives: aggregate.behavioral.negatives,
      evidence: roundValue(aggregate.behavioral.evidence),
    },
    neutral: {
      plays: events.plays,
      linkedObservations: events.linked,
      unlinkedObservations: events.unlinked,
    },
    lastUpdated: generatedAt,
  };

  // Internal Discovery lookup. It is deliberately non-enumerable: the full
  // profile still carries ids/MBIDs in its documented lists, while JSON exports
  // and logs cannot accidentally reveal the auxiliary evidence maps.
  const artistAliases = new Map();
  const artistScores = new Map();
  const artistEvidence = new Map();
  const artistNames = new Map();
  for (const [key, entry] of aggregate.artists) {
    artistScores.set(key, entry.score);
    artistEvidence.set(key, entry.evidence);
    artistNames.set(key, entry.name);
    artistAliases.set(key, key);
    if (entry.mbid) artistAliases.set(entry.mbid, key);
    if (entry.name) artistAliases.set(lowerText(entry.name), key);
  }

  Object.defineProperty(profile, '_discovery', {
    value: {
      artistAliases,
      artistScores,
      artistEvidence,
      artistNames,
      genreScores: new Map([...aggregate.genres].map(([key, entry]) => [key, entry.score])),
      tagScores: new Map([...aggregate.tags].map(([key, entry]) => [key, entry.score])),
      dislikedRecordings: [...aggregate.dislikedRecordings.values()],
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return profile;
}

function stripIdentity(entry) {
  const copy = { ...entry };
  delete copy.id;
  delete copy.mbid;
  return copy;
}

function sanitizeProfile(profile) {
  return {
    profileVersion: profile.profileVersion,
    generatedAt: profile.generatedAt,
    sufficient: profile.sufficient,
    sufficiency: profile.sufficiency,
    data: {
      ...profile.data,
      byType: { ...profile.data.byType },
      ratings: { ...profile.data.ratings },
    },
    preferredArtists: profile.preferredArtists.map(stripIdentity),
    preferredGenres: profile.preferredGenres.map((entry) => ({ ...entry })),
    preferredTags: profile.preferredTags.map((entry) => ({ ...entry })),
    negativeArtists: profile.negativeArtists.map(stripIdentity),
    negativeGenres: profile.negativeGenres.map((entry) => ({ ...entry })),
    negativeTags: profile.negativeTags.map((entry) => ({ ...entry })),
    frequentRecordings: profile.frequentRecordings.map(stripIdentity),
    newInterests: profile.newInterests.map((entry) => ({ ...entry })),
    explicit: { ...profile.explicit },
    behavioral: { ...profile.behavioral },
    neutral: { ...profile.neutral },
    lastUpdated: profile.lastUpdated,
  };
}

function candidateArtistRefs(candidate) {
  const refs = [];
  const byDedupe = new Map();

  function add(key, name) {
    const normalizedKey = entityKey(key);
    const normalizedName = text(name);
    const dedupe = normalizedKey || lowerText(normalizedName);
    if (!dedupe) return;
    const existing = byDedupe.get(dedupe);
    if (existing) {
      if (!existing.name && normalizedName) existing.name = normalizedName;
      return;
    }
    const ref = { key: normalizedKey, name: normalizedName };
    byDedupe.set(dedupe, ref);
    refs.push(ref);
  }

  add(candidate?.artistId, candidate?.artistName);
  if (Array.isArray(candidate?.artists)) {
    for (const artist of candidate.artists) {
      if (typeof artist === 'string') add(null, artist);
      else add(artist?.id ?? artist?.mbid, artist?.name ?? artist?.credit);
    }
  }
  if (Array.isArray(candidate?.recording?.artists)) {
    for (const artist of candidate.recording.artists) {
      if (typeof artist === 'string') add(null, artist);
      else add(artist?.id ?? artist?.mbid, artist?.name ?? artist?.credit);
    }
  }
  if (typeof candidate?.recording?.artistCredit === 'string') {
    add(null, candidate.recording.artistCredit);
  } else if (Array.isArray(candidate?.recording?.artistCredit)) {
    for (const credit of candidate.recording.artistCredit) add(null, credit);
  }
  return refs;
}

function candidateTagRefs(candidate) {
  const tags = new Map();
  function add(value, kind, fallbackKind) {
    const name = text(typeof value === 'string' ? value : value?.name);
    if (!name) return;
    const normalizedKind = lowerText(kind) === 'genre' ? 'genre'
      : lowerText(kind) === 'tag' ? 'tag' : fallbackKind;
    const key = lowerText(name);
    if (!key) return;
    const current = tags.get(key);
    if (!current || (current.kind !== 'genre' && normalizedKind === 'genre')) {
      tags.set(key, { name, kind: normalizedKind });
    }
  }

  const recording = candidate?.recording;
  if (Array.isArray(recording?.genres)) for (const value of recording.genres) add(value, 'genre', 'genre');
  if (Array.isArray(recording?.tags)) for (const value of recording.tags) add(value, 'tag', 'tag');
  if (Array.isArray(recording?.genre)) for (const value of recording.genre) add(value, 'genre', 'genre');
  if (Array.isArray(recording?.tag)) for (const value of recording.tag) add(value, 'tag', 'tag');
  if (Array.isArray(candidate?.genres)) for (const value of candidate.genres) add(value, 'genre', 'genre');
  if (Array.isArray(candidate?.tags)) for (const value of candidate.tags) add(value, 'tag', 'tag');
  return [...tags.values()];
}

function buildRankModel(profile) {
  const preferredArtists = Array.isArray(profile?.preferredArtists) ? profile.preferredArtists : [];
  const negativeArtists = Array.isArray(profile?.negativeArtists) ? profile.negativeArtists : [];
  const preferredGenres = Array.isArray(profile?.preferredGenres) ? profile.preferredGenres : [];
  const preferredTags = Array.isArray(profile?.preferredTags) ? profile.preferredTags : [];

  const positiveByAlias = new Map();
  const negativeByAlias = new Map();
  const knownAliases = new Set();
  const nameCounts = new Map();
  for (const entry of [...preferredArtists, ...negativeArtists]) {
    const name = lowerText(entry?.name);
    if (name) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }

  function aliasesFor(entry) {
    const aliases = [];
    const id = entityKey(entry?.id);
    const mbid = entityKey(entry?.mbid);
    const name = lowerText(entry?.name);
    if (id) aliases.push(id);
    if (mbid) aliases.push(mbid);
    // A name shared by two internal artists must never merge their signals.
    if (name && nameCounts.get(name) === 1) aliases.push(name);
    return aliases;
  }

  for (const entry of preferredArtists) {
    if (!entry || !(entry.score > 0)) continue;
    for (const alias of aliasesFor(entry)) {
      positiveByAlias.set(alias, entry);
      knownAliases.add(alias);
    }
  }
  for (const entry of negativeArtists) {
    if (!entry || !(entry.score < 0)) continue;
    for (const alias of aliasesFor(entry)) {
      negativeByAlias.set(alias, entry);
      knownAliases.add(alias);
    }
  }

  const internal = profile?._discovery;
  if (internal) {
    if (internal.artistAliases instanceof Map) {
      for (const alias of internal.artistAliases.keys()) knownAliases.add(alias);
    }
    if (internal.artistScores instanceof Map) {
      for (const alias of internal.artistScores.keys()) knownAliases.add(alias);
    }
  }

  const genres = new Map();
  for (const entry of preferredGenres) {
    if (!entry || !(entry.score > 0)) continue;
    const key = lowerText(entry.name);
    if (key) genres.set(key, entry.score);
  }
  const tags = new Map();
  for (const entry of preferredTags) {
    if (!entry || !(entry.score > 0)) continue;
    const key = lowerText(entry.name);
    if (key) tags.set(key, entry.score);
  }

  const dislikedRecordings = new Set();
  const addDisliked = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    for (const value of [entry.key, entry.id, entry.mbid]) {
      const key = entityKey(value);
      if (key) dislikedRecordings.add(key);
    }
  };
  if (Array.isArray(internal?.dislikedRecordings)) {
    for (const entry of internal.dislikedRecordings) addDisliked(entry);
  }
  if (Array.isArray(profile?.dislikedRecordings)) {
    for (const entry of profile.dislikedRecordings) addDisliked(entry);
  }
  if (Array.isArray(profile?.negativeRecordings)) {
    for (const entry of profile.negativeRecordings) addDisliked(entry);
  }

  return {
    positiveByAlias,
    negativeByAlias,
    knownAliases,
    preferredGenres: genres,
    preferredTags: tags,
    dislikedRecordings,
  };
}

function candidateBase(candidate, model) {
  const artistRefs = candidateArtistRefs(candidate);
  const reasons = [];
  const seenPositive = new Set();
  const seenNegative = new Set();
  let positive = 0;
  let negative = 0;
  let known = false;

  for (const artist of artistRefs) {
    const aliases = [];
    if (artist.key) aliases.push(artist.key);
    if (artist.name) aliases.push(lowerText(artist.name));
    for (const alias of aliases) {
      const positiveEntry = model.positiveByAlias.get(alias);
      if (positiveEntry && !seenPositive.has(positiveEntry)) {
        seenPositive.add(positiveEntry);
        if (positiveEntry.score > 0) {
          positive += positiveEntry.score;
          known = true;
        }
      }
      const negativeEntry = model.negativeByAlias.get(alias);
      if (negativeEntry && !seenNegative.has(negativeEntry)) {
        seenNegative.add(negativeEntry);
        if (negativeEntry.score < 0) {
          negative += negativeEntry.score;
          known = true;
        }
      }
      if (model.knownAliases.has(alias)) known = true;
    }
  }

  const positiveWeight = roundValue(Math.min(positive, CONFIG.discovery.artistAffinityCap));
  const negativeWeight = roundValue(Math.max(negative, -CONFIG.discovery.negativeArtistPenalty));
  if (positiveWeight > 0) reasons.push({ code: 'artist_positive', weight: positiveWeight });
  if (negativeWeight < 0) reasons.push({ code: 'artist_negative', weight: negativeWeight });

  let genreRaw = 0;
  let tagRaw = 0;
  for (const tag of candidateTagRefs(candidate)) {
    if (tag.kind === 'genre') genreRaw += model.preferredGenres.get(lowerText(tag.name)) || 0;
    else tagRaw += model.preferredTags.get(lowerText(tag.name)) || 0;
  }
  const tagTotal = genreRaw + tagRaw;
  const tagScale = tagTotal > CONFIG.discovery.tagAffinityCap
    ? CONFIG.discovery.tagAffinityCap / tagTotal
    : 1;
  const genreWeight = roundValue(genreRaw * tagScale);
  const tagWeight = roundValue(tagRaw * tagScale);
  if (genreWeight > 0) reasons.push({ code: 'genre_affinity', weight: genreWeight });
  if (tagWeight > 0) reasons.push({ code: 'tag_affinity', weight: tagWeight });

  let disliked = candidate?.feedback === 'dislike' || candidate?.feedback === -1;
  if (!disliked) {
    for (const value of [candidate?.id, candidate?.recording?.id, candidate?.recording?.mbid,
      candidate?.recordingMbid]) {
      const key = entityKey(value);
      if (key && model.dislikedRecordings.has(key)) {
        disliked = true;
        break;
      }
    }
  }
  const dislikeWeight = disliked ? -CONFIG.discovery.recordingDislikePenalty : 0;
  if (disliked) reasons.push({ code: 'recording_disliked', weight: roundValue(dislikeWeight) });

  if (!known) {
    reasons.push({ code: 'new_artist', weight: CONFIG.discovery.noveltyBonus });
  } else if (!positiveWeight && !negativeWeight) {
    reasons.push({ code: 'known_artist', weight: 0 });
  }

  let base = 0;
  for (const reason of reasons) base += reason.weight;
  base = roundValue(base);

  const primary = artistRefs[0];
  return {
    base,
    reasons,
    familiarity: known || disliked ? 'known' : 'new',
    negative: negativeWeight < 0 || disliked,
    primaryArtistKey: primary ? (primary.key || lowerText(primary.name) || null) : null,
  };
}

function attachRepeatPenalty(entry, score, penalty) {
  if (penalty <= 0) {
    entry.result.taste.score = roundValue(score);
    return;
  }
  const repeatReason = entry.result.taste.reasons.find((reason) => reason.code === 'repeat_artist');
  if (repeatReason) repeatReason.weight = roundValue(repeatReason.weight - penalty);
  else entry.result.taste.reasons.push({ code: 'repeat_artist', weight: roundValue(-penalty) });
  entry.result.taste.score = roundValue(score);
}

function rankCandidates(candidates, profile, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const enabled = typeof options === 'boolean' ? options : options?.enabled !== false;
  const profileEvents = Number.isSafeInteger(profile?.data?.totalEvents)
    ? profile.data.totalEvents
    : 0;

  if (!enabled) {
    return {
      candidates: list,
      summary: {
        enabled: false,
        sufficient: false,
        known: 0,
        discoveries: 0,
        negative: 0,
        profileEvents,
      },
    };
  }

  if (!isProfileSufficient(profile)) {
    return {
      candidates: list,
      summary: {
        enabled: true,
        sufficient: false,
        known: 0,
        discoveries: 0,
        negative: 0,
        profileEvents,
      },
    };
  }

  const model = buildRankModel(profile);
  const entries = list.map((candidate, index) => {
    const base = candidateBase(candidate, model);
    const result = { ...candidate };
    result.taste = {
      score: base.base,
      familiarity: base.familiarity,
      negative: base.negative,
      reasons: base.reasons.map((reason) => ({ ...reason })),
    };
    return { candidate, index, ...base, result };
  });

  const counts = new Map();
  const ordered = [];
  const remaining = entries.slice();

  // Greedy selection by adjusted affinity. A candidate is demoted by 0.5 for
  // each already-placed track by the same artist. Once an artist reaches
  // maxPerArtist, its remaining tracks are deferred to the tail instead of
  // being deleted. Original ListenBrainz order breaks ties.
  while (remaining.length) {
    let bestIndex = -1;
    let bestScore = -Infinity;
    for (let index = 0; index < remaining.length; index++) {
      const entry = remaining[index];
      const count = entry.primaryArtistKey ? (counts.get(entry.primaryArtistKey) || 0) : 0;
      if (entry.primaryArtistKey && count >= CONFIG.discovery.maxPerArtist) continue;
      const adjusted = roundValue(entry.base - count * CONFIG.discovery.repeatArtistPenalty);
      if (bestIndex === -1 || adjusted > bestScore + EPSILON ||
          (Math.abs(adjusted - bestScore) <= EPSILON &&
            entry.index < remaining[bestIndex].index)) {
        bestIndex = index;
        bestScore = adjusted;
      }
    }
    if (bestIndex === -1) break;
    const chosen = remaining.splice(bestIndex, 1)[0];
    const count = chosen.primaryArtistKey ? (counts.get(chosen.primaryArtistKey) || 0) : 0;
    const penalty = count * CONFIG.discovery.repeatArtistPenalty;
    attachRepeatPenalty(chosen, chosen.base - penalty, penalty);
    ordered.push(chosen);
    if (chosen.primaryArtistKey) counts.set(chosen.primaryArtistKey, count + 1);
  }

  // Deferred tracks keep the original candidates but are placed after the
  // ranked prefix. They receive the repeat penalty for the slots they would
  // have taken, making the demotion visible in taste.score.
  remaining.sort((a, b) => b.base - a.base || a.index - b.index);
  for (const entry of remaining) {
    const count = entry.primaryArtistKey ? (counts.get(entry.primaryArtistKey) || 0) : 0;
    const penalty = count * CONFIG.discovery.repeatArtistPenalty;
    attachRepeatPenalty(entry, entry.base - penalty, penalty);
    ordered.push(entry);
    if (entry.primaryArtistKey) counts.set(entry.primaryArtistKey, count + 1);
  }

  let known = 0;
  let discoveries = 0;
  let negative = 0;
  for (const entry of ordered) {
    if (entry.result.taste.familiarity === 'known') known++;
    else discoveries++;
    if (entry.result.taste.negative) negative++;
  }

  return {
    candidates: ordered.map((entry) => entry.result),
    summary: {
      enabled: true,
      sufficient: true,
      known,
      discoveries,
      negative,
      profileEvents,
    },
  };
}

function createTasteEngine({ loadData, revision = null, now = () => Date.now() } = {}) {
  if (typeof loadData !== 'function') {
    throw new TypeError('createTasteEngine requires a loadData function');
  }
  let cachedProfile = null;
  let cachedRevision = null;

  function profile() {
    let revisionKey = null;
    if (typeof revision === 'function') {
      try { revisionKey = String(revision()); }
      catch { revisionKey = null; }
    }
    if (revisionKey !== null && cachedProfile && revisionKey === cachedRevision) return cachedProfile;
    const snapshot = normalizeSnapshot(loadData());
    const computed = computeProfile(snapshot, nowMsOf(now));
    if (revisionKey !== null) {
      cachedProfile = computed;
      cachedRevision = revisionKey;
    }
    return computed;
  }

  return {
    profile,
    invalidate() {
      cachedProfile = null;
      cachedRevision = null;
    },
    sanitizedProfile() {
      return sanitizeProfile(profile());
    },
    rank(candidates, profileData = profile(), options = {}) {
      return rankCandidates(candidates, profileData, options);
    },
    config: CONFIG,
    profileVersion: PROFILE_VERSION,
  };
}

module.exports = {
  createTasteEngine,
  PROFILE_VERSION,
  CONFIG,
  // Exported for focused tests and future Discovery adapters. They are pure and
  // do not expose any snapshot rows by themselves.
  allowedReasonCodes: ALLOWED_REASON_CODES,
};
