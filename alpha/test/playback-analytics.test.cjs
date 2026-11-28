'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPlaybackTracker } = require('../src/graph/playback.cjs');

function harness() {
  const events = [];
  const tracker = createPlaybackTracker((event) => events.push(event));
  return { events, tracker };
}

function frame(id, time, { paused = false, duration = 200, title, artist } = {}) {
  return {
    trackId: id,
    title: title === undefined ? 'Track ' + id : title,
    artist: artist === undefined ? 'Artist' : artist,
    paused,
    time,
    duration,
  };
}

function playTo(tracker, id, to, { duration = 200, from = 0.5, step = 0.5 } = {}) {
  for (let time = from; time <= to + 1e-9; time += step) {
    tracker.update(frame(id, time, { duration }));
  }
}

// Plays from 0 to listenTo, then jumps to seekTo (a seek, never listened time).
function listenedThenSeek(listenTo, { duration = 200, seekTo, id = '500' } = {}) {
  const { events, tracker } = harness();
  tracker.update(frame(id, 0, { duration }));
  playTo(tracker, id, listenTo, { duration });
  if (seekTo !== undefined) tracker.update(frame(id, seekTo, { duration }));
  return { events, tracker };
}

test('records play, skip, complete and replay once each', () => {
  const { events, tracker } = harness();
  tracker.update(frame('83', 0));
  playTo(tracker, '83', 100);
  tracker.update(frame('84', 0));
  playTo(tracker, '84', 199.5);
  tracker.update(frame('84', 0));

  assert.deepEqual(events.map((event) => event.type),
    ['play', 'skip', 'play', 'complete', 'replay', 'play']);
  const [play, skip, nextPlay, complete, replay, replayPlay] = events;
  assert.equal(play.trackId, '83');
  assert.equal(skip.trackId, '83');
  assert.equal(skip.positionMs, 100_000);
  assert.equal(skip.playedMs, 100_000);
  assert.equal(nextPlay.trackId, '84');
  assert.equal(complete.trackId, '84');
  assert.equal(complete.positionMs, 198_500);
  assert.equal(complete.playedMs, 198_500);
  assert.equal(replay.trackId, '84');
  assert.ok(replay.dedupeKey.startsWith('replay:84:'));
  assert.equal(replayPlay.type, 'play');
  assert.ok(replayPlay.dedupeKey.startsWith('play:84:'));
});

test('stopping the tracker for app close emits no event', () => {
  const { events, tracker } = harness();
  tracker.update(frame('85', 0));
  playTo(tracker, '85', 4);
  const beforeStop = events.length;
  tracker.stop();
  tracker.update(frame('85', 5));
  tracker.update(frame('86', 0));
  assert.equal(events.length, beforeStop);
  assert.deepEqual(events.map((event) => event.type), ['play']);
});

test('pause adds no listened time and emits no positive signal', () => {
  const { events, tracker } = harness();
  tracker.update(frame('100', 0, { duration: 100 }));
  playTo(tracker, '100', 10, { duration: 100 });
  assert.equal(tracker.current.listened, 10);

  tracker.update(frame('100', 10, { paused: true, duration: 100 }));
  tracker.update(frame('100', 10.5, { paused: true, duration: 100 }));
  tracker.update(frame('100', 25, { paused: true, duration: 100 }));
  assert.equal(tracker.current.listened, 10);
  assert.deepEqual(events.map((event) => event.type), ['play']);

  tracker.update(frame('100', 25, { duration: 100 }));
  playTo(tracker, '100', 26, { duration: 100, from: 25.5 });
  assert.equal(tracker.current.listened, 11);
  assert.deepEqual(events.map((event) => event.type), ['play']);
});

test('seeks never count as listened time: 2 s, long forward and backward jumps', () => {
  const { events, tracker } = harness();
  tracker.update(frame('200', 0, { duration: 300 }));
  tracker.update(frame('200', 2, { duration: 300 }));
  assert.equal(tracker.current.listened, 0, 'a 2 s jump is a seek');
  tracker.update(frame('200', 100, { duration: 300 }));
  assert.equal(tracker.current.listened, 0, 'a large forward jump is a seek');
  tracker.update(frame('200', 50, { duration: 300 }));
  assert.equal(tracker.current.listened, 0, 'a backward jump is ignored');
  tracker.update(frame('200', 100.5, { duration: 300 }));
  assert.equal(tracker.current.listened, 0, 'a forward jump after a backward jump is a seek');
  tracker.update(frame('200', 101, { duration: 300 }));
  assert.equal(tracker.current.listened, 0.5, 'normal playback deltas still count');
  assert.deepEqual(events.map((event) => event.type), ['play']);
});

test('stream error invalidation suppresses the skip and the next track starts with play', () => {
  const { events, tracker } = harness();
  tracker.update(frame('300', 0));
  playTo(tracker, '300', 5);
  tracker.invalidate();
  tracker.update(frame('300', 6));
  assert.equal(events.filter((event) => event.type === 'play').length, 1,
    'a stale update after the error must not start a new session');
  tracker.update(frame('301', 0));

  assert.deepEqual(events.map((event) => event.type), ['play', 'play']);
  assert.equal(events[0].trackId, '300');
  assert.equal(events[1].trackId, '301');
  assert.equal(events.some((event) => event.type === 'skip'), false);
});

