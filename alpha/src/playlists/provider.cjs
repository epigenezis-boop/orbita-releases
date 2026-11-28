'use strict';

// Playlist provider adapter. It resolves Discovery candidates and local library
// tracks into sanitized, playable playlist items. It never plays audio, stores a
// stream URL/token/path, writes a remote playlist, or changes the current queue.

const { mbid, text, matchRecording: defaultMatchRecording } = require('../discovery/model.cjs');

// A manually confirmed Zvuk choice is playable: Discovery.choose records it as
// `confirmed`. Review candidates and arbitrary report options never are.
const PLAYABLE_CONFIDENCE = new Set(['identifier', 'metadata', 'confirmed']);
// These statuses are a final answer from Discovery, so asking Zvuk again would
// only duplicate requests. Missing/connect-zvuk/catalog-unavailable are retried
// when a connected catalog is available.
const FINAL_MATCH = new Set(['matched', 'review', 'not-found']);

const ZVUK_TRACK_ID = /^\d{1,24}$/;
const LOCAL_TRACK_ID = /^local-[\w-]+$/;
const VOLNA_COVER = /^volna-media:\/\/cover\/[a-f0-9]{64}$/i;
const HTTPS_COVER = /^https:\/\/[^\s]+$/i;

function inferSource(track) {
  const id = track?.id;
  if (typeof id === 'string') {
    if (LOCAL_TRACK_ID.test(id)) return 'local';
    if (ZVUK_TRACK_ID.test(id)) return 'zvuk';
  }
  if (Number.isSafeInteger(id) && id >= 0) return 'zvuk';
  return '';
}

function trackId(value, source) {
  const id = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (source === 'local') return LOCAL_TRACK_ID.test(id) ? id : '';
  return ZVUK_TRACK_ID.test(id) ? id : '';
}

function albumId(value) {
  if (value === null || value === undefined) return '';
  const id = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  return /^\d{1,24}$/.test(id) ? id : '';
}

function duration(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 1e8) : 0;
}

// Covers are display-only. Keep HTTPS artwork and Orbita's own cover protocol;
// reject data URLs, local files and anything else.
function sanitizeCover(value) {
  if (typeof value !== 'string') return '';
  const cover = value.trim();
  if (!cover || cover.length > 2048) return '';
  if (HTTPS_COVER.test(cover)) return cover;
  if (VOLNA_COVER.test(cover)) return cover;
  return '';
}

function sanitizeArtists(value, fallback) {
  const entries = Array.isArray(value) ? value.slice(0, 20) : [];
  const seen = new Set();
  const result = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const title = text(entry.title) || text(entry.name);
    if (!title) continue;
    const id = typeof entry.id === 'number' && Number.isSafeInteger(entry.id) && entry.id >= 0
      ? String(entry.id)
      : typeof entry.id === 'string' ? entry.id.trim().slice(0, 64) : '';
    const key = id + '\u0000' + title;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ id, title });
  }
  if (!result.length && fallback) result.push({ id: '', title: fallback });
  return result;
}

// Explicit whitelist: every other input key (url, stream, token, path, fileName,
// folder, headers, cookie, ...) is dropped. The output is therefore JSON-safe and
// contains no playback secret.
function sanitizeTrack(track, source) {
  if (!track || typeof track !== 'object' || Array.isArray(track)) return null;
  const kind = source === undefined || source === null || source === ''
    ? inferSource(track)
    : source === 'zvuk' || source === 'local' ? source : '';
  if (!kind) return null;
  const id = trackId(track.id, kind);
  if (!id) return null;
  const artist = text(track.artist);
  return {
    id,
    title: text(track.title) || 'Без названия',
    artist: artist || 'Неизвестный исполнитель',
    album: text(track.album),
    albumId: kind === 'local' ? '' : albumId(track.albumId),
    duration: duration(track.duration),
    artists: sanitizeArtists(track.artists, artist || 'Неизвестный исполнитель'),
    cover: sanitizeCover(track.cover),
    source: kind,
  };
}

