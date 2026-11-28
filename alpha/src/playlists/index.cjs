'use strict';

// Application-level playlist facade: serializes manual and scheduled writes,
// exposes only display-safe data and owns the scheduler lifecycle.

function createPlaylistService({ store, engine, provider, scheduler, log = () => {} } = {}) {
  if (!store || !engine) throw new TypeError('playlist service requires store and engine');
  let tail = Promise.resolve();
  let stopped = false;

  const serial = (operation) => {
    const task = tail.then(operation);
    tail = task.catch(() => {});
    return task;
  };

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
      return { auto: store.settings().auto, playlists: store.list() };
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
      return serial(async () => {
        const playlist = playlistOrThrow(id).playlist;
        if (playlist.type !== 'smart') {
          return {
            result: 'skipped', version: null, candidates: 0, matched: 0,
            errors: ['manual-playlist'], playlistId: playlist.id,
          };
        }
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
        return engine.generate(playlist.id, {
          reason: options.reason || 'manual', signal: options.signal,
        });
      });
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
