'use strict';

const OrbitMix = (() => {
  const start = $('orbitMixStart');
  const range = $('orbitMixNovelty');
  const amount = $('orbitMixValue');
  const status = $('orbitMixStatus');
  const pair = (ru, en) => OrbitaI18n.getLanguage() === 'en' ? en : ru;
  let current = null;
  let message = () => '';
  try { range.value = localStorage.getItem('orbita-mix-novelty') ?? 50; } catch {}

  function paint() {
    amount.textContent = range.value + '%';
    start.textContent = current
      ? pair('Остановить микс', 'Stop mix') : pair('Запустить микс', 'Start mix');
    start.setAttribute('aria-pressed', String(Boolean(current)));
    $('orbitMixTitle').textContent = pair('Бесконечный микс', 'Endless mix');
    $('orbitMixLabel').textContent = pair('Новизна', 'Novelty');
    status.textContent = message(document.documentElement.dataset.shell !== 'ryoku');
  }

  function stop() {
    if (!current) return;
    const job = current;
    current = null;
    if (job.pending) void call('orbit-mix-cancel').catch(() => {});
    message = () => '';
    paint();
  }

  function ratio(run) {
    const actual = Math.round(100 * run.unfamiliar / Math.max(1, run.total));
    return pair('Знакомые ', 'Familiar ') + (100 - actual) + '% · ' + pair('Новые ', 'New ') + actual + '%';
  }

  function request(run, refill) {
    if (run.pending) return run.pending;
    if (run.exhausted) return Promise.resolve();
    run.pending = (async () => {
      try {
        const tail = refill ? queue.slice(-2).map(track => ({
          artist: track.artists?.[0]?.title || track.artist, albumId: track.albumId,
          album: track.album, familiar: run.familiar.get(track.id),
        })) : [];
        const batch = await call('orbit-mix-generate', Number(range.value), refill, [...run.seen].slice(-300), tail);
        if (current !== run || (refill && run.queue !== queue)) return;
        const tracks = uniqueTracks(batch.tracks || []).filter(track => track.source === 'zvuk' && !run.seen.has(track.id));
        if (!tracks.length) {
          run.exhausted = true;
          if (!refill) current = null;
          message = showRatio => pair('Больше подходящих треков нет.', 'No more suitable tracks.') + (showRatio && run.total ? ' ' + ratio(run) : '');
          return;
        }
        const familiar = new Set(batch.familiarIds || []);
        for (const track of tracks) {
          run.seen.add(track.id);
          run.familiar.set(track.id, familiar.has(track.id));
        }
        if (refill) {
          queue.push(...tracks);
        } else {
          queue = tracks;
          run.queue = queue;
          queueOrder.reset();
          index = -1;
        }
        run.total += tracks.length;
        run.unfamiliar += tracks.filter(track => !familiar.has(track.id)).length;
        message = showRatio => showRatio ? ratio(run) : '';
        updateQueue();
        if (!refill) void playAt(0);
      } catch {
        if (current !== run) return;
        run.exhausted = true;
        if (!refill) current = null;
        message = () => pair('Не удалось получить треки. Можно запустить микс заново.', 'Could not get tracks. You can restart the mix.');
      } finally {
        run.pending = null;
        if (current === run || !refill && !current) paint();
      }
    })();
window.OrbitMix = OrbitMix;
    return run.pending;
  }

  start.onclick = () => {
    if (current) { stop(); return; }
    if (!connected) {
      login();
      return;
    }
    stopWave();
    const run = { seen: new Set(), familiar: new Map(), total: 0, unfamiliar: 0, pending: null, exhausted: false, queue: null };
    current = run;
    message = () => pair('Собираю микс…', 'Building the mix…');
    paint();
    void request(run, false);
  };
  range.oninput = () => {
    try { localStorage.setItem('orbita-mix-novelty', range.value); } catch {}
    paint();
  };
  window.addEventListener('orbita-language', paint);
  window.addEventListener('orbita-appearance', paint);
  window.desktop.onAccountChanged?.(stop);
  paint();
  window.dispatchEvent(new Event('orbita-ranges'));

  return {
    stop,
    ownsQueue: () => Boolean(current?.queue && current.queue === queue),
    prefetch() {
      if (current?.queue === queue && queue.length - index - 1 <= 5) void request(current, true);
    },
    advance(finish) {
      const run = current;
      const at = index;
      if (at + 1 < queue.length) { void playAt(at + 1); return; }
      void request(run, true).then(() => {
        if (current !== run || run.queue !== queue || index !== at) return;
        if (at + 1 < queue.length) void playAt(at + 1);
        else finish();
      });
    },
  };
})();