function recordingId(value) {
  if (Number.isSafeInteger(value) && value > 0) return value;
  if (!value || typeof value !== 'object') return null;
  for (const key of ['entity_id', 'entityId', 'recordingId', 'recording_id', 'id']) {
    const id = value[key];
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

function mappingParent(value) {
  if (!value || typeof value !== 'object') return '';
  const parent = value.provider_parent_id ?? value.providerParentId ?? '';
  return typeof parent === 'string' ? parent.trim().slice(0, 64) : '';
}

function mappingConfidence(value) {
  if (!value || typeof value !== 'object') return '';
  const confidence = value.confidence;
  return typeof confidence === 'string' && PLAYABLE_CONFIDENCE.has(confidence) ? confidence : '';
}

function makeItem({ recordingId: id, provider, providerTrackId, providerParentId = '', confidence, track }) {
  return {
    recordingId: Number.isSafeInteger(id) && id > 0 ? id : null,
    provider,
    providerTrackId,
    providerParentId,
    confidence,
    availability: 'playable',
    track,
  };
}

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  throw abortReason(signal);
}

// Serializes searches (concurrency=1 by default) and lets queued callers leave
// immediately when their signal is aborted. A running search must observe the
// signal itself; the provider also checks it after the await.
function createLimiter(concurrency) {
  const limit = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
  let active = 0;
  const queue = [];

  function drain() {
    while (active < limit && queue.length) {
      const entry = queue.shift();
      if (entry.started) continue;
      if (entry.signal?.aborted) {
        entry.started = true;
        entry.reject(abortReason(entry.signal));
        continue;
      }
      entry.started = true;
      active++;
      Promise.resolve()
        .then(entry.task)
        .then(
          (value) => { active--; entry.resolve(value); drain(); },
          (error) => { active--; entry.reject(error); drain(); },
        );
    }
  }

  return function schedule(task, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const entry = { task, signal, started: false, resolve: null, reject: null };
      const settle = (fn) => (value) => {
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      entry.resolve = settle(resolve);
      entry.reject = settle(reject);
      const onAbort = () => {
        if (!entry.started) {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
        }
        entry.reject(abortReason(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
      drain();
    });
  };
}

function createPlaylistProvider({
  searchZvuk = null,
  graph = null,
  connected = false,
  catalogScope = null,
  matchRecording = defaultMatchRecording,
  cache = null,
  concurrency = 1,
} = {}) {
  const matcher = typeof matchRecording === 'function' ? matchRecording : defaultMatchRecording;
  const isConnected = typeof connected === 'function' ? connected : () => connected === true;
  const schedule = createLimiter(concurrency);

  function scopeOf() {
    if (typeof catalogScope !== 'function') return 'anonymous';
    try {
      const scope = catalogScope();
      return scope ? String(scope) : 'anonymous';
    } catch {
      return 'anonymous';
    }
  }

  function cachedSearch(scope, query) {
    if (!cache || typeof cache.getSearch !== 'function') return null;
    try {
      const value = cache.getSearch(scope, query);
      return Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  function storeSearch(scope, query, results) {
    if (!cache || typeof cache.putSearch !== 'function') return;
    try { cache.putSearch(scope, query, results); }
    catch { /* the persistent cache is optional */ }
  }

  async function searchMatch(recording, signal) {
    throwIfAborted(signal);
    if (typeof searchZvuk !== 'function' || !recording || typeof recording !== 'object') return null;
    const query = ((text(recording.title).slice(0, 105)) + ' ' +
      (text(recording.artistCredit).slice(0, 90))).trim();
    if (!query) return null;

    const scope = scopeOf();
    let results = cachedSearch(scope, query);
    if (!results) {
      try {
        results = await schedule(async () => {
          throwIfAborted(signal);
          const value = await searchZvuk(query, signal);
          throwIfAborted(signal);
          return Array.isArray(value) ? value : [];
        }, signal);
      } catch (error) {
        // A failed catalog is "unavailable", not a playable item. Cancellation
        // still rejects so the scheduler can stop promptly.
        if (signal?.aborted) throwIfAborted(signal);
        return null;
      }
      if (!signal?.aborted) storeSearch(scope, query, results);
    }
    throwIfAborted(signal);
    try {
      const match = matcher(recording, results);
      return match && typeof match === 'object' ? match : null;
    } catch {
      return null;
    }
  }

  async function readMapping(provider, providerId) {
    if (!graph) return null;
    try {
      if (typeof graph.findProviderMapping === 'function') {
        return await graph.findProviderMapping(provider, providerId);
      }
      if (typeof graph.findMapping === 'function') {
        return await graph.findMapping('recording', provider, providerId);
      }
    } catch { /* graph lookups never break resolution */ }
    return null;
  }

  function readMappingSync(provider, providerId) {
    if (!graph) return null;
    try {
      let value = null;
      if (typeof graph.findProviderMapping === 'function') {
        value = graph.findProviderMapping(provider, providerId);
      } else if (typeof graph.findMapping === 'function') {
        value = graph.findMapping('recording', provider, providerId);
      }
      return value && typeof value.then === 'function' ? null : value;
    } catch {
      return null;
    }
  }

  // Discovery report candidate -> playable item, or null. `playlistId` is part
  // of the contract but resolution is intentionally playlist-agnostic.
  async function resolveDiscovery(candidate, options = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    if (!candidate || typeof candidate !== 'object') return null;
    const recordingMbid = mbid(candidate.id);
    if (!recordingMbid) return null;

    let match = candidate.match && typeof candidate.match === 'object' ? candidate.match : null;
    // Prefer a final report answer (including review/not-found) to avoid a second
    // Zvuk request. Only an unanswered catalog is retried when connected.
    if (!match || !FINAL_MATCH.has(match.status)) {
      if (!isConnected() || !candidate.recording) return null;
      match = await searchMatch(candidate.recording, signal);
      if (!match) return null;
    }
    if (match.status !== 'matched') return null;

    const choice = match.choice;
    if (!choice || !choice.track || typeof choice.track !== 'object') return null;
    if (!PLAYABLE_CONFIDENCE.has(choice.confidence)) return null;
    const track = sanitizeTrack(choice.track, 'zvuk');
    if (!track) return null;

    let id = null;
    const lookupRecording = async () => {
      if (!graph || typeof graph.findRecordingByMbid !== 'function') return null;
      try {
        const value = await graph.findRecordingByMbid(recordingMbid);
        return recordingId(value);
      } catch {
        return null;
      }
    };
    id = await lookupRecording();
    if (graph && typeof graph.recordAutomaticMapping === 'function') {
      // No force flag: the graph must keep a manual/stronger mapping intact.
      try { await graph.recordAutomaticMapping(recordingMbid, track, choice.confidence); }
      catch { /* graph writes never break playlist generation */ }
    }
    // The recording is created by recordAutomaticMapping on first sight, so
    // resolve the internal id again after the write. Without this every
    // production Zvuk item would carry recording_id = NULL.
    if (id === null) id = await lookupRecording();

    return makeItem({
      recordingId: id,
      provider: 'zvuk',
      providerTrackId: track.id,
      providerParentId: track.albumId,
      confidence: choice.confidence,
      track,
    });
  }

  // Local library track -> playable item. Local playback is identified by the
  // stable local id; a missing graph mapping means the track is not yet known to
  // the playlist engine.
  async function resolveLocal(localTrack, options = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    if (!localTrack || typeof localTrack !== 'object') return null;
    if (localTrack.source && localTrack.source !== 'local') return null;
    const id = trackId(localTrack.id, 'local');
    if (!id) return null;

    const mapping = await readMapping('local', id);
    const mappedRecording = recordingId(mapping);
    if (!mappedRecording) return null;
    const track = sanitizeTrack({ ...localTrack, id }, 'local');
    if (!track) return null;

    return makeItem({
      recordingId: mappedRecording,
      provider: 'local',
      providerTrackId: id,
      providerParentId: '',
      confidence: 'local',
      track: {
        ...track,
        albumId: '',
        artists: [{ id: '', title: track.artist }],
        source: 'local',
      },
    });
  }

  // Manual "add current track". Returns a sanitized item even when the graph has
  // no recording mapping yet; the current queue is never touched here.
  function resolveCurrentTrack(track) {
    if (!track || typeof track !== 'object' || Array.isArray(track)) return null;
    const source = track.source === undefined || track.source === null || track.source === ''
      ? inferSource(track)
      : track.source === 'zvuk' || track.source === 'local' ? track.source : '';
    if (!source) return null;
    const sanitized = sanitizeTrack(track, source);
    if (!sanitized) return null;

    const mapping = readMappingSync(source, sanitized.id);
    if (source === 'local') {
      return makeItem({
        recordingId: recordingId(mapping),
        provider: 'local',
        providerTrackId: sanitized.id,
        providerParentId: '',
        confidence: 'local',
        track: {
          ...sanitized,
          albumId: '',
          artists: [{ id: '', title: sanitized.artist }],
          source: 'local',
        },
      });
    }
    return makeItem({
      recordingId: recordingId(mapping),
      provider: 'zvuk',
      providerTrackId: sanitized.id,
      providerParentId: sanitized.albumId || mappingParent(mapping),
      confidence: mappingConfidence(mapping) || 'confirmed',
      track: sanitized,
    });
  }

  return { resolveDiscovery, resolveLocal, resolveCurrentTrack };
}

module.exports = { createPlaylistProvider, sanitizeTrack };
