'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createAlbumEngine,
  buildContext,
  scoreCandidate,
  normalizeCandidate,
  eligible,
} = require('../src/albums/engine.cjs');
const {
  CONFIG,
  SHELF_KEYS,
  TARGETS,
  MINIMUMS,
  MAXIMUMS,
  LIMITS,
} = require('../src/albums/config.cjs');

const DAY = 86_400_000;
const FIXED_NOW = Date.parse('2026-06-01T00:00:00.000Z');

const preferredProfile = Object.freeze({
  preferredArtists: [{ id: 1, name: 'Nightwish', score: 100 }],
  preferredGenres: [{ name: 'Symphonic Metal', score: 100 }],
  preferredTags: [],
  negativeArtists: [{ id: 2, name: 'Skrillex', score: 100 }],
  negativeGenres: [],
  negativeTags: [],
});

function emptySignals(overrides = {}) {
  return {
    likes: 0,
    dislikes: 0,
    completions: 0,
    plays: 0,
    skips: 0,
    albumCompletes: 0,
    albumReplays: 0,
    albumPartials: 0,
    albumPlays: 0,
    lastPlayedAt: null,
    lastAlbumAt: null,
    favorite: false,
    ...overrides,
  };
}

function mbidFor(value) {
  return '00000000-0000-4000-8000-' + String(value).padStart(12, '0');
}

function candidateRow(value, overrides = {}) {
  return {
    groupId: value,
    mbid: mbidFor(value),
    title: 'Album ' + value,
    primaryType: 'Album',
    artistCredit: 'Nightwish',
    artists: [{ id: 1, name: 'Nightwish' }],
    artistIds: [1],
    tags: [{ name: 'Symphonic Metal', kind: 'genre' }],
    metadataSource: 'musicbrainz',
    firstReleaseDate: '2000-01-01',
    year: 2000,
    ...overrides,
  };
}

function matchedAlbum(candidate, availability = 'full') {
  return {
    releaseGroupId: candidate.groupId,
    releaseId: null,
    title: candidate.title,
    artist: candidate.artistCredit,
    year: candidate.year,
    availability,
    provider: 'zvuk',
    providerAlbumId: '100',
    trackCount: 2,
    tracks: [
      { id: '1001', title: 'Track one', artist: 'Nightwish', duration: 200, disc: 1, track: 1 },
      { id: '1002', title: 'Track two', artist: 'Nightwish', duration: 210, disc: 1, track: 2 },
    ],
  };
}

function createFakeStore(options = {}) {
  const commits = [];
  const rejects = [];
  const store = {
    candidateGroups: () => options.candidates || [],
    candidateGroup: (id) => (options.candidates || []).find((row) => row.groupId === id) || null,
    groupsFromRatings: () => [],
    groupsForRecordingIds: () => [],
    localAlbumCandidates: () => options.localCandidates || [],
    localAlbumTracks: () => options.localTracks || [],
    groupSignals: () => emptySignals(options.signals),
    recentlyRecommended: () => options.recent === true,
    shelf: () => options.shelf || null,
    commit(shelfKey, albums, meta) {
      commits.push({ shelfKey, albums, meta });
      const fullCount = albums.filter((album) => album.availability === 'full').length;
      const partialCount = albums.filter((album) => album.availability === 'partial').length;
      const unconfirmedCount = albums.filter((album) => album.availability === 'unconfirmed').length;
      return {
        committed: true,
        shelfId: 1,
        version: commits.length,
        versionId: commits.length,
        count: albums.length,
        fullCount,
        partialCount,
        unconfirmedCount,
      };
    },
    reject(shelfKey, meta) {
      rejects.push({ shelfKey, meta });
      return { committed: false, kept: true, result: meta.result, shelfId: 1 };
    },
  };
  return { store, commits, rejects };
}

function createFakeProvider(match) {
  return {
    budget: () => ({ errors: [], rejections: {}, limits: {} }),
    discoverArtist: async () => [],
    radioArtists: async () => [],
    match: match || (async () => ({ status: 'not-found', reason: 'not-found', album: null })),
  };
}

