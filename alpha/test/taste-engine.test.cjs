'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createTasteEngine, allowedReasonCodes } = require('../src/taste/engine.cjs');
const { PROFILE_VERSION, CONFIG } = require('../src/taste/config.cjs');

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const A_MBID = '11111111-1111-4111-8111-111111111111';
const B_MBID = '22222222-2222-4222-8222-222222222222';
const D_MBID = '33333333-3333-4333-8333-333333333333';
const X_MBID = '44444444-4444-4444-8444-444444444444';
const Y_MBID = '55555555-5555-4555-8555-555555555555';

const R_A_MBID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const R_B_MBID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const R_D_MBID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const R_X_MBID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const R_Y_MBID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

function at(daysAgo = 0) {
  return new Date(NOW - daysAgo * DAY).toISOString();
}

function future(daysAhead = 1) {
  return new Date(NOW + daysAhead * DAY).toISOString();
}

function artist(id, mbid, name) {
  return { id, mbid, name };
}

function recording(id, mbid, title, durationMs = 180_000) {
  return { id, mbid, title, duration_ms: durationMs };
}

function link(recordingId, artistId) {
  return { recording_id: recordingId, artist_id: artistId };
}

function event(id, type, recordingId, daysAgo = 0, extra = {}) {
  const { played_ms = 0, ...rest } = extra;
  return {
    id,
    type,
    recording_id: recordingId,
    created_at: at(daysAgo),
    played_ms,
    duration_ms: 180_000,
    provider: 'zvuk',
    detail: {},
    ...rest,
  };
}

function rating(recordingId, value, daysAgo = 0, source = 'discovery') {
  return {
    entity_type: 'recording',
    entity_id: recordingId,
    source,
    value,
    created_at: at(daysAgo),
    updated_at: at(daysAgo),
  };
}

function snapshot(overrides = {}) {
  return {
    events: [],
    ratings: [],
    recordings: [],
    artists: [],
    recordingArtists: [],
    recordingTags: [],
    artistTags: [],
    ...overrides,
  };
}

function oneArtistSnapshot({ events = [], ratings = [], recordingTags = [], artistTags = [] } = {}) {
  return snapshot({
    artists: [artist(1, A_MBID, 'Artist A')],
    recordings: [recording(1, R_A_MBID, 'Track A')],
    recordingArtists: [link(1, 1)],
    events,
    ratings,
    recordingTags,
    artistTags,
  });
}

function engineFor(data, now = NOW) {
  return createTasteEngine({ loadData: () => data, now: () => now });
}

