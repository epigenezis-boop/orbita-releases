'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAlbumService } = require('../src/albums/service.cjs');

function fixture() {
  const events = [];
  const sessions = [];
  let nextSession = 1;
  const store = {
    settings: () => ({ auto: true }),
    groupSignals: () => ({ albumCompletes: 0 }),
    openSession(groupId, releaseId, trackTotal) {
      const id = nextSession++;
      sessions.push({ id, groupId, releaseId, trackTotal, completedTracks: 0, listenedMs: 0, status: 'active' });
      return id;
    },
    updateSession(id, value) {
      const session = sessions.find((entry) => entry.id === id);
      if (session) Object.assign(session, value);
      return true;
    },
    recordEvent(type, groupId, detail) {
      events.push({ type, groupId, detail });
      return true;
    },
    setFavorite: () => true,
    isFavorite: () => false,
    favorites: () => [],
    shelf: () => ({ shelf: { id: 1, systemKey: 'album_day', active: true }, version: null, items: [] }),
    candidateGroup: () => ({ id: 1, title: 'Test album' }),
    albumDetail: () => ({ group: { id: 1, title: 'Test album' }, releases: [] }),
    list: () => [],
    albumStats: () => ({}),
    diagnostics: () => ({ available: true }),
  };
  return { store, events, sessions };
}

function feed(service, trackId, duration, seconds) {
  service.notePlayerState({
    albumKey: 1, trackId, duration, paused: false, time: 0, albumTrackCount: 3,
  });
  for (let second = 1; second <= seconds; second += 1) {
    service.notePlayerState({
      albumKey: 1, trackId, duration, paused: false,
      time: Math.min(second, duration), albumTrackCount: 3,
    });
  }
}

test('a complete album records one album_complete after the documented share of tracks', () => {
  const { store, events, sessions } = fixture();
  const service = createAlbumService({ store, engine: {} });
  assert.equal(service.startSession({ releaseGroupId: 1, trackTotal: 3 }), true);
  feed(service, 'a', 10, 10);
  feed(service, 'b', 10, 10);
  feed(service, 'c', 10, 10);
  assert.equal(events.filter((event) => event.type === 'album_play').length, 1);
  assert.equal(events.filter((event) => event.type === 'album_complete').length, 1);
  assert.equal(sessions[0].completedTracks, 3);
  assert.equal(sessions[0].status, 'complete');
});

test('a partial album is not a dislike and is finalized honestly', () => {
  const { store, events, sessions } = fixture();
  const service = createAlbumService({ store, engine: {} });
  service.startSession({ releaseGroupId: 1, trackTotal: 5 });
  service.notePlayerState({ albumKey: 1, trackId: 'a', duration: 100, paused: false, time: 0, albumTrackCount: 5 });
  for (let second = 1; second <= 35; second += 1) {
    service.notePlayerState({ albumKey: 1, trackId: 'a', duration: 100, paused: false, time: second, albumTrackCount: 5 });
  }
  service.finishActive('test-stop');
  assert.equal(events.filter((event) => event.type === 'album_partial').length, 1);
  assert.equal(events.filter((event) => event.type === 'album_complete').length, 0);
  assert.equal(sessions[0].status, 'partial');
  assert.ok(sessions[0].listenedMs >= 30_000);
});

test('starting an album with prior completions records a replay, not a second first play', () => {
  const { store, events } = fixture();
  store.groupSignals = () => ({ albumCompletes: 2 });
  const service = createAlbumService({ store, engine: {} });
  service.startSession({ releaseGroupId: 1, trackTotal: 4 });
  assert.equal(events.filter((event) => event.type === 'album_replay').length, 1);
  assert.equal(events.filter((event) => event.type === 'album_play').length, 0);
});
