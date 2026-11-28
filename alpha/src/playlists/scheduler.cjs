'use strict';

// Serial background scheduler. Generation never starts playback and never
// replaces a good version with an empty one (the engine enforces that rule).

function createPlaylistScheduler({
  store,
  engine,
  now = () => Date.now(),
  startupDelayMs = 10_000,
  checkIntervalMs = 15 * 60_000,
  log = () => {},
} = {}) {
  if (!store || !engine) throw new TypeError('playlist scheduler requires store and engine');
  let startTimer = null;
  let intervalTimer = null;
  let running = false;
  let stopped = false;
  let abort = null;

  async function check(reason = 'schedule') {
    if (stopped || running) return;
    const settings = store.settings();
    if (!settings.auto) return;
    let due = [];
    try { due = store.duePlaylists(now()); }
    catch (error) { log('playlist-due-failed', { code: error.code || 'internal' }); return; }
    if (!due.length) return;
    running = true;
    abort = new AbortController();
    try {
      for (const playlist of due) {
        if (stopped || abort.signal.aborted) break;
        if (!playlist.auto || !playlist.active) continue;
        // A manual update may have completed while this scheduler run was
        // waiting for another playlist. Re-check the current version first.
        try {
          if (!store.isDue(playlist.id, now())) continue;
        } catch { continue; }
        try {
          const result = await engine.generate(playlist.id, { reason, signal: abort.signal });
          if (result?.result === 'updated') log('playlist-generated', { key: playlist.systemKey || String(playlist.id) });
          else if (result?.result === 'failed') log('playlist-generation-failed', { key: playlist.systemKey || String(playlist.id) });
        } catch (error) {
          if (abort.signal.aborted) break;
          log('playlist-generation-error', { code: error.code || 'internal' });
        }
      }
    } finally {
      running = false;
      abort = null;
    }
  }

  return {
    start() {
      if (stopped || startTimer || intervalTimer) return;
      startTimer = setTimeout(() => {
        startTimer = null;
        void check('schedule');
      }, Math.max(0, startupDelayMs));
      startTimer.unref?.();
      intervalTimer = setInterval(() => { void check('schedule'); }, Math.max(60_000, checkIntervalMs));
      intervalTimer.unref?.();
    },
    check,
    stop() {
      stopped = true;
      if (startTimer) clearTimeout(startTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      startTimer = null;
      intervalTimer = null;
      try { abort?.abort(new Error('playlist-scheduler-stopped')); } catch { /* ignore */ }
      abort = null;
    },
    get running() { return running; },
  };
}

module.exports = { createPlaylistScheduler };