function makeEngine(store, provider, profile = preferredProfile) {
  return createAlbumEngine({
    store,
    provider,
    taste: { profile: () => profile },
    now: () => FIXED_NOW,
    log: () => {},
  });
}

test('scoreCandidate raises preferred artist/genre affinity and penalizes a negative artist', () => {
  const context = buildContext(preferredProfile, FIXED_NOW);
  const neutral = normalizeCandidate(candidateRow(10, {
    artists: [{ id: 9, name: 'Nobody' }],
    artistIds: [9],
    tags: [],
  }));
  const artistRaised = normalizeCandidate(candidateRow(11, {
    artists: [{ id: 1, name: 'Nightwish' }],
    artistIds: [1],
    tags: [],
  }));
  const genreRaised = normalizeCandidate(candidateRow(12, {
    artists: [{ id: 9, name: 'Nobody' }],
    artistIds: [9],
    tags: [{ name: 'Symphonic Metal', kind: 'genre' }],
  }));
  const negative = normalizeCandidate(candidateRow(13, {
    artists: [{ id: 2, name: 'Skrillex' }],
    artistIds: [2],
    tags: [{ name: 'Symphonic Metal', kind: 'genre' }],
  }));

  const base = scoreCandidate(neutral, context, 'may_like', emptySignals(), { store: { recentlyRecommended: () => false } });
  const artistScore = scoreCandidate(artistRaised, context, 'may_like', emptySignals(), { store: { recentlyRecommended: () => false } });
  const genreScore = scoreCandidate(genreRaised, context, 'may_like', emptySignals(), { store: { recentlyRecommended: () => false } });
  const negativeScore = scoreCandidate(negative, context, 'may_like', emptySignals(), { store: { recentlyRecommended: () => false } });

  assert.ok(artistScore.score > base.score, 'preferred artist adds affinity');
  assert.ok(genreScore.score > base.score, 'preferred genre adds affinity');
  assert.equal(artistScore.reason.explanation.artist, 1);
  assert.equal(genreScore.reason.explanation.genre, 1);
  assert.ok(negativeScore.score < genreScore.score, 'negative artist is penalized');
  assert.equal(negativeScore.reason.explanation.negativeArtist, 1);
  assert.ok(negativeScore.reason.codes.includes('artist-negative'));
});

test('new_worlds favors unfamiliar artists with genre affinity', () => {
  const context = buildContext(preferredProfile, FIXED_NOW);
  const withGenre = normalizeCandidate(candidateRow(20, {
    artists: [{ id: 9, name: 'Unknown Artist' }],
    artistIds: [9],
    tags: [{ name: 'Symphonic Metal', kind: 'genre' }],
  }));
  const withoutGenre = normalizeCandidate(candidateRow(21, {
    artists: [{ id: 9, name: 'Unknown Artist' }],
    artistIds: [9],
    tags: [],
  }));

  const favored = scoreCandidate(withGenre, context, 'new_worlds', emptySignals(), { store: { recentlyRecommended: () => false } });
  const unfavored = scoreCandidate(withoutGenre, context, 'new_worlds', emptySignals(), { store: { recentlyRecommended: () => false } });

  assert.equal(favored.newArtist, true);
  assert.equal(favored.knownArtist, false);
  assert.equal(favored.reason.explanation.novelty, 1);
  assert.ok(favored.reason.codes.includes('new-artist'));
  assert.ok(favored.score > unfavored.score, 'unfamiliar candidate needs genre affinity');
  assert.equal(eligible(withGenre, favored, 'new_worlds'), true);
});

