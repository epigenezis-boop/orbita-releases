'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  editionOf,
  baseTitle,
  parseRelease,
  compareAlbum,
  completenessOf,
  rejectionReason,
} = require('../src/albums/model.cjs');

const GROUP_ID = 'c32724fe-9b96-3e3a-b687-fc76b1bcbe25';
const RELEASE_ID = '76d7a3b7-cf35-409f-9eb5-36d42fcae28b';
const RECORDING_1 = '55fda018-552c-4616-aced-2b4f7065e4a7';
const RECORDING_2 = '00000000-0000-4000-8000-000000000001';
const RECORDING_3 = '00000000-0000-4000-8000-000000000002';

function albumCandidate(overrides = {}) {
  return {
    mbid: GROUP_ID,
    title: 'Wishmaster',
    baseTitle: 'Wishmaster',
    artistCredit: 'Nightwish',
    primaryType: 'Album',
    secondaryTypes: [],
    year: 2000,
    trackCount: 3,
    tracks: [
      { title: 'She Is My Sin', durationMs: 271_000 },
      { title: 'The Kinslayer', durationMs: 239_000 },
      { title: 'Come Cover Me', durationMs: 260_000 },
    ],
    ...overrides,
  };
}

function zvukAlbum(overrides = {}) {
  return {
    title: 'Wishmaster',
    artist: 'Nightwish',
    year: 2000,
    tracks: [
      { title: 'She Is My Sin', duration: 271 },
      { title: 'The Kinslayer', duration: 239 },
      { title: 'Come Cover Me', duration: 260 },
    ],
    ...overrides,
  };
}

test('editionOf distinguishes original, remaster, deluxe, expanded, live, acoustic, compilation, anniversary, single and EP', () => {
  const cases = [
    [{ title: 'Wishmaster', primaryType: 'Album' }, 'original'],
    [{ title: 'Wishmaster (Remastered)', primaryType: 'Album' }, 'remaster'],
    [{ title: 'Wishmaster (Deluxe Edition)', primaryType: 'Album' }, 'deluxe'],
    [{ title: 'Wishmaster (Special Edition)', primaryType: 'Album' }, 'expanded'],
    [{ title: 'Wishmaster', primaryType: 'Album', secondaryTypes: ['Live'] }, 'live'],
    [{ title: 'Wishmaster (Acoustic)', primaryType: 'Album' }, 'acoustic'],
    [{ title: 'Wishmaster', primaryType: 'Album', secondaryTypes: ['Compilation'] }, 'compilation'],
    [{ title: 'Wishmaster (20th Anniversary Edition)', primaryType: 'Album' }, 'anniversary'],
    [{ title: 'Nemo', primaryType: 'Single' }, 'single'],
    [{ title: 'Tribal', primaryType: 'EP' }, 'ep'],
  ];
  for (const [input, expected] of cases) {
    const result = editionOf(input);
    assert.equal(result.edition, expected, input.title + ' / ' + (input.secondaryTypes || []).join(','));
  }

  assert.equal(editionOf({ title: 'Wishmaster', primaryType: 'Album' }).label, 'Альбом');
  assert.equal(editionOf({ title: 'Wishmaster (Deluxe Edition)' }).label, 'Deluxe');
  assert.equal(editionOf({ title: 'Nemo', primaryType: 'Single' }).label, 'Сингл');
  assert.equal(editionOf({ title: 'Tribal', primaryType: 'EP' }).label, 'EP');
  assert.deepEqual(editionOf({ title: 'Wishmaster (Remastered)' }).flags, ['remaster']);
});

test('baseTitle removes only known edition suffixes and keeps ordinary subtitles', () => {
  const removed = [
    ['Wishmaster (Remastered)', 'Wishmaster'],
    ['Wishmaster [Deluxe Edition]', 'Wishmaster'],
    ['Wishmaster (Special Edition)', 'Wishmaster'],
    ['Wishmaster (20th Anniversary Edition)', 'Wishmaster'],
    ['Wishmaster (Acoustic)', 'Wishmaster'],
    ['Wishmaster - Live in Tokyo', 'Wishmaster'],
    ['Wishmaster - Remastered', 'Wishmaster'],
  ];
  for (const [input, expected] of removed) {
    assert.equal(baseTitle(input), expected, input);
  }

  const kept = [
    'Wishmaster (Chapter One)',
    'Wishmaster (Part 1)',
    'Wishmaster - Part II',
    'Wishmaster - The Complete Story',
    'Once Upon a Time in the North',
  ];
  for (const input of kept) {
    assert.equal(baseTitle(input), input, input);
  }
});