test('a genuine completion is followed by a separate replay, but a paused reset is not a replay', () => {
  const { events, tracker } = harness();
  tracker.update(frame('400', 0));
  playTo(tracker, '400', 199.5);
  assert.deepEqual(events.map((event) => event.type), ['play', 'complete']);

  tracker.update(frame('400', 199.8, { paused: true }));
  tracker.update(frame('400', 0, { paused: true }));
  tracker.update(frame('400', 0.5, { paused: true }));
  assert.deepEqual(events.map((event) => event.type), ['play', 'complete'],
    'resetting the media element while paused is not a replay');
  assert.equal(tracker.current.completed, true);

  tracker.update(frame('400', 0));
  assert.deepEqual(events.map((event) => event.type), ['play', 'complete', 'replay', 'play']);
  const replay = events[2];
  const restarted = events[3];
  assert.equal(replay.trackId, '400');
  assert.ok(replay.dedupeKey.startsWith('replay:400:'));
  assert.ok(restarted.dedupeKey.startsWith('play:400:'));
  assert.notEqual(replay.dedupeKey, restarted.dedupeKey);
});

test('dedupe keys stay unique across tracker instances and repeated updates do not duplicate', () => {
  const first = harness();
  const second = harness();
  for (const { tracker } of [first, second]) {
    tracker.update(frame('local-abc', 0, { duration: 100 }));
    for (let i = 0; i < 5; i++) tracker.update(frame('local-abc', 0, { duration: 100 }));
    playTo(tracker, 'local-abc', 99.5, { duration: 100 });
    for (let i = 0; i < 5; i++) tracker.update(frame('local-abc', 100, { duration: 100 }));
  }

  assert.deepEqual(first.events.map((event) => event.type), ['play', 'complete']);
  assert.deepEqual(second.events.map((event) => event.type), ['play', 'complete']);
  const all = [...first.events, ...second.events];
  assert.equal(new Set(all.map((event) => event.dedupeKey)).size, all.length);
  assert.notEqual(first.events[0].dedupeKey, second.events[0].dedupeKey,
    'a new process must not reuse the previous epoch');
  assert.notEqual(first.events[1].dedupeKey, second.events[1].dedupeKey);
});

test('local and Zvuk track ids produce the local and zvuk providers', () => {
  const { events, tracker } = harness();
  tracker.update(frame('local-0f6b7b2e', 0, { duration: 100 }));
  playTo(tracker, 'local-0f6b7b2e', 99.5, { duration: 100 });
  tracker.update(frame('12345', 0, { duration: 200 }));
  playTo(tracker, '12345', 199.5, { duration: 200 });

  assert.deepEqual(events.map((event) => [event.type, event.provider]), [
    ['play', 'local'],
    ['complete', 'local'],
    ['play', 'zvuk'],
    ['complete', 'zvuk'],
  ]);
});

test('normal tracks require 80% real listening for completion', () => {
  const below = listenedThenSeek(158, { duration: 200, seekTo: 198.5 });
  assert.deepEqual(below.events.map((event) => event.type), ['play']);
  assert.equal(below.tracker.current.completed, true);
  assert.equal(below.tracker.current.listened, 158);

  const exact = listenedThenSeek(160, { duration: 200, seekTo: 198.5 });
  assert.deepEqual(exact.events.map((event) => event.type), ['play', 'complete']);
  assert.equal(exact.events[1].playedMs, 160_000);
});

test('tracks up to 10 s require 50% real listening for completion', () => {
  const below = listenedThenSeek(4.5, { duration: 10, seekTo: 8.5, id: '501' });
  assert.deepEqual(below.events.map((event) => event.type), ['play']);

  const exact = listenedThenSeek(5, { duration: 10, seekTo: 8.5, id: '502' });
  assert.deepEqual(exact.events.map((event) => event.type), ['play', 'complete']);

  const short = listenedThenSeek(4, { duration: 8, seekTo: 6.5, id: '503' });
  assert.deepEqual(short.events.map((event) => event.type), ['play', 'complete']);

  const longer = listenedThenSeek(5.5, { duration: 10.5, seekTo: 9, id: '504' });
  assert.deepEqual(longer.events.map((event) => event.type), ['play'],
    'tracks over 10 s need 80%, not 50%');
});

test('seeking to the end without listening is not a completion', () => {
  const { events, tracker } = harness();
  tracker.update(frame('600', 0, { duration: 200 }));
  tracker.update(frame('600', 199.5, { duration: 200 }));
  assert.equal(tracker.current.completed, true, 'the end position was reached');
  assert.equal(tracker.current.listened, 0, 'but a seek is not listened time');
  tracker.update(frame('600', 200, { duration: 200 }));
  assert.deepEqual(events.map((event) => event.type), ['play']);
});