test('return_favorite requires history and rewards a long gap', () => {
  const context = buildContext(preferredProfile, FIXED_NOW);
  const candidate = normalizeCandidate(candidateRow(30));
  const oldSignals = emptySignals({
    likes: 1,
    lastPlayedAt: new Date(FIXED_NOW - 400 * DAY).toISOString(),
  });
  const recentSignals = emptySignals({
    likes: 1,
    lastPlayedAt: new Date(FIXED_NOW - 5 * DAY).toISOString(),
  });
  const noHistory = emptySignals();

  const oldScore = scoreCandidate(candidate, context, 'return_favorite', oldSignals, { store: { recentlyRecommended: () => false } });
  const recentScore = scoreCandidate(candidate, context, 'return_favorite', recentSignals, { store: { recentlyRecommended: () => false } });
  const unknownScore = scoreCandidate(candidate, context, 'return_favorite', noHistory, { store: { recentlyRecommended: () => false } });

  assert.equal(oldScore.hasHistory, true);
  assert.equal(oldScore.gapDays, 400);
  assert.equal(oldScore.reason.explanation.returnGap, 1);
  assert.ok(oldScore.reason.codes.includes('returning'));
  assert.ok(oldScore.score > recentScore.score, 'a long gap returns a higher score');
  assert.equal(unknownScore.hasHistory, false);
  assert.equal(eligible(candidate, unknownScore, 'return_favorite'), false);
  assert.equal(eligible(candidate, oldScore, 'return_favorite'), true);
});

test('album_day refuses a partial-only edition and reports no-full-edition', async () => {
  const candidate = candidateRow(40);
  const { store, commits, rejects } = createFakeStore({ candidates: [candidate] });
  const provider = createFakeProvider(async (item) => ({
    status: 'matched',
    reason: null,
    album: matchedAlbum(item, 'partial'),
  }));
  const engine = makeEngine(store, provider);

  const result = await engine.generate('album_day', { reason: 'scheduled' });

  assert.equal(result.committed, false, 'partial album must not be committed');
  assert.equal(result.kept, true);
  assert.equal(commits.length, 0);
  assert.equal(rejects.length, 1);
  assert.equal(rejects[0].meta.status, 'kept');
  assert.ok(result.errors.includes('album-rejected:no-full-edition:1'));
  // engine.cjs rejects non-full album_day candidates in generateShelf, so the
  // explicit no-full-edition branch in generate() (lines 559-569) is reached
  // only after the earlier empty-shelf branch already returned.
  assert.equal(result.result, 'no-full-edition', 'partial-only album_day should report no-full-edition/kept');
});

test('a scheduled run with no remote matches keeps the previous shelf instead of local-only', async () => {
  const localCandidates = Array.from({ length: 6 }, (_, index) => {
    const artistId = 1 + (index % 3);
    return {
      groupId: 100 + index,
      title: 'Local Album ' + index,
      primaryType: 'Album',
      artistCredit: 'Local Artist ' + artistId,
      artists: [{ id: artistId, name: 'Local Artist ' + artistId }],
      artistIds: [artistId],
      tags: [{ name: 'Symphonic Metal', kind: 'genre' }],
      metadata: false,
      local: true,
      localAlbum: { album: 'Local Album ' + index, artist: 'Local Artist ' + artistId },
    };
  });
  const { store, commits, rejects } = createFakeStore({
    candidates: [candidateRow(10)],
    localCandidates,
    localTracks: [{ id: 'local-one', title: 'One', artist: 'Local', duration: 100, disc: 1, track: 1, available: true }],
    shelf: { shelf: { id: 2, systemKey: 'may_like', active: true }, version: { itemCount: 10 } },
  });
  const provider = createFakeProvider(async () => ({ status: 'catalog-unavailable', reason: 'network', album: null }));
  const profile = {
    ...preferredProfile,
    preferredArtists: [
      { id: 1, name: 'Local Artist 1', score: 100 },
      { id: 2, name: 'Local Artist 2', score: 90 },
      { id: 3, name: 'Local Artist 3', score: 80 },
    ],
  };
  const engine = makeEngine(store, provider, profile);
  const result = await engine.generate('may_like', { reason: 'schedule' });
  assert.equal(result.committed, false);
  assert.equal(result.kept, true);
  assert.ok(['catalog-unavailable', 'below-minimum'].includes(result.result));
  assert.equal(commits.length, 0);
  assert.equal(rejects.length, 1);
});