test('parseRelease reads disc/track positions, durations, medium count and total duration', () => {
  const release = {
    id: RELEASE_ID,
    title: 'Wishmaster',
    date: '2000-07-18',
    country: 'FI',
    status: 'Official',
    'artist-credit': [{ name: 'Nightwish', artist: { id: '00a9f935-ba93-4fc8-a33a-993abe9c936b', name: 'Nightwish' } }],
    'release-group': { id: GROUP_ID, title: 'Wishmaster', 'primary-type': 'Album', 'secondary-types': [] },
    media: [
      {
        position: 1,
        count: 2,
        'track-count': 2,
        tracks: [
          { number: 1, title: 'She Is My Sin', length: 271_000, recording: { id: RECORDING_1 } },
          { number: 2, title: 'The Kinslayer', length: 239_000, recording: { id: RECORDING_2 } },
        ],
      },
      {
        position: 2,
        count: 2,
        'track-count': 1,
        tracks: [
          { number: 1, title: 'Come Cover Me', length: 123_000, recording: { id: RECORDING_3 } },
        ],
      },
    ],
  };

  const parsed = parseRelease(release);
  assert.ok(parsed);
  assert.equal(parsed.mbid, RELEASE_ID);
  assert.equal(parsed.groupMbid, GROUP_ID);
  assert.equal(parsed.title, 'Wishmaster');
  assert.equal(parsed.artistCredit, 'Nightwish');
  assert.equal(parsed.mediumCount, 2);
  assert.equal(parsed.trackCount, 3);
  assert.equal(parsed.totalDurationMs, 633_000);
  assert.equal(parsed.edition, 'original');
  assert.equal(parsed.tracks.length, 3);

  assert.deepEqual(parsed.tracks.map((track) => track.mediumPosition), [1, 1, 2]);
  assert.deepEqual(parsed.tracks.map((track) => track.trackPosition), [1, 2, 1]);
  assert.deepEqual(parsed.tracks.map((track) => track.durationMs), [271_000, 239_000, 123_000]);
  assert.deepEqual(parsed.tracks.map((track) => track.recordingMbid), [RECORDING_1, RECORDING_2, RECORDING_3]);
  assert.equal(parsed.tracks[0].trackTotal, 2);
  assert.equal(parsed.tracks[0].mediumTotal, 2);
  assert.equal(parsed.tracks[2].trackTotal, 1);

  assert.equal(parseRelease({ title: 'No id' }), null);
  assert.equal(parseRelease({ id: RELEASE_ID }), null);
});

test('compareAlbum matches only consistent artist, title, year, edition and track evidence', () => {
  const matched = compareAlbum(albumCandidate(), zvukAlbum());
  assert.equal(matched.status, 'matched');
  assert.equal(matched.sameArtist, true);
  assert.equal(matched.titleMatches, true);
  assert.equal(matched.editionCompatible, true);
  assert.equal(matched.trackRatio, 1);
  assert.equal(matched.yearDelta, 0);

  const wrongArtist = compareAlbum(albumCandidate(), zvukAlbum({ artist: 'Epica', artists: [{ title: 'Epica' }] }));
  assert.notEqual(wrongArtist.status, 'matched');
  assert.equal(wrongArtist.status, 'review');
  assert.equal(wrongArtist.sameArtist, false);

  const liveCandidate = albumCandidate({ title: 'Wishmaster (Live)' });
  const live = compareAlbum(liveCandidate, zvukAlbum());
  assert.notEqual(live.status, 'matched');
  assert.equal(live.status, 'review');
  assert.equal(live.wantedEdition.edition, 'live');
  assert.equal(live.zvukEdition.edition, 'original');
  assert.equal(live.editionCompatible, false);

  const titleOnly = compareAlbum(albumCandidate({ artistCredit: '' }), zvukAlbum());
  assert.notEqual(titleOnly.status, 'matched');
  assert.equal(titleOnly.titleMatches, true);
  assert.equal(titleOnly.sameArtist, false);
});

test('completenessOf returns full, partial and unconfirmed from real track evidence', () => {
  const candidate = albumCandidate({ trackCount: 3 });
  assert.equal(completenessOf(candidate, { status: 'matched', trackRatio: 1, matchedTracks: 3, comparedTracks: 3 }), 'full');
  assert.equal(completenessOf(candidate, { status: 'matched', trackRatio: 2 / 3, matchedTracks: 2, comparedTracks: 3 }), 'partial');
  assert.equal(completenessOf(candidate, { status: 'matched', trackRatio: null, matchedTracks: 0, comparedTracks: 0 }), 'unconfirmed');
  assert.equal(completenessOf(candidate, { status: 'not-found', trackRatio: null, matchedTracks: 0, comparedTracks: 0 }), 'unavailable');
  assert.equal(completenessOf({ trackCount: 0, tracks: [] }, null), 'unconfirmed');
});

test('rejectionReason classifies every rejection category', () => {
  const metadataOk = { metadata: true };
  assert.equal(rejectionReason(metadataOk, null), 'not-found');
  assert.equal(rejectionReason({}, { status: 'review' }), 'metadata');
  assert.equal(rejectionReason(metadataOk, { status: 'not-found' }), 'not-found');
  assert.equal(rejectionReason(metadataOk, { status: 'review', sameArtist: false, titleMatches: true, editionCompatible: true }), 'artist');
  assert.equal(rejectionReason(metadataOk, { status: 'review', sameArtist: true, titleMatches: false, editionCompatible: true }), 'title');
  assert.equal(rejectionReason(metadataOk, { status: 'review', sameArtist: true, titleMatches: true, editionCompatible: false }), 'edition');
  assert.equal(rejectionReason(metadataOk, { status: 'review', sameArtist: true, titleMatches: true, editionCompatible: true, yearDelta: 7, trackRatio: 1 }), 'edition');
  assert.equal(rejectionReason(metadataOk, { status: 'review', sameArtist: true, titleMatches: true, editionCompatible: true, yearDelta: 0, trackRatio: 0.2 }), 'track-list');

  for (const code of ['timeout', 'network', 'rate-limited', 'denied']) {
    assert.equal(rejectionReason(metadataOk, null, { code }), 'network', code);
  }
  assert.equal(rejectionReason(metadataOk, null, { code: 'boom' }), 'metadata');
});
