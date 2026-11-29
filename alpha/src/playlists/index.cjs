'use strict';

// Application-level playlist facade: serializes manual and scheduled writes,
// exposes only display-safe data and owns the scheduler lifecycle.

function createPlaylistService({ store, engine, provider, scheduler, log = () => {}, onProgress = () => {} } = {}) {
  if (!store || !engine) throw new TypeError('playlist service requires store and engine');
  let tail = Promise.resolve();
  let stopped = false;
  let mixRun;
  // One pending generation per playlist. Repeated clicks and the scheduler must
  // never start a parallel generation for the same playlist.
  const pending = new Map();

  const serial = (operation) => {
    const task = tail.then(operation);
    tail = task.catch(() => {});
    return task;
  };

  function cancelledResult(playlistId) {
    return {
      result: 'cancelled', version: null, candidates: 0, matched: 0,
      errors: ['cancelled'], playlistId,
    };
  }

  function combineSignals(signals) {
    const active = (Array.isArray(signals) ? signals : [signals])
      .filter((signal) => signal && typeof signal.addEventListener === 'function');
    if (!active.length) return undefined;
    if (active.length === 1) return active[0];
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      return AbortSignal.any(active);
    }
    const controller = new AbortController();
    for (const signal of active) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    }
    return controller.signal;
  }

  function preferences() {
    if (typeof store.preferences === 'function') {
      try { return store.preferences(); } catch { /* fall through */ }
    }
    return { mixNovelty: 50, minItems: 10 };
  }

  function playlistOrThrow(id) {
    const value = store.get(id);
    if (!value?.playlist) {
      const error = new Error('playlist-not-found');
      error.code = 'playlist-not-found';
      throw error;
    }
    return value;
  }

  function inputItems(items) {
    return (Array.isArray(items) ? items : []).map((item, position) => ({
      itemId: item.id,
      recordingId: item.recordingId ?? item.recording_id ?? null,
      provider: item.provider || '',
      providerTrackId: item.providerTrackId ?? item.provider_track_id ?? '',
      providerParentId: item.providerParentId ?? item.provider_parent_id ?? '',
      position,
      source: item.source || '',
      reason: item.reason || {},
      confidence: item.confidence || '',
      availability: item.availability || 'unavailable',
      track: item.track || null,
    }));
  }

  async function addCurrent(playlistId, track) {
    return serial(async () => {
      const current = playlistOrThrow(playlistId);
      if (current.playlist.type !== 'manual') {
        const error = new Error('playlist-not-manual');
        error.code = 'playlist-not-manual';
        throw error;
      }
      const resolved = provider?.resolveCurrentTrack
        ? await provider.resolveCurrentTrack(track, { playlistId })
        : null;
      if (!resolved?.track) {
        const error = new Error('track-unavailable');
        error.code = 'track-unavailable';
        throw error;
      }
      const items = inputItems(current.items);
      items.push({ ...resolved, position: items.length, reason: { codes: ['manual'] }, source: 'manual' });
      return store.addManualVersion(playlistId, items, 'manual-add');
    });
  }

  function editManual(playlistId, transform, reason) {
    return serial(async () => {
      const current = playlistOrThrow(playlistId);
      if (current.playlist.type !== 'manual') {
        const error = new Error('playlist-not-manual');
        error.code = 'playlist-not-manual';
        throw error;
      }
      const items = inputItems(current.items.map((item, position) => ({ ...item, position })));
      const changed = transform(items);
      if (!Array.isArray(changed)) throw new Error('invalid-playlist-edit');
      return store.addManualVersion(playlistId, changed, reason);
    });
  }

  const service = {
    list() {
      return { auto: store.settings().auto, preferences: preferences(), playlists: store.list() };
    },
    get(id) {
      const value = playlistOrThrow(id);
      return {
        ...value,
        playable: value.items.filter((item) => item.availability === 'playable' && item.track),
      };
    },
    version(id, version) {
      playlistOrThrow(id);
      return store.version(id, Number(version));
    },
    create({ name, description } = {}) {
      return store.createManual({ name, description });
    },
    rename(id, value) {
      return store.rename(id, value);
    },
    remove(id) {
      return serial(async () => store.remove(id));
    },
    setActive(id, enabled) {
      return store.setActive(id, enabled);
    },
    autoGet() {
      return store.settings();
    },
    autoSet(enabled) {
      return store.setAuto(enabled === true);
    },
    update(id, options = {}) {
      const key = String(id);
      if (pending.has(key)) {
        return Promise.resolve({
          result: 'skipped', version: null, candidates: 0, matched: 0,
          errors: ['already-running'],
        });
      }
      const controller = new AbortController();
      const entry = { controller, promise: null };
      pending.set(key, entry);

      const emit = (playlistId) => (payload) => {
        if (!payload || typeof payload !== 'object') return;
        try { onProgress({ ...payload, playlistId }); } catch { /* progress is cosmetic */ }
        try { options.onProgress?.(payload); } catch { /* progress is cosmetic */ }
      };

      const task = serial(async () => {
        const playlist = playlistOrThrow(id).playlist;
        if (playlist.type !== 'smart') {
          return {
            result: 'skipped', version: null, candidates: 0, matched: 0,
            errors: ['manual-playlist'], playlistId: playlist.id,
          };
        }
        if (controller.signal.aborted) return cancelledResult(playlist.id);
        if (options.reason === 'schedule' && typeof store.isDue === 'function') {
          try {
            if (!store.isDue(playlist.id, Date.now())) {
              return {
                result: 'skipped', version: null, candidates: 0, matched: 0,
                errors: ['not-due'], playlistId: playlist.id,
              };
            }
          } catch { /* fall through to generation */ }
        }
        const report = emit(playlist.id);
        report({ stage: 'start', reason: options.reason || 'manual' });
        const signal = combineSignals([options.signal, controller.signal]);
        try {
          const result = await engine.generate(playlist.id, {
            reason: options.reason || 'manual',
            signal,
            preferences: preferences(),
            onProgress: (payload) => report(payload),
          });
          report({
            stage: 'done',
            result: result?.result || 'unknown',
            candidates: result?.candidates || 0,
            matched: result?.matched || 0,
          });
          return result;
        } catch (error) {
          if (controller.signal.aborted || options.signal?.aborted) {
            report({ stage: 'done', result: 'cancelled' });
            return cancelledResult(playlist.id);
          }
          report({ stage: 'done', result: 'failed', error: String(error?.code || 'internal') });
          throw error;
        }
      });
      entry.promise = task;
      const cleanup = () => {
        if (pending.get(key) === entry) pending.delete(key);
      };
      task.then(cleanup, cleanup);
      return task;
    },
    cancel(id) {
      let cancelled = false;
      for (const [key, entry] of pending) {
        if (id !== undefined && id !== null && key !== String(id)) continue;
        if (entry.controller.signal.aborted) continue;
        const reason = new Error('playlist-cancelled');
        reason.code = 'cancelled';
        entry.controller.abort(reason);
        cancelled = true;
      }
      return cancelled;
    },
    mix(options) {
      service.cancelMix();
      const job = new AbortController();
      mixRun = job;
      return serial(async () => {
        job.signal.throwIfAborted();
        const value = await engine.mix({ ...options, signal: job.signal });
        job.signal.throwIfAborted();
        return {
          tracks: value.items.map(({ track }) => track), novelty: value.novelty,
          familiarIds: value.items.filter(item => item.reason?.codes?.includes('novelty-familiar')).map(item => item.track.id),
        };
      }).finally(() => { if (mixRun === job) mixRun = null; });
    },
    cancelMix() {
      const error = new Error('cancelled');
      error.code = 'cancelled';
      mixRun?.abort(error);
    },
    isBusy(id) {
      if (id === undefined || id === null) return pending.size > 0;
      return pending.has(String(id));
    },
    preferences,
    setNovelty(value) {
      if (typeof store.setMixNovelty !== 'function') return preferences();
      return store.setMixNovelty(Math.round(Number(value)));
    },
    setMinItems(value) {
      if (typeof store.setMinItems !== 'function') return preferences();
      return store.setMinItems(Math.round(Number(value)));
    },
    diagnostics() {
      const playlists = store.list();
      return {
        available: true,
        auto: store.settings().auto,
        preferences: preferences(),
        playlists: playlists.map((playlist) => {
          let detail = null;
          try { detail = store.get(playlist.id); } catch { detail = null; }
          const items = Array.isArray(detail?.items) ? detail.items : [];
          const novelty = { familiar: 0, knownArtist: 0, newArtist: 0, unknown: 0, total: items.length };
          const providers = {};
          let playable = 0;
          for (const item of items) {
            providers[item.provider || 'unknown'] = (providers[item.provider || 'unknown'] || 0) + 1;
            if (item.availability === 'playable') playable += 1;
            const codes = Array.isArray(item.reason?.codes) ? item.reason.codes : [];
            if (codes.includes('novelty-familiar')) novelty.familiar += 1;
            else if (codes.includes('novelty-known-artist')) novelty.knownArtist += 1;
            else if (codes.includes('novelty-new-artist')) novelty.newArtist += 1;
            else novelty.unknown += 1;
          }
          let runs = [];
          try { runs = typeof store.runs === 'function' ? store.runs(playlist.id, 10) : []; } catch { runs = []; }
          return {
            id: playlist.id,
            systemKey: playlist.systemKey,
            name: playlist.name,
            type: playlist.type,
            status: playlist.status,
            personalization: playlist.personalization,
            active: playlist.active,
            auto: playlist.auto,
            version: playlist.version,
            items: items.length,
            playable,
            providers,
            novelty,
            lastRun: runs[0] || null,
            runs,
          };
        }),
      };
    },
    addCurrent,
    removeItem(playlistId, target) {
      return editManual(playlistId, (items) => {
        if (target && typeof target === 'object' && target.itemId !== undefined) {
          return items.filter((item) => String(item.itemId) !== String(target.itemId));
        }
        if (target && typeof target === 'object' && target.recordingId !== undefined) {
          let removed = false;
          return items.filter((item) => {
            if (!removed && String(item.recordingId) === String(target.recordingId)) {
              removed = true;
              return false;
            }
            return true;
          });
        }
        const at = Number(target);
        return items.filter((item, index) => index !== at);
      }, 'manual-remove');
    },
    moveItem(playlistId, from, to) {
      return editManual(playlistId, (items) => {
        if (!Number.isInteger(from) || !Number.isInteger(to)) return items;
        if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return items;
        const copy = items.slice();
        const [item] = copy.splice(from, 1);
        copy.splice(to, 0, item);
        return copy;
      }, 'manual-reorder');
    },
    setOverride(playlistId, recordingId, action, position) {
      return serial(async () => {
        playlistOrThrow(playlistId);
        if (action === null || action === undefined) {
          store.removeOverride(playlistId, recordingId);
          return true;
        }
        return store.setOverride(playlistId, recordingId, action, position);
      });
    },
    start() {
      if (stopped) return;
      scheduler?.start();
    },
    stop() {
      stopped = true;
      service.cancel();
      service.cancelMix();
      scheduler?.stop();
    },
    async whenIdle() {
      await tail;
    },
    get store() { return store; },
    get engine() { return engine; },
  };

  return service;
}

module.exports = { createPlaylistService };