test('diversity limits a shelf to two albums per artist', async () => {
  const candidates = [101, 102, 103, 104].map((value) => candidateRow(value));
  const { store, commits, rejects } = createFakeStore({ candidates });
  const provider = createFakeProvider(async (item) => ({
    status: 'matched',
    reason: null,
    album: matchedAlbum(item, 'full'),
  }));
  const engine = makeEngine(store, provider);

  const result = await engine.generate('may_like');

  assert.equal(commits.length, 1);
  assert.equal(commits[0].albums.length, 2, 'only two albums by the same artist are kept');
  assert.equal(result.matched, 2);
  assert.equal(result.committed, true);
  assert.equal(rejects.length, 0);
  assert.ok(result.errors.includes('album-rejected:same-artist:2'));
});

test('recent recommendation penalty is applied', () => {
  const context = buildContext(preferredProfile, FIXED_NOW);
  const candidate = normalizeCandidate(candidateRow(50));

  const recent = scoreCandidate(candidate, context, 'may_like', emptySignals(), {
    store: { recentlyRecommended: () => true },
  });
  const fresh = scoreCandidate(candidate, context, 'may_like', emptySignals(), {
    store: { recentlyRecommended: () => false },
  });

  assert.equal(recent.recentRecommendation, true);
  assert.ok(recent.reason.codes.includes('recent-recommendation'));
  assert.equal(fresh.score - recent.score, Math.abs(CONFIG.weights.recentRecommendation));
});

test('a local album candidate is stored as unconfirmed', async () => {
  const localCandidate = {
    groupId: 60,
    mbid: null,
    title: 'Local Album',
    artistCredit: 'Nightwish',
    artists: [{ id: 1, name: 'Nightwish' }],
    artistIds: [1],
    primaryType: 'Album',
    metadata: false,
    local: true,
    localAlbum: { album: 'Local Album', artist: 'Nightwish' },
  };
  const localTracks = [
    { id: 'local-1', title: 'One', artist: 'Nightwish', duration: 200 },
    { id: 'local-2', title: 'Two', artist: 'Nightwish', duration: 210 },
  ];
  const { store, commits } = createFakeStore({ localCandidates: [localCandidate], localTracks });
  const provider = createFakeProvider(async () => {
    throw new Error('provider.match must not run for a local candidate');
  });
  const engine = makeEngine(store, provider);

  const result = await engine.generate('may_like');

  assert.equal(result.committed, true);
  assert.equal(commits.length, 1);
  const album = commits[0].albums[0];
  assert.equal(album.releaseGroupId, 60);
  assert.equal(album.provider, 'local');
  assert.equal(album.availability, 'unconfirmed');
  assert.equal(album.tracks.length, 2);
});

test('provider.match failures are counted as rejection reasons and do not throw', async () => {
  const candidate = candidateRow(70);
  const { store, rejects } = createFakeStore({ candidates: [candidate] });
  const provider = createFakeProvider(async () => ({
    status: 'failed',
    reason: 'network',
    album: null,
  }));
  const engine = makeEngine(store, provider);

  const result = await engine.generate('may_like');

  assert.equal(result.committed, false);
  assert.equal(rejects.length, 1);
  assert.ok(result.errors.includes('album-rejected:network:1'));
});

test('album config exports targets, minimums and limits', () => {
  assert.deepEqual([...SHELF_KEYS], ['album_day', 'may_like', 'new_worlds', 'return_favorite']);
  assert.deepEqual({ ...TARGETS }, { album_day: 1, may_like: 10, new_worlds: 10, return_favorite: 6 });
  assert.deepEqual({ ...MINIMUMS }, { album_day: 1, may_like: 6, new_worlds: 6, return_favorite: 4 });
  assert.deepEqual({ ...MAXIMUMS }, { album_day: 1, may_like: 12, new_worlds: 12, return_favorite: 8 });
  assert.equal(LIMITS.maxCandidates, 240);
  assert.equal(LIMITS.maxPerArtistPerShelf, 2);
  assert.equal(LIMITS.maxPerGenrePerShelf, 4);
  assert.equal(CONFIG.targets.may_like, 10);
  assert.equal(CONFIG.minimums.return_favorite, 4);
  assert.equal(CONFIG.limits.maxShelfItems, 12);
  assert.equal(typeof CONFIG.weights.artistAffinity, 'number');
});
