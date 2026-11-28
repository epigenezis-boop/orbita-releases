'use strict';

// Application-level album facade: serial generation, cancellation, album
// history, favorites and playback analytics. It never touches the audio engine
// or the current queue; the renderer builds the album queue itself.

const { SHELF_KEYS, CONFIG } = require('./config.cjs');
const { text, normalized } = require('./model.cjs');

function createAlbumService({
  store,
  engine,
  provider = null,
  scheduler = null,
  log = () => {},
  onProgress = () => {},
  now = () => Date.now(),
} = {}) {
  if (!store || !engine) throw new TypeError('album service requires store and engine');
  let tail = Promise.resolve();
  let stopped = false;
  const pending = new Map();
  const detailCache = new Map();
  const openSeen = new Map();
  let active = null;

  const serial = (operation) => {
    const task = tail.then(operation);
    tail = task.catch(() => {});
    return task;
  };

  function cancelledResult(key) {
    return { result: 'cancelled', version: null, matched: 0, candidates: 0, errors: ['cancelled'], shelfKey: key };
  }

  function shelfByKey(key) {
    const value = store.shelf(key);
    if (!value?.shelf) {
      const error = new Error('album-shelf-not-found');
      error.code = 'album-shelf-not-found';
      throw error;
    }
    return value;
  }

  function shelfByNumericId(id) {
    const shelves = store.list();
    return shelves.find((shelf) => Number(shelf.id) === Number(id)) || null;
  }

  function keyOf(target) {
    if (typeof target === 'string' && SHELF_KEYS.includes(target)) return target;
    const shelf = shelfByNumericId(target);
    return shelf?.systemKey || '';
  }

  function currentAlbumSnapshots() {
    const map = new Map();
    for (const key of SHELF_KEYS) {
      let value;
      try { value = store.shelf(key); } catch { continue; }
      for (const item of value?.items || []) {
        if (item.releaseGroupId && item.album) map.set(item.releaseGroupId, item.album);
      }
    }
    return map;
  }

  function localDetailAlbum(detail) {
    if (!detail?.group || detail.group.metadataSource !== 'local-library' &&
      !(detail.releases || []).some((release) => release.edition === 'local')) return null;
    const release = (detail.releases || []).find((item) => item.edition === 'local') || detail.releases?.[0] || null;
    const artist = detail.group.artistCredit || (detail.artists || []).map((item) => item.name).join(', ');
    let tracks = [];
    try { tracks = store.localAlbumTracks(release?.title || detail.group.title, artist); }
    catch { tracks = []; }
    if (!tracks.length) return null;
    return {
      releaseGroupId: Number(detail.group.id),
      releaseId: release?.id || null,
      title: detail.group.title,
      artist,
      artistId: detail.artists?.[0]?.id || null,
      artistZvukId: '',
      year: Number(String(detail.group.firstDate || detail.group.firstReleaseDate || '').slice(0, 4)) || null,
      type: detail.group.primaryType || 'Album',
      edition: 'local',
      editionLabel: 'Локальный альбом · порядок не подтверждён',
      cover: '',
      trackCount: tracks.length,
      durationMs: tracks.reduce((sum, track) => sum + (Number(track.duration) || 0) * 1000, 0) || null,
      availability: 'unconfirmed',
      provider: 'local',
      providerAlbumId: '',
      tracks,
    };
  }

  function usableSnapshot(album) {
    return Boolean(album && Array.isArray(album.tracks) && album.tracks.some((track) => track.id));
  }

  function favoriteCard(groupId, snapshots) {
    const album = snapshots.get(Number(groupId)) || store.latestAlbumSnapshot?.(Number(groupId));
    if (album && usableSnapshot(album)) return { ...album, favorite: true };
    let detail;
    try { detail = store.albumDetail(groupId); } catch { detail = null; }
    if (!detail) return album ? { ...album, favorite: true } : null;
    const local = localDetailAlbum(detail);
    if (local) return { ...local, favorite: true };
    const release = (detail.releases || []).find((item) => (item.tracks || []).length) || detail.releases?.[0] || null;
    const tracks = (release?.tracks || []).map((track, index) => ({
      id: '',
      title: track.title || track.recordingTitle || '',
      artist: track.artist || track.artistCredit || '',
      artists: track.artists || [],
      duration: track.durationMs ? Math.round(Number(track.durationMs) / 1000) : 0,
      recordingId: track.recordingId || null,
      disc: track.disc || 1,
      track: track.track || index + 1,
      trackTotal: track.trackTotal || null,
      available: false,
    }));
    return {
      releaseGroupId: Number(groupId),
      releaseId: release?.id || null,
      title: detail.group.title,
      artist: detail.group.artistCredit || (detail.artists || []).map((artist) => artist.name).join(', '),
      artistId: detail.artists?.[0]?.id || null,
      artistZvukId: '',
      year: Number(String(detail.group.firstDate || detail.group.firstReleaseDate || '').slice(0, 4)) || null,
      type: detail.group.primaryType || 'Album',
      edition: release?.edition || 'original',
      editionLabel: release?.releaseType || 'Альбом',
      cover: detail.group.cover || '',
      trackCount: release?.trackCount || tracks.length,
      durationMs: release?.totalDurationMs || null,
      availability: 'unconfirmed',
      provider: '',
      providerAlbumId: '',
      tracks,
      favorite: true,
    };
  }

  function list() {
    const snapshots = currentAlbumSnapshots();
    const shelves = SHELF_KEYS.map((key) => {
      const value = store.shelf(key);
      if (!value?.shelf) return null;
      return {
        ...value.shelf,
        version: value.version,
        items: value.items.map((item) => ({
          ...item.album,
          favorite: store.isFavorite(item.releaseGroupId),
          reason: item.reason,
        })),
      };
    }).filter(Boolean);
    const favorites = store.favorites()
      .map((row) => favoriteCard(row.releaseGroupId, snapshots))
      .filter(Boolean);
    return {
      auto: store.settings().auto,
      shelves,
      favorites,
    };
  }

  async function detail(groupId, options = {}) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      const error = new Error('album-invalid');
      error.code = 'album-invalid';
      throw error;
    }
    const snapshots = currentAlbumSnapshots();
    const snapshot = snapshots.get(id);
    if (snapshot && usableSnapshot(snapshot)) {
      return { ...snapshot, favorite: store.isFavorite(id), source: 'shelf' };
    }
    const storedSnapshot = store.albumDetail(id);
    if (snapshot && !storedSnapshot) {
      return { ...snapshot, favorite: store.isFavorite(id), source: 'shelf' };
    }
    const repairedLocal = storedSnapshot ? localDetailAlbum(storedSnapshot) : null;
    if (repairedLocal) {
      repairedLocal.favorite = store.isFavorite(id);
      return repairedLocal;
    }
    const cache = detailCache.get(id);
    if (cache && cache.expires > now()) return cache.value;
    const stored = storedSnapshot;
    if (!stored) {
      const error = new Error('album-not-found');
      error.code = 'album-not-found';
      throw error;
    }
    let album = null;
    if (provider && options.resolve !== false) {
      try {
        const candidate = store.candidateGroup(id);
        if (candidate) {
          const budget = provider.budget();
          const result = await provider.match(candidate, { budget });
          if (result?.status === 'matched' && result.album) album = result.album;
        }
      } catch (error) {
        log('album-detail-resolve-failed', { code: error.code || 'internal' });
      }
    }
    if (!album) album = favoriteCard(id, snapshots);
    if (!album) {
      const release = (stored.releases || []).find((item) => (item.tracks || []).length) || stored.releases?.[0] || null;
      album = {
        releaseGroupId: id,
        releaseId: release?.id || null,
        title: stored.group.title,
        artist: stored.group.artistCredit || (stored.artists || []).map((artist) => artist.name).join(', '),
        artistId: stored.artists?.[0]?.id || null,
        artistZvukId: '',
        year: Number(String(stored.group.firstDate || stored.group.firstReleaseDate || '').slice(0, 4)) || null,
        type: stored.group.primaryType || 'Album',
        edition: release?.edition || 'original',
        editionLabel: release?.releaseType || 'Альбом',
        cover: stored.group.cover || '',
        trackCount: release?.trackCount || (release?.tracks || []).length,
        durationMs: release?.totalDurationMs || null,
        availability: 'unconfirmed',
        provider: '',
        providerAlbumId: '',
        tracks: (release?.tracks || []).map((track, index) => ({
          id: '', title: track.title || '', artist: track.artist || track.artistCredit || '',
          artists: track.artists || [], duration: track.durationMs ? Math.round(track.durationMs / 1000) : 0,
          recordingId: track.recordingId || null, disc: track.disc || 1,
          track: track.track || index + 1, trackTotal: track.trackTotal || null, available: false,
        })),
      };
    }
    album.favorite = store.isFavorite(id);
    detailCache.set(id, { value: album, expires: now() + 5 * 60_000 });
    if (detailCache.size > 64) detailCache.delete(detailCache.keys().next().value);
    return album;
  }

  function progressFor(key) {
    return (payload) => {
      if (!payload || typeof payload !== 'object') return;
      try { onProgress({ ...payload, shelfKey: key }); } catch { /* cosmetic */ }
    };
  }

  async function generateOne(key, options = {}) {
    const value = shelfByKey(key);
    const playlistLike = { ...value.shelf, systemKey: key };
    if (!playlistLike.active) {
      return { result: 'skipped', reason: 'inactive', shelfKey: key };
    }
    if (options.reason === 'schedule' && !store.isDue(value.shelf.id, now())) {
      return { result: 'skipped', reason: 'not-due', shelfKey: key };
    }
    const excluded = new Set(options.excludeGroups || []);
    if (!options.excludeGroups) {
      for (const otherKey of SHELF_KEYS) {
        if (otherKey === key) continue;
        // The return shelf describes a different intent; it may reuse an album
        // from another shelf, but Album of the day stays unique.
        if (key === 'return_favorite' && otherKey !== 'album_day') continue;
        const other = store.shelf(otherKey);
        for (const item of other?.items || []) {
          if (item.releaseGroupId) excluded.add(item.releaseGroupId);
        }
      }
    }
    const result = await engine.generate(key, {
      ...options,
      reason: options.reason || 'manual',
      excludeGroups: [...excluded],
      onProgress: options.onProgress || progressFor(key),
    });
    detailCache.clear();
    return result;
  }

  function update(target, options = {}) {
    const keys = target === 'all' || target === undefined || target === null
      ? SHELF_KEYS.slice()
      : [keyOf(target)].filter(Boolean);
    if (!keys.length) {
      return Promise.resolve({ result: 'failed', errors: ['album-shelf-not-found'], shelfKey: null });
    }
    if (keys.some((key) => pending.has(key))) {
      return Promise.resolve({
        result: 'skipped', errors: ['already-running'], shelfKey: keys.length === 1 ? keys[0] : null,
      });
    }
    const controller = new AbortController();
    const entry = { controller, keys, promise: null };
    for (const key of keys) pending.set(key, entry);
    const emit = (key) => (payload) => {
      if (!payload || typeof payload !== 'object') return;
      try { onProgress({ ...payload, shelfKey: key }); } catch { /* cosmetic */ }
      try { options.onProgress?.(payload); } catch { /* cosmetic */ }
    };
    const task = serial(async () => {
      const results = [];
      for (const key of keys) {
        if (controller.signal.aborted) {
          results.push(cancelledResult(key));
          continue;
        }
        emit(key)({ stage: 'start', reason: options.reason || 'manual' });
        try {
          const result = await generateOne(key, {
            ...options,
            signal: controller.signal,
            onProgress: emit(key),
          });
          results.push(result);
          emit(key)({ stage: 'done', result: result?.result || 'unknown', matched: result?.matched || 0 });
        } catch (error) {
          if (controller.signal.aborted) {
            results.push(cancelledResult(key));
            emit(key)({ stage: 'done', result: 'cancelled' });
          } else {
            log('album-shelf-error', { key, code: error.code || 'internal' });
            results.push({ result: 'failed', errors: [String(error?.code || 'internal'),
              String(error?.message || '').replace(/[A-Za-z]:\\[^\s'"]+/g, '[path]').slice(0, 180)], shelfKey: key });
            emit(key)({ stage: 'done', result: 'failed', error: String(error?.code || 'internal') });
          }
        }
      }
      return results.length === 1 ? results[0] : { results };
    });
    entry.promise = task;
    const cleanup = () => {
      for (const key of keys) if (pending.get(key) === entry) pending.delete(key);
    };
    task.then(cleanup, cleanup);
    return task;
  }

  function cancel(target) {
    if (target === 'all') target = undefined;
    let cancelled = false;
    for (const [key, entry] of pending) {
      if (target !== undefined && target !== null && key !== String(target) && key !== keyOf(target)) continue;
      if (entry.controller.signal.aborted) continue;
      const reason = new Error('album-cancelled');
      reason.code = 'cancelled';
      entry.controller.abort(reason);
      cancelled = true;
    }
    return cancelled;
  }

  function isBusy(target) {
    if (target === undefined || target === null) return pending.size > 0;
    return pending.has(String(target)) || pending.has(keyOf(target));
  }

  function setFavorite(groupId, liked) {
    detailCache.delete(Number(groupId));
    const result = store.setFavorite(groupId, liked === true);
    try {
      const current = store.ratingFor ? store.ratingFor(groupId) : 0;
      // Un-favouriting removes only the positive favourite rating. An explicit
      // "do not recommend" (-1) must survive an unrelated heart toggle.
      if (liked === true) {
        store.repository.rate({
          entityType: 'release_group', entityId: Number(groupId), source: 'album', value: 1,
        });
      } else if (current === 1) {
        store.repository.rate({
          entityType: 'release_group', entityId: Number(groupId), source: 'album', value: 0,
        });
      }
    } catch { /* rating is optional */ }
    try {
      store.recordEvent(liked === true ? 'album_like' : 'album_unlike', groupId, { source: 'favorite' });
    } catch { /* analytics is optional */ }
    return result;
  }

  function rate(groupId, value) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      const error = new Error('album-invalid');
      error.code = 'album-invalid';
      throw error;
    }
    detailCache.delete(id);
    const numeric = value === 1 ? 1 : value === -1 ? -1 : 0;
    try {
      store.repository.rate({ entityType: 'release_group', entityId: Number(groupId), source: 'album', value: numeric });
    } catch { /* optional */ }
    try {
      store.recordEvent(numeric === 1 ? 'album_like' : numeric === -1 ? 'album_dislike' : 'album_unlike',
        groupId, { source: 'rating' });
    } catch { /* optional */ }
    return numeric;
  }

  function recordOpen(groupId) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    const last = openSeen.get(id) || 0;
    if (now() - last < 5 * 60_000) return false;
    if (!store.albumDetail(id)) return false;
    openSeen.set(id, now());
    if (openSeen.size > 200) openSeen.delete(openSeen.keys().next().value);
    try { return Boolean(store.recordEvent('album_open', id, { source: 'page' })); }
    catch { return false; }
  }

  function finishActive(reason = 'stopped') {
    if (!active) return null;
    const session = active;
    active = null;
    try { store.updateSession(session.sessionId, {
      status: session.completedFlag ? 'complete' : 'partial',
      completedTracks: session.completed.size,
      listenedMs: Math.round(session.listenedMs),
      detail: { reason },
    }); } catch { /* optional */ }
    if (!session.completedFlag && session.listenedMs >= CONFIG.completion.partialMinPlayedMs) {
      try { store.recordEvent('album_partial', session.groupId, {
        tracks: session.completed.size, total: session.trackTotal, listenedMs: Math.round(session.listenedMs),
      }); } catch { /* optional */ }
    }
    return session;
  }

  function startSession(input = {}) {
    const groupId = Number(input.releaseGroupId ?? input.groupId);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) return false;
    if (active && active.groupId !== groupId) finishActive('album-change');
    const incomingTotal = Number(input.trackTotal) || Number(input.trackCount) || 0;
    if (active && active.groupId === groupId) {
      if (incomingTotal > 0) active.trackTotal = incomingTotal;
      return true;
    }
    if (!store.candidateGroup(groupId)) return false;
    const signals = store.groupSignals(groupId);
    const trackTotal = incomingTotal;
    const sessionId = store.openSession(groupId, Number(input.releaseId) || null, trackTotal);
    active = {
      groupId,
      releaseId: Number(input.releaseId) || null,
      sessionId,
      trackTotal,
      startedAt: now(),
      listenedMs: 0,
      completed: new Set(),
      currentTrack: null,
      trackListened: 0,
      trackMax: 0,
      trackDuration: 0,
      completedFlag: false,
      replay: signals.albumCompletes > 0,
    };
    try { store.recordEvent(active.replay ? 'album_replay' : 'album_play', groupId, {
      trackTotal, source: 'album-play',
    }); } catch { /* optional */ }
    return true;
  }

  function notePlayerState(state = {}) {
    if (!active || !state || typeof state !== 'object') return;
    const albumKey = Number(state.albumKey);
    if (albumKey !== active.groupId) return;
    const trackId = text(state.trackId, 80);
    if (!trackId) return;
    const paused = state.paused === true;
    const time = Number.isFinite(state.time) && state.time >= 0 ? state.time : 0;
    const duration = Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
    if (active.currentTrack !== trackId) {
      active.currentTrack = trackId;
      active.trackListened = 0;
      active.trackMax = time;
      active.trackDuration = duration;
      return;
    }
    const delta = time - active.trackMax;
    if (!paused && delta > 0 && delta <= 1.5) {
      active.trackListened += delta;
      active.listenedMs += delta * 1000;
    }
    active.trackMax = Math.max(active.trackMax, time);
    if (duration > 0) active.trackDuration = duration;
    if (active.trackDuration > 0 && time >= active.trackDuration - 1.5 &&
      active.trackListened >= active.trackDuration * 0.8 && !active.completed.has(trackId)) {
      active.completed.add(trackId);
      const total = active.trackTotal || Number(state.albumTrackCount) || 0;
      const needed = Math.max(CONFIG.completion.minTracks, Math.ceil(total * CONFIG.completion.trackShare));
      if (total > 0 && active.completed.size >= needed && !active.completedFlag) {
        active.completedFlag = true;
        try { store.updateSession(active.sessionId, {
          status: 'complete', completedTracks: active.completed.size,
          listenedMs: Math.round(active.listenedMs), detail: { total },
        }); } catch { /* optional */ }
        try { store.recordEvent('album_complete', active.groupId, {
          tracks: active.completed.size, total, listenedMs: Math.round(active.listenedMs),
        }); } catch { /* optional */ }
      } else {
        try { store.updateSession(active.sessionId, {
          completedTracks: active.completed.size, listenedMs: Math.round(active.listenedMs),
        }); } catch { /* optional */ }
      }
    }
  }

  function diagnostics() {
    return store.diagnostics();
  }

  const service = {
    list,
    detail,
    update,
    cancel,
    isBusy,
    setFavorite,
    rate,
    recordOpen,
    startSession,
    notePlayerState,
    finishActive,
    preview: () => list(),
    preferences: () => store.settings(),
    setAuto(enabled) { return store.setAuto(enabled === true); },
    stats: () => store.albumStats(),
    diagnostics,
    start() { if (!stopped) scheduler?.start(); },
    stop() {
      stopped = true;
      service.cancel();
      finishActive('app-quit');
      scheduler?.stop();
    },
    async whenIdle() { await tail; },
    get store() { return store; },
    get engine() { return engine; },
  };
  return service;
}

module.exports = { createAlbumService };