function approx(actual, expected, epsilon = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`);
}

function byName(list, name) {
  return list.find((entry) => entry.name === name);
}

// A profile that is sufficient (61 events, 21 signals) and has:
//   * artist A -> strong positive artist, genre "metal";
//   * artist B -> strongly negative artist;
//   * artist D / recording D -> explicit recording dislike.
function rankSnapshot() {
  const events = [];
  let id = 1;
  for (let index = 0; index < 10; index++) {
    events.push(event(id++, 'complete', 1));
  }
  for (let index = 0; index < 10; index++) {
    events.push(event(id++, 'skip', 2, 0, { played_ms: 6000 }));
  }
  for (let index = 0; index < 40; index++) {
    events.push(event(id++, 'play', 1));
  }
  return snapshot({
    artists: [
      artist(1, A_MBID, 'Artist A'),
      artist(2, B_MBID, 'Artist B'),
      artist(900, D_MBID, 'Artist D'),
    ],
    recordings: [
      recording(1, R_A_MBID, 'A Track'),
      recording(2, R_B_MBID, 'B Track'),
      recording(900, R_D_MBID, 'D Track'),
    ],
    recordingArtists: [link(1, 1), link(2, 2), link(900, 900)],
    recordingTags: [{ recording_id: 1, name: 'metal', kind: 'genre' }],
    artistTags: [{ artist_id: 1, name: 'finnish', kind: 'tag' }],
    events,
    ratings: [rating(900, -1)],
  });
}

function candidate(id, artistId, artistName, options = {}) {
  return {
    id,
    artistId,
    artistName,
    seedArtistIds: ['seed-artist'],
    listenCount: 10,
    recording: {
      id,
      title: options.title || `${artistName} track`,
      artists: [{ id: artistId, name: artistName, credit: artistName }],
      genres: options.genres || [],
      tags: options.tags || [],
    },
    match: { status: 'metadata-unavailable', options: [] },
    feedback: null,
  };
}

test('config exposes documented tiers, weights, thresholds and Discovery caps', () => {
  assert.equal(PROFILE_VERSION, 1);
  assert.equal(CONFIG.profileVersion, 1);
  assert.deepEqual(CONFIG.halfLives, {
    explicitDays: 180,
    completeDays: 60,
    replayDays: 45,
    skipDays: 30,
  });
  assert.equal(CONFIG.weights.play, 0);
  assert.equal(CONFIG.weights.like, 3);
  assert.equal(CONFIG.weights.dislike, -3);
  assert.equal(CONFIG.weights.complete, 1);
  assert.equal(CONFIG.weights.replay, 1.5);
  assert.equal(CONFIG.weights.skip, -1.5);
  assert.equal(CONFIG.weights.favorite_add, 3);
  assert.equal(CONFIG.weights.favorite_remove, 0);
  assert.equal(CONFIG.skipMinPlayedMs, 3000);
  assert.equal(CONFIG.confidenceSaturation, 2);
  assert.equal(CONFIG.newInterestDays, 30);
  assert.ok(CONFIG.thresholds.preferred > 0);
  assert.ok(CONFIG.thresholds.negative > 0);
  assert.equal(CONFIG.discovery.artistAffinityCap, 2.5);
  assert.equal(CONFIG.discovery.tagAffinityCap, 2);
  assert.equal(CONFIG.discovery.noveltyBonus, 0.9);
  assert.equal(CONFIG.discovery.repeatArtistPenalty, 0.5);
  assert.equal(CONFIG.discovery.maxPerArtist, 2);
  assert.ok(Object.isFrozen(CONFIG));
});

test('play alone is a neutral observation, never a positive preference', () => {
  const profile = engineFor(oneArtistSnapshot({
    events: [event(1, 'play', 1)],
  })).profile();

  assert.equal(profile.preferredArtists.length, 0);
  assert.equal(profile.preferredGenres.length, 0);
  assert.equal(profile.preferredTags.length, 0);
  assert.equal(profile.explicit.evidence, 0);
  assert.equal(profile.behavioral.evidence, 0);
  assert.equal(profile.neutral.plays, 1);
  assert.equal(profile.frequentRecordings.length, 1);
  assert.equal(profile.frequentRecordings[0].plays, 1);
  assert.equal(profile.frequentRecordings[0].completions, 0);
  assert.equal(profile.sufficiency, 'insufficient');
  assert.equal(profile.sufficient, false);
});

test('complete and replay are positive behavioural signals while a confirmed skip is negative', () => {
  const data = snapshot({
    artists: [
      artist(1, A_MBID, 'Artist A'),
      artist(2, B_MBID, 'Artist B'),
    ],
    recordings: [
      recording(1, R_A_MBID, 'A Track'),
      recording(2, R_B_MBID, 'B Track'),
    ],
    recordingArtists: [link(1, 1), link(2, 2)],
    events: [
      event(1, 'complete', 1),
      event(2, 'replay', 1),
      event(3, 'skip', 2, 0, { played_ms: 6000 }),
    ],
  });
  const profile = engineFor(data).profile();

  const artistA = byName(profile.preferredArtists, 'Artist A');
  const artistB = byName(profile.negativeArtists, 'Artist B');
  assert.ok(artistA);
  approx(artistA.score, 2.5);
  assert.ok(artistB);
  approx(artistB.score, -1.5);
  assert.equal(profile.behavioral.positives, 2);
  assert.equal(profile.behavioral.negatives, 1);
  approx(profile.behavioral.evidence, 4);
  assert.equal(profile.explicit.positives, 0);
  assert.equal(profile.explicit.negatives, 0);
});

test('skip below 3000 ms (and a seek) is not negative, while 3000 ms qualifies', () => {
  const short = engineFor(oneArtistSnapshot({
    events: [
      event(1, 'skip', 1, 0, { played_ms: 1200 }),
      event(2, 'seek', 1, 0, { played_ms: 60_000 }),
    ],
  })).profile();
  assert.equal(short.negativeArtists.length, 0);
  assert.equal(short.behavioral.negatives, 0);
  assert.equal(short.behavioral.evidence, 0);
  assert.equal(short.frequentRecordings[0].skips, 1);

  const boundary = engineFor(oneArtistSnapshot({
    events: [event(1, 'skip', 1, 0, { played_ms: 3000 })],
  })).profile();
  assert.equal(boundary.negativeArtists.length, 1);
  assert.equal(boundary.behavioral.negatives, 1);
});

test('a canonical rating and its like/favorite events count once', () => {
  const profile = engineFor(oneArtistSnapshot({
    ratings: [rating(1, 1)],
    events: [
      event(1, 'like', 1),
      event(2, 'like', 1),
      event(3, 'favorite_add', 1),
    ],
  })).profile();

  assert.equal(profile.explicit.positives, 1);
  assert.equal(profile.explicit.negatives, 0);
  approx(profile.explicit.evidence, 3);
  approx(profile.preferredArtists[0].score, 3);
  approx(profile.preferredArtists[0].evidence, 3);
  assert.deepEqual(profile.data.ratings, { like: 1, dislike: 0 });
});

test('rating source priority and latest updated_at choose one canonical explicit state', () => {
  const data = snapshot({
    artists: [
      artist(1, A_MBID, 'Artist A'),
      artist(2, B_MBID, 'Artist B'),
      artist(3, D_MBID, 'Artist D'),
    ],
    recordings: [
      recording(1, R_A_MBID, 'A Track'),
      recording(2, R_B_MBID, 'B Track'),
      recording(3, R_D_MBID, 'D Track'),
    ],
    recordingArtists: [link(1, 1), link(2, 2), link(3, 3)],
    ratings: [
      // discovery has priority over player even when player is newer.
      rating(1, 1, 20, 'discovery'),
      rating(1, -1, 1, 'player'),
      // discovery negative over newer player positive.
      rating(2, -1, 20, 'discovery'),
      rating(2, 1, 1, 'player'),
      // Within one source the latest update wins.
      rating(3, 1, 20, 'discovery'),
      rating(3, -1, 1, 'discovery'),
    ],
  });
  const profile = engineFor(data).profile();

  assert.ok(byName(profile.preferredArtists, 'Artist A'));
  assert.ok(byName(profile.negativeArtists, 'Artist B'));
  assert.ok(byName(profile.negativeArtists, 'Artist D'));
  assert.deepEqual(profile.data.ratings, { like: 1, dislike: 2 });
});

test('unlike and favorite_remove are neutral and later unlike cancels an event-only like', () => {
  const neutral = engineFor(oneArtistSnapshot({
    events: [
      event(1, 'like', 1, 5),
      event(2, 'unlike', 1, 1),
      event(3, 'favorite_remove', 1, 0),
    ],
  })).profile();

  assert.equal(neutral.preferredArtists.length, 0);
  assert.equal(neutral.negativeArtists.length, 0);
  assert.equal(neutral.explicit.positives, 0);
  assert.equal(neutral.explicit.negatives, 0);
  assert.equal(neutral.explicit.evidence, 0);
});

test('an explicit dislike is negative', () => {
  const profile = engineFor(oneArtistSnapshot({
    events: [event(1, 'dislike', 1)],
  })).profile();

  assert.equal(profile.negativeArtists.length, 1);
  approx(profile.negativeArtists[0].score, -3);
  assert.equal(profile.explicit.negatives, 1);
  assert.equal(profile.preferredArtists.length, 0);
});

test('favorite_add without a rating falls back to the explicit +3 weight', () => {
  const profile = engineFor(oneArtistSnapshot({
    events: [event(1, 'favorite_add', 1)],
  })).profile();

  assert.equal(profile.preferredArtists.length, 1);
  approx(profile.preferredArtists[0].score, CONFIG.weights.favorite_add);
  assert.equal(profile.explicit.positives, 1);
  assert.equal(profile.explicit.negatives, 0);
});

test('recent equivalent signals outrank old ones and future timestamps clamp to age zero', () => {
  const data = snapshot({
    artists: [artist(1, A_MBID, 'Old Artist'), artist(2, B_MBID, 'Recent Artist')],
    recordings: [recording(1, R_A_MBID, 'Old Track'), recording(2, R_B_MBID, 'Recent Track')],
    recordingArtists: [link(1, 1), link(2, 2)],
    events: [
      event(1, 'like', 1, 120),
      event(2, 'like', 2, 0),
    ],
  });
  const profile = engineFor(data).profile();
  const oldArtist = byName(profile.preferredArtists, 'Old Artist');
  const recentArtist = byName(profile.preferredArtists, 'Recent Artist');
  assert.ok(oldArtist);
  assert.ok(recentArtist);
  assert.ok(recentArtist.score > oldArtist.score);

  const futureData = snapshot({
    artists: [artist(1, A_MBID, 'Future Artist'), artist(2, B_MBID, 'Now Artist')],
    recordings: [recording(1, R_A_MBID, 'Future Track'), recording(2, R_B_MBID, 'Now Track')],
    recordingArtists: [link(1, 1), link(2, 2)],
    events: [
      event(1, 'like', 1, 0, { created_at: future(30) }),
      event(2, 'like', 2, 0),
    ],
  });
  const futureProfile = engineFor(futureData).profile();
  approx(byName(futureProfile.preferredArtists, 'Future Artist').score, 3);
  approx(byName(futureProfile.preferredArtists, 'Now Artist').score, 3);
});

test('recording scores split across artists, recording tags, and half-weight artist tags', () => {
  const data = snapshot({
    artists: [
      artist(1, A_MBID, 'Artist A'),
      artist(2, B_MBID, 'Artist B'),
    ],
    recordings: [
      recording(1, R_A_MBID, 'Collaboration'),
      recording(2, R_B_MBID, 'Second Track'),
    ],
    recordingArtists: [link(1, 1), link(1, 2), link(2, 1)],
    recordingTags: [
      { recording_id: 1, name: 'metal', kind: 'genre' },
      { recording_id: 2, name: 'metal', kind: 'genre' },
    ],
    artistTags: [
      { artist_id: 1, name: 'finnish', kind: 'tag' },
      { artist_id: 2, name: 'symphonic', kind: 'tag' },
    ],
    events: [
      event(1, 'like', 1),
      event(2, 'complete', 2),
    ],
  });
  const profile = engineFor(data).profile();

  approx(byName(profile.preferredArtists, 'Artist A').score, 2.5);
  approx(byName(profile.preferredArtists, 'Artist B').score, 1.5);
  approx(byName(profile.preferredGenres, 'metal').score, 4);
  approx(byName(profile.preferredTags, 'finnish').score, 1.25);
  approx(byName(profile.preferredTags, 'symphonic').score, 0.75);
  approx(byName(profile.preferredArtists, 'Artist A').confidence, 2.5 / 4.5);
});

test('confidence uses evidence / (evidence + 2)', () => {
  const profile = engineFor(oneArtistSnapshot({
    events: [event(1, 'like', 1)],
  })).profile();
  approx(profile.preferredArtists[0].confidence, 3 / 5);
  approx(profile.preferredArtists[0].evidence, 3);
});

test('sufficiency transitions through insufficient, emerging, usable and strong', () => {
  function profileWith(eventCount, signalCount) {
    const events = [];
    for (let index = 0; index < signalCount; index++) {
      events.push(event(index + 1, 'complete', 1));
    }
    for (let index = signalCount; index < eventCount; index++) {
      events.push(event(index + 1, 'play', 1));
    }
    return engineFor(oneArtistSnapshot({ events })).profile();
  }

  const insufficient = profileWith(10, 2);
  assert.equal(insufficient.sufficiency, 'insufficient');
  assert.equal(insufficient.sufficient, false);

  const emerging = profileWith(20, 3);
  assert.equal(emerging.sufficiency, 'emerging');
  assert.equal(emerging.sufficient, true);

  const usable = profileWith(50, 10);
  assert.equal(usable.sufficiency, 'usable');
  assert.equal(usable.sufficient, true);

  const strong = profileWith(200, 40);
  assert.equal(strong.sufficiency, 'strong');
  assert.equal(strong.sufficient, true);
});

test('new interests require a first positive signal inside the 30-day window', () => {
  const data = snapshot({
    artists: [artist(1, A_MBID, 'Recent Artist'), artist(2, B_MBID, 'Old Artist')],
    recordings: [recording(1, R_A_MBID, 'Recent Track'), recording(2, R_B_MBID, 'Old Track')],
    recordingArtists: [link(1, 1), link(2, 2)],
    events: [
      event(1, 'like', 1, 2),
      event(2, 'like', 2, 40),
    ],
  });
  const profile = engineFor(data).profile();

  const artistInterests = profile.newInterests.filter((entry) => entry.type === 'artist');
  assert.ok(artistInterests.some((entry) => entry.name === 'Recent Artist'));
  assert.ok(!artistInterests.some((entry) => entry.name === 'Old Artist'));
});

test('profile recomputes after loadData exposes a new event', () => {
  const data = oneArtistSnapshot({ events: [event(1, 'complete', 1)] });
  const engine = engineFor(data);

  const first = engine.profile();
  approx(first.preferredArtists[0].score, 1);

  data.events.push(event(2, 'like', 1));
  const second = engine.profile();
  approx(second.preferredArtists[0].score, 4);
  assert.notStrictEqual(first, second);
  assert.equal(second.data.totalEvents, 2);
});

test('sanitizedProfile strips ids, MBIDs, internal maps and raw event history', () => {
  const engine = engineFor(rankSnapshot());
  const full = engine.profile();
  const sanitized = engine.sanitizedProfile();
  const encoded = JSON.stringify(sanitized);

  assert.ok(full.preferredArtists[0].id);
  assert.ok(full.preferredArtists[0].mbid);
  assert.ok(Array.isArray(full.frequentRecordings));
  assert.equal(Object.hasOwn(sanitized, '_discovery'), false);
  assert.ok(sanitized.preferredArtists.every((entry) => !('id' in entry) && !('mbid' in entry)));
  assert.ok(sanitized.negativeArtists.every((entry) => !('id' in entry) && !('mbid' in entry)));
  assert.ok(sanitized.frequentRecordings.every((entry) => !('id' in entry) && !('mbid' in entry)));
  assert.equal(encoded.includes(A_MBID), false);
  assert.equal(encoded.includes(R_A_MBID), false);
  assert.equal(encoded.includes('"id"'), false);
  assert.equal(encoded.includes('"mbid"'), false);
  assert.equal(encoded.includes('"events"'), false);
  assert.equal(encoded.includes('created_at'), false);
  assert.equal(encoded.includes('played_ms'), false);
  assert.equal(encoded.includes('user_event'), false);
});

test('rank leaves candidates unchanged when the profile is insufficient or the option is disabled', () => {
  const candidates = [
    candidate(R_X_MBID, X_MBID, 'Unknown X'),
    candidate(R_A_MBID, A_MBID, 'Artist A'),
  ];
  const smallEngine = engineFor(oneArtistSnapshot({
    events: [event(1, 'play', 1)],
  }));
  const smallProfile = smallEngine.profile();
  const insufficient = smallEngine.rank(candidates, smallProfile);

  assert.equal(insufficient.candidates, candidates);
  assert.deepEqual(insufficient.summary, {
    enabled: true,
    sufficient: false,
    known: 0,
    discoveries: 0,
    negative: 0,
    profileEvents: 1,
  });
  assert.ok(insufficient.candidates.every((entry) => !('taste' in entry)));

  const sufficientEngine = engineFor(rankSnapshot());
  const sufficientProfile = sufficientEngine.profile();
  const disabled = sufficientEngine.rank(candidates, sufficientProfile, { enabled: false });
  assert.equal(disabled.candidates, candidates);
  assert.equal(disabled.summary.enabled, false);
  assert.equal(disabled.summary.sufficient, false);
});

test('rank moves a positive artist above the original order', () => {
  const engine = engineFor(rankSnapshot());
  const profile = engine.profile();
  const candidates = [
    candidate(R_X_MBID, X_MBID, 'Unknown X'),
    candidate(R_A_MBID, A_MBID, 'Artist A', { title: 'A One' }),
    candidate(R_Y_MBID, A_MBID, 'Artist A', { title: 'A Two' }),
    candidate('99999999-9999-4999-8999-999999999999', Y_MBID, 'Unknown Y'),
  ];
  const result = engine.rank(candidates, profile);

  assert.equal(result.summary.enabled, true);
  assert.equal(result.summary.sufficient, true);
  assert.equal(result.candidates[0].artistId, A_MBID);
  assert.equal(result.candidates[1].artistId, A_MBID);
  const moved = result.candidates.find((entry) => entry.id === R_A_MBID);
  assert.ok(moved.taste.reasons.some((reason) => reason.code === 'artist_positive'));
});

test('rank demotes negative artists and explicitly disliked recordings without removing them', () => {
  const engine = engineFor(rankSnapshot());
  const profile = engine.profile();
  const candidates = [
    candidate(R_B_MBID, B_MBID, 'Artist B'),
    candidate(R_D_MBID, D_MBID, 'Artist D', { title: 'D Track' }),
    candidate(R_X_MBID, X_MBID, 'Unknown X'),
    candidate(R_A_MBID, A_MBID, 'Artist A'),
  ];
  const result = engine.rank(candidates, profile);
  const positions = new Map(result.candidates.map((entry, index) => [entry.id, index]));

  assert.equal(result.candidates.length, candidates.length);
  assert.ok(positions.get(R_A_MBID) < positions.get(R_X_MBID));
  assert.ok(positions.get(R_X_MBID) < positions.get(R_B_MBID));
  assert.ok(positions.get(R_X_MBID) < positions.get(R_D_MBID));

  const negativeB = result.candidates.find((entry) => entry.id === R_B_MBID);
  const dislikedD = result.candidates.find((entry) => entry.id === R_D_MBID);
  assert.equal(negativeB.taste.negative, true);
  assert.equal(dislikedD.taste.negative, true);
  assert.ok(negativeB.taste.reasons.some((reason) => reason.code === 'artist_negative'));
  assert.ok(dislikedD.taste.reasons.some((reason) => reason.code === 'recording_disliked'));
});

test('rank gives an unknown artist a bounded novelty bonus', () => {
  const engine = engineFor(rankSnapshot());
  const profile = engine.profile();
  const result = engine.rank([candidate(R_X_MBID, X_MBID, 'Unknown X')], profile);
  const taste = result.candidates[0].taste;

  assert.equal(taste.familiarity, 'new');
  assert.equal(taste.negative, false);
  approx(taste.score, CONFIG.discovery.noveltyBonus);
  assert.deepEqual(
    taste.reasons.find((reason) => reason.code === 'new_artist'),
    { code: 'new_artist', weight: CONFIG.discovery.noveltyBonus });
});

test('rank limits the ranked prefix to two tracks per artist without deleting the rest', () => {
  const engine = engineFor(rankSnapshot());
  const profile = engine.profile();
  const candidates = [
    candidate(R_A_MBID, A_MBID, 'Artist A', { title: 'A One' }),
    candidate('aaaaaaaa-0000-4000-8000-000000000001', A_MBID, 'Artist A', { title: 'A Two' }),
    candidate('aaaaaaaa-0000-4000-8000-000000000002', A_MBID, 'Artist A', { title: 'A Three' }),
    candidate(R_X_MBID, X_MBID, 'Unknown X'),
    candidate(R_Y_MBID, Y_MBID, 'Unknown Y'),
  ];
  const result = engine.rank(candidates, profile);

  assert.equal(result.candidates.length, 5);
  assert.equal(result.candidates[0].artistId, A_MBID);
  assert.equal(result.candidates[1].artistId, A_MBID);
  assert.notEqual(result.candidates[2].artistId, A_MBID);
  assert.notEqual(result.candidates[3].artistId, A_MBID);
  const deferred = result.candidates.find((entry) => entry.recording.title === 'A Three');
  assert.ok(deferred.taste.reasons.some((reason) => reason.code === 'repeat_artist'));
  assert.equal(deferred.taste.reasons.some((reason) => reason.code === 'known_artist' && reason.weight < 0), false);
  assert.equal(result.candidates[4].artistId, A_MBID);
  assert.ok(result.candidates[4].taste.score < result.candidates[1].taste.score);
});

test('rank returns allowed reasons and a summary without raw history', () => {
  const engine = engineFor(rankSnapshot());
  const profile = engine.profile();
  const candidates = [
    candidate(R_A_MBID, A_MBID, 'Artist A', { genres: ['metal'] }),
    candidate(R_X_MBID, X_MBID, 'Unknown X'),
  ];
  const result = engine.rank(candidates, profile);
  const known = result.candidates.find((entry) => entry.id === R_A_MBID);

  assert.equal(result.summary.known, 1);
  assert.equal(result.summary.discoveries, 1);
  assert.equal(result.summary.negative, 0);
  assert.equal(result.summary.profileEvents, profile.data.totalEvents);
  assert.ok(known.taste.reasons.some((reason) => reason.code === 'artist_positive'));
  assert.ok(known.taste.reasons.some((reason) => reason.code === 'genre_affinity'));

  for (const entry of result.candidates) {
    assert.equal(typeof entry.taste.score, 'number');
    assert.ok(entry.taste.familiarity === 'known' || entry.taste.familiarity === 'new');
    assert.equal(typeof entry.taste.negative, 'boolean');
    for (const reason of entry.taste.reasons) {
      assert.deepEqual(Object.keys(reason).sort(), ['code', 'weight']);
      assert.equal(allowedReasonCodes.has(reason.code), true);
    }
  }

  const encoded = JSON.stringify(result.candidates);
  assert.equal(encoded.includes('created_at'), false);
  assert.equal(encoded.includes('played_ms'), false);
  assert.equal(encoded.includes('user_event'), false);
});

test('ambiguous names never mix a positive MBID artist with a local namesake', () => {
  const events = [];
  for (let i = 0; i < 4; i++) events.push(event(i + 1, 'complete', 1, 1));
  events.push(event(5, 'play', 1, 1));
  for (let i = 0; i < 3; i++) events.push(event(10 + i, 'skip', 2, 1, { played_ms: 20_000 }));
  for (let i = 0; i < 12; i++) events.push(event(20 + i, 'play', 2, 1));
  const taste = createTasteEngine({
    now: () => NOW,
    loadData: () => snapshot({
      events,
      artists: [artist(1, A_MBID, 'Namesake'), artist(2, null, 'Namesake')],
      recordings: [recording(1, R_A_MBID, 'Good'), recording(2, R_B_MBID, 'Bad')],
      recordingArtists: [link(1, 1), link(2, 2)],
    }),
  });
  const profile = taste.profile();
  assert.ok(profile.preferredArtists.some((entry) => entry.mbid === A_MBID));
  assert.ok(profile.negativeArtists.some((entry) => entry.mbid === null));
  const ranked = taste.rank([{
    id: 'candidate', artistId: A_MBID, artistName: 'Namesake',
    recording: { id: R_A_MBID, genres: [] },
  }], profile);
  const candidate = ranked.candidates[0];
  assert.equal(candidate.taste.negative, false);
  assert.ok(candidate.taste.score > 0);
  assert.ok(candidate.taste.reasons.some((reason) => reason.code === 'artist_positive'));
  assert.equal(candidate.taste.reasons.some((reason) => reason.code === 'artist_negative'), false);
});

test('profile cache refreshes only when the graph revision changes', () => {
  let revision = '1';
  let loads = 0;
  const engine = createTasteEngine({
    now: () => NOW,
    revision: () => revision,
    loadData: () => {
      loads++;
      return snapshot({
        events: [event(1, 'complete', 1, 1)],
        artists: [artist(1, A_MBID, 'Artist A')],
        recordings: [recording(1, R_A_MBID, 'A')],
        recordingArtists: [link(1, 1)],
      });
    },
  });
  engine.profile();
  engine.sanitizedProfile();
  assert.equal(loads, 1);
  revision = '2';
  engine.profile();
  assert.equal(loads, 2);
  engine.invalidate();
  engine.profile();
  assert.equal(loads, 3);
});

test('profile handles 10 000 events within a reasonable time', () => {
  const recordings = [];
  const artists = [];
  const recordingArtists = [];
  const recordingTags = [];
  for (let index = 1; index <= 500; index++) {
    recordings.push(recording(index, `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, `Track ${index}`));
    recordingTags.push({ recording_id: index, name: `genre-${index % 10}`, kind: 'genre' });
  }
  for (let index = 1; index <= 50; index++) {
    artists.push(artist(index, `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`, `Artist ${index}`));
  }
  for (let index = 1; index <= 500; index++) {
    recordingArtists.push(link(index, ((index - 1) % 50) + 1));
  }

  const events = [];
  for (let index = 0; index < 10_000; index++) {
    const recordingId = (index % 500) + 1;
    const type = index % 20 === 0 ? 'complete'
      : index % 20 === 1 ? 'replay'
        : index % 20 === 2 || index % 20 === 3 ? 'skip'
          : index % 20 === 4 ? 'like'
            : 'play';
    events.push(event(index + 1, type, recordingId, index % 365, {
      played_ms: type === 'skip' ? 6000 : 0,
    }));
  }

  const data = snapshot({ recordings, artists, recordingArtists, recordingTags, events });
  const engine = createTasteEngine({ loadData: () => data, now: () => NOW });
  const started = performance.now();
  const profile = engine.profile();
  const elapsed = performance.now() - started;

  assert.equal(profile.data.totalEvents, 10_000);
  assert.ok(elapsed < 2000, `profile computation took ${elapsed.toFixed(1)} ms`);
});
