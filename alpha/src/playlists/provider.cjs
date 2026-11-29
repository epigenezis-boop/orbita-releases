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

// Every rejection surfaced to the engine/diagnostics must be one of these.
const REJECTION_REASONS = Object.freeze([
  'not-found', 'ambiguous', 'title-mismatch', 'artist-mismatch',
  'duration-mismatch', 'edition-mismatch', 'insufficient-metadata', 'network',
]);
const REJECTION_SET = new Set(REJECTION_REASONS);
const MAX_REJECTIONS = 500;
// Bounded per-provider cache of sanitized catalog tracks keyed by Zvuk id. It is
// intentionally memory-only: only sanitizeTrack output (display fields) is kept,
// never raw rows, stream URLs, tokens, paths or headers.
const TRACK_CACHE_LIMIT = 500;

// Mirrors discovery/model.cjs version markers (plus `deluxe`, which catalogs
// commonly append and which must never be silently substituted). Copied rather
// than imported because the model does not export its normalization helpers and
// this adapter must not change the shared matcher.
const VERSIONS = [
  ['live', /\blive\b|концерт|жив(ая|ой|ое)\s+запись/i],
  ['remaster', /\bremaster(?:ed)?\b|ремастер/i],
  ['remix', /\b(?:re)?mix(?:ed)?\b|ремикс/i],
  ['acoustic', /\bacoustic\b|акуст/i],
  ['instrumental', /\binstrumental\b|инструментал/i],
  ['demo', /\bdemo\b|демо/i],
  ['karaoke', /\bkaraoke\b|караоке/i],
  ['cover', /\bcover\b|кавер/i],
  ['deluxe', /\bdeluxe\b|делюкс/i],
  ['edit', /\b(?:radio edit|edit|extended|alternate|version)\b|радиоверсия/i],
  ['re-recorded', /\bre[\s-]?record(?:ed|ing)\b|перезапис/i],
  ['sped-up', /\b(?:sped up|slowed|nightcore)\b/i],
];

function versionTags(...values) {
  return VERSIONS.filter(([, pattern]) => values.some((value) => pattern.test(value || ''))).map(([name]) => name);
}

function baseTitle(value) {
  return normalized(text(value).replace(/\s*(?:\([^()]*\)|\[[^\[\]]*\])\s*$/u, (suffix) =>
    versionTags(suffix).length ? '' : suffix).replace(/\s+[-–—]\s+([^–—]+)$/u, (suffix) =>
    versionTags(suffix).length ? '' : suffix));
}

function normalized(value) {
  return text(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Remove "feat./ft./prod." decorations only. Edition markers (live, remaster,
// deluxe, acoustic, ...) are deliberately preserved so the matcher can reject a
// silently substituted edition.
function stripFeature(value) {
  return text(value)
    .replace(/\s*[\(\[]\s*(?:feat|ft|featuring|prod|produced\s+by)\.?\s+[^)\]]*[\)\]]/gi, ' ')
    .replace(/\s+(?:feat|ft|featuring|prod|produced\s+by)\.?\s+.*$/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Lowercase search form: trims, drops diacritics, unifies &/and and dashes,
// removes punctuation. The visible/display metadata is never changed.
function searchText(value) {
  return stripFeature(value)
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[’']/g, '')
    .replace(/&/g, ' and ')
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function artistCreditOf(recording) {
  const credit = text(recording?.artistCredit);
  if (credit) return credit;
  const artists = Array.isArray(recording?.artists) ? recording.artists : [];
  return artists.map((entry) => text(entry?.credit) || text(entry?.name)).filter(Boolean).join(', ');
}

function primaryAlbum(recording) {
  for (const key of ['releases', 'releaseGroups']) {
    const entries = Array.isArray(recording?.[key]) ? recording[key] : [];
    for (const entry of entries) {
      const title = text(entry?.title);
      if (title) return title;
    }
  }
  return '';
}

// Matching input only: drops feat./prod. decorations so cleaned catalog titles
// are not rejected by a decoration mismatch. Track display data is untouched and
// no confidence is granted here; the shared matcher still decides.
function cleanedRecording(recording) {
  const title = text(recording?.title);
  const credit = artistCreditOf(recording);
  const cleanTitle = stripFeature(title) || title;
  const cleanCredit = stripFeature(credit) || credit;
  const artists = Array.isArray(recording?.artists) ? recording.artists.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const name = text(entry.credit) || text(entry.name);
    const clean = stripFeature(name);
    return clean && clean !== name ? { ...entry, credit: clean } : entry;
  }) : recording?.artists;
  return { ...recording, title: cleanTitle, artistCredit: cleanCredit, artists };
}

function buildQueries(recording, cleaned) {
  const rawTitle = text(recording?.title);
  const rawArtist = text(recording?.artistCredit) || artistCreditOf(recording);
  const title = text(cleaned?.title) || rawTitle;
  const artist = text(cleaned?.artistCredit) || rawArtist;
  const queries = [];
  const seen = new Set();
  const add = (query) => {
    const value = typeof query === 'string' ? query.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (!value) return;
    // Case/whitespace dedupe only: a feat./prod. cleaned variant is deliberately
    // distinct from the raw exact query and must still get its one attempt.
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(value);
  };
  // 1. Exact title + artist (the historical query, keeps old cache entries warm).
  add((rawTitle.slice(0, 105) + ' ' + rawArtist.slice(0, 90)).trim());
  // 2. Normalized title + artist.
  add([searchText(title), searchText(artist)].filter(Boolean).join(' '));
  // 3. Album-qualified normalized query.
  const album = primaryAlbum(recording);
  if (album) add([searchText(title), searchText(artist), searchText(album)].filter(Boolean).join(' '));
  return queries.slice(0, 3);
}

function wantedArtists(recording) {
  const artists = Array.isArray(recording?.artists)
    ? recording.artists.map((entry) => normalized(entry?.credit)).filter(Boolean)
    : [];
  return new Set(artists.length ? artists : [normalized(recording?.artistCredit)].filter(Boolean));
}

// Explain why a non-empty result set was rejected. Never says "not-found"
// unless every search actually returned nothing.
function classifyRejection(recording, results, { review = false, network = false } = {}) {
  if (review) return 'ambiguous';
  if (!results.length) return network ? 'network' : 'not-found';

  const title = normalized(recording?.title);
  const credit = normalized(recording?.artistCredit);
  const wanted = wantedArtists(recording);
  const editions = versionTags(recording?.title, recording?.disambiguation).join();
  let titleSeen = false;
  let artistSeen = false;
  let editionSeen = false;
  let durationSeen = false;
  let validSeen = false;

  for (const track of results) {
    if (!track || typeof track !== 'object' || Array.isArray(track)) continue;
    if (typeof track.id !== 'string' || !ZVUK_TRACK_ID.test(track.id)) continue;
    const trackTitle = normalized(track.title);
    const titleOk = trackTitle === title || baseTitle(track.title) === baseTitle(recording?.title);
    if (!titleOk) continue;
    titleSeen = true;

    const artist = normalized(track.artist);
    const similar = Array.isArray(track.artists)
      ? track.artists.map((entry) => normalized(entry?.title)).filter(Boolean)
      : [];
    const artistOk = wanted.size > 0 && (
      (wanted.has(artist) && wanted.size === 1) ||
      artist === credit ||
      (similar.length > 0 && similar.length === wanted.size && similar.every((name) => wanted.has(name)))
    );
    if (!artistOk) continue;
    artistSeen = true;

    if (versionTags(track.title, track.album).join() !== editions) {
      editionSeen = true;
      continue;
    }
    const delta = recording?.durationMs && Number(track.duration) > 0
      ? Math.abs(Number(recording.durationMs) / 1000 - Number(track.duration))
      : null;
    if (delta !== null && delta > 7) {
      durationSeen = true;
      continue;
    }
    validSeen = true;
  }

  if (!titleSeen) return 'title-mismatch';
  if (!artistSeen) return 'artist-mismatch';
  // A matcher review is only truly "ambiguous" when a candidate would otherwise
  // be valid; a lone edition/duration outlier gets the more precise reason.
  if (review && validSeen) return 'ambiguous';
  if (editionSeen) return 'edition-mismatch';
  if (durationSeen) return 'duration-mismatch';
  return 'ambiguous';
}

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
  tracksZvuk = null,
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
  const rejections = new Map();
  const trackCache = new Map();

  function rememberTrack(track) {
    if (!track || typeof track.id !== 'string' || !track.id) return;
    trackCache.delete(track.id);
    trackCache.set(track.id, track);
    while (trackCache.size > TRACK_CACHE_LIMIT) {
      const oldest = trackCache.keys().next().value;
      if (oldest === undefined) break;
      trackCache.delete(oldest);
    }
  }

  function cachedTrack(id) {
    const track = trackCache.get(id);
    if (!track) return null;
    // LRU touch: repeated reuse keeps frequently used ids near the end.
    trackCache.delete(id);
    trackCache.set(id, track);
    // Hand out a copy so a caller can never mutate the cached display object.
    return {
      ...track,
      artists: Array.isArray(track.artists) ? track.artists.map((artist) => ({ ...artist })) : [],
    };
  }

  function rememberRejection(recordingMbid, reason) {
    if (!recordingMbid || !REJECTION_SET.has(reason)) return;
    if (rejections.size >= MAX_REJECTIONS) {
      const oldest = rejections.keys().next().value;
      if (oldest !== undefined) rejections.delete(oldest);
    }
    rejections.set(recordingMbid, reason);
  }

  function lastRejection(recordingMbid) {
    const key = typeof recordingMbid === 'string' ? mbid(recordingMbid) : null;
    return key ? rejections.get(key) || null : null;
  }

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

  function isPlayableMatch(match) {
    return Boolean(match && match.status === 'matched' && match.choice &&
      match.choice.track && typeof match.choice.track === 'object' &&
      PLAYABLE_CONFIDENCE.has(match.choice.confidence));
  }

  function matchSafely(recording, results) {
    try {
      const value = matcher(recording, results);
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  }

  // Bounded fallback: exact, normalized and album-qualified variants. Stops at
  // the first matcher-confirmed playable result, so a strong exact query still
  // costs exactly one request. Review/ambiguous options are never picked.
  async function searchWithVariants(recording, signal, searchMemo) {
    throwIfAborted(signal);
    if (typeof searchZvuk !== 'function' || !recording || typeof recording !== 'object') {
      return { match: null, rejection: null };
    }
    const title = text(recording.title);
    const artist = artistCreditOf(recording);
    if (!title || !artist) return { match: null, rejection: 'insufficient-metadata' };

    const cleaned = cleanedRecording(recording);
    const changed = cleaned.title !== title || cleaned.artistCredit !== artist;
    const queries = buildQueries(recording, cleaned);
    if (!queries.length) return { match: null, rejection: 'insufficient-metadata' };

    const scope = scopeOf();
    const collected = [];
    let review = false;
    let network = false;

    for (const query of queries) {
      throwIfAborted(signal);
      const memoKey = scope + ':' + query.toLowerCase();
      if (searchMemo?.get(memoKey) === 'network') { network = true; break; }
      let results = searchMemo?.get(memoKey) || cachedSearch(scope, query);
      if (!results) {
        try {
          results = await schedule(async () => {
            throwIfAborted(signal);
            const value = await searchZvuk(query, signal);
            throwIfAborted(signal);
            return Array.isArray(value) ? value : [];
          }, signal);
        } catch (error) {
          // Cancellation propagates; a catalog failure is a classified network
          // rejection and must not look like "not in catalog".
          if (signal?.aborted) throwIfAborted(signal);
          searchMemo?.set(memoKey, 'network');
          network = true;
          break;
        }
        if (!signal?.aborted) storeSearch(scope, query, results);
      }
      throwIfAborted(signal);
      if (Array.isArray(results)) searchMemo?.set(memoKey, results);
      if (!Array.isArray(results) || !results.length) continue;

      collected.push(...results);
      let match = matchSafely(recording, results);
      if (isPlayableMatch(match)) return { match, rejection: null };
      if (match?.status === 'review') review = true;

      // A feat./prod. decoration must not block an otherwise exact title. The
      // shared matcher still decides; only the matching input is cleaned.
      if (changed) {
        match = matchSafely(cleaned, results);
        if (isPlayableMatch(match)) return { match, rejection: null };
        if (match?.status === 'review') review = true;
      }
    }

    return {
      match: null,
      rejection: classifyRejection(cleaned, collected, { review, network }),
    };
  }

  async function resolveRecordingId(recordingMbid) {
    if (!graph || typeof graph.findRecordingByMbid !== 'function') return null;
    try {
      return recordingId(await graph.findRecordingByMbid(recordingMbid));
    } catch {
      return null;
    }
  }

  function storedMappings(value) {
    const list = Array.isArray(value) ? value : [];
    const mappings = [];
    const seen = new Set();
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const providerId = trackId(entry.providerId ?? entry.provider_id, 'zvuk');
      const confidence = mappingConfidence(entry);
      if (!providerId || !confidence || seen.has(providerId)) continue;
      seen.add(providerId);
      mappings.push({ providerId, parentId: mappingParent(entry), confidence });
    }
    return mappings;
  }

  // Reuse a stored mapping before any search. Only playable confidences are
  // considered; ids the catalog cannot resolve are skipped and the caller falls
  // through to the report choice/search. Metadata comes solely from the fetched
  // catalog track, never from the MusicBrainz recording. Resolved display data is
  // cached by Zvuk id so repeat generations (and all four playlists) do not
  // refetch the same track.
  async function reuseMapping(recordingMbid, signal) {
    if (!graph || typeof graph.findProviderMappings !== 'function') return null;
    let stored;
    try { stored = await graph.findProviderMappings(recordingMbid, 'zvuk'); }
    catch { return null; }
    throwIfAborted(signal);
    const mappings = storedMappings(stored).slice(0, 100);
    if (!mappings.length) return null;

    const missing = [];
    for (const mapping of mappings) {
      if (!trackCache.has(mapping.providerId) && !missing.includes(mapping.providerId)) {
        missing.push(mapping.providerId);
      }
    }
    if (missing.length && typeof tracksZvuk === 'function') {
      try {
        const rows = await schedule(async () => {
          throwIfAborted(signal);
          const value = await tracksZvuk(missing, signal);
          throwIfAborted(signal);
          return Array.isArray(value) ? value : [];
        }, signal);
        for (const row of rows) {
          // Sanitize before storing: the cache holds display fields only.
          const track = sanitizeTrack(row, 'zvuk');
          if (track) rememberTrack(track);
        }
      } catch (error) {
        if (signal?.aborted) throwIfAborted(signal);
        // Soft failure: an already cached mapping can still be reused.
      }
    }
    throwIfAborted(signal);

    for (const mapping of mappings) {
      const track = cachedTrack(mapping.providerId);
      if (!track) continue;
      const id = await resolveRecordingId(recordingMbid);
      return makeItem({
        recordingId: id,
        provider: 'zvuk',
        providerTrackId: track.id,
        providerParentId: mapping.parentId || track.albumId,
        confidence: mapping.confidence,
        track,
      });
    }
    return null;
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
  // of the contract but resolution is intentionally playlist-agnostic. A null
  // result records its classified reason for `lastRejection(recordingMbid)`.
  async function resolveDiscovery(candidate, options = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    if (!candidate || typeof candidate !== 'object') return null;
    const recordingMbid = mbid(candidate.id);
    if (!recordingMbid) return null;

    let match = candidate.match && typeof candidate.match === 'object' ? candidate.match : null;

    // Discovery's review/not-found answer is final for catalog search. A review
    // may still reuse a previously confirmed Zvuk mapping (read-only, playable
    // confidence only); not-found never does. Neither triggers a Zvuk search.
    if (match && FINAL_MATCH.has(match.status) && match.status !== 'matched') {
      if (match.status === 'review') {
        const reused = await reuseMapping(recordingMbid, signal);
        throwIfAborted(signal);
        if (reused) {
          rejections.delete(recordingMbid);
          return reused;
        }
        rememberRejection(recordingMbid, 'ambiguous');
        return null;
      }
      rememberRejection(recordingMbid, 'not-found');
      return null;
    }

    // 1. Reuse a stored Zvuk mapping before searching (repeat generations).
    // This is a read-only lookup: a manual/confirmed mapping is never rewritten.
    const reused = await reuseMapping(recordingMbid, signal);
    throwIfAborted(signal);
    if (reused) {
      rejections.delete(recordingMbid);
      return reused;
    }

    // 2. Unresolved catalog answers get a bounded variant search.
    if (!match || !FINAL_MATCH.has(match.status)) {
      if (!isConnected() || !candidate.recording) {
        rememberRejection(recordingMbid, !candidate.recording ? 'insufficient-metadata' : 'network');
        return null;
      }
      const outcome = await searchWithVariants(candidate.recording, signal, options.searchMemo);
      throwIfAborted(signal);
      if (!outcome.match) {
        rememberRejection(recordingMbid, outcome.rejection);
        return null;
      }
      match = outcome.match;
    }

    if (match.status !== 'matched') return null;

    const choice = match.choice;
    if (!choice || !choice.track || typeof choice.track !== 'object') {
      rememberRejection(recordingMbid, 'insufficient-metadata');
      return null;
    }
    if (!PLAYABLE_CONFIDENCE.has(choice.confidence)) {
      rememberRejection(recordingMbid, 'ambiguous');
      return null;
    }
    const track = sanitizeTrack(choice.track, 'zvuk');
    if (!track) {
      rememberRejection(recordingMbid, 'insufficient-metadata');
      return null;
    }

    let id = await resolveRecordingId(recordingMbid);
    if (graph && typeof graph.recordAutomaticMapping === 'function') {
      // No force flag: the graph must keep a manual/stronger mapping intact.
      try { await graph.recordAutomaticMapping(recordingMbid, track, choice.confidence); }
      catch { /* graph writes never break playlist generation */ }
    }
    // The recording is created by recordAutomaticMapping on first sight, so
    // resolve the internal id again after the write. Without this every
    // production Zvuk item would carry recording_id = NULL.
    if (id === null) id = await resolveRecordingId(recordingMbid);

    rejections.delete(recordingMbid);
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

  return { resolveDiscovery, resolveLocal, resolveCurrentTrack, lastRejection };
}

module.exports = { createPlaylistProvider, sanitizeTrack, REJECTION_REASONS };
