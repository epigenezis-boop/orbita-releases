'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPlaylistProvider, sanitizeTrack, REJECTION_REASONS } = require('../src/playlists/provider.cjs');

const recordingId = '55fda018-552c-4616-aced-2b4f7065e4a7';
const secondRecordingId = '0b6ad0ba-2ef2-4d1f-9dee-0ca2f1d5c7cc';
const secret = 'private-token-value';
const localCover = 'volna-media://cover/' + 'a'.repeat(64);

const metadata = (id = recordingId) => ({
  id,
  title: 'Crownless',
  artistCredit: 'Nightwish',
  artists: [{ id: '00a9f935-ba93-4fc8-a33a-993abe9c936b', credit: 'Nightwish' }],
  durationMs: 269000,
  isrcs: ['FISFS0000087'],
  releases: [{ id: '76d7a3b7-cf35-409f-9eb5-36d42fcae28b', title: 'Wishmaster' }],
  releaseGroups: [{ id: 'c32724fe-9b96-3e3a-b687-fc76b1bcbe25', title: 'Wishmaster' }],
});

function catalogTrack(id, changes = {}) {
  return {
    id,
    title: 'Crownless',
    artist: 'Nightwish',
    album: 'Wishmaster',
    albumId: '5',
    artists: [{ id: '7', title: 'Nightwish' }],
    duration: 270,
    ...changes,
  };
}

const candidate = (overrides = {}) => ({
  id: recordingId,
  artistId: '00a9f935-ba93-4fc8-a33a-993abe9c936b',
  artistName: 'Nightwish',
  recording: metadata(),
  ...overrides,
});

const matched = (track, confidence = 'identifier') => ({
  status: 'matched',
  choice: { track, reasons: confidence === 'identifier' ? ['recording-mbid'] : ['artist', 'title', 'album', 'duration'], confidence, score: 200 },
  options: [],
});

function privateKeys(value) {
  const serialized = JSON.stringify(value);
  for (const key of ['url', 'stream', 'streamUrl', 'token', 'path', 'filePath', 'fileName', 'folder', 'headers', 'cookie']) {
    assert.equal(serialized.includes('"' + key + '"'), false, 'leaked key ' + key);
  }
  for (const text of [secret, 'C:/Music/private.mp3', 'private.mp3']) {
    assert.equal(serialized.includes(text), false, 'leaked value ' + text);
  }
}

test('matched identifier and metadata candidates are playable; review and not-found never choose an option', async () => {
  let searches = 0;
  const automatic = [];
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { searches++; return [catalogTrack('41')]; },
    graph: {
      async findRecordingByMbid(id) { return id === recordingId ? { id: 42 } : { id: 43 }; },
      async recordAutomaticMapping(...args) { automatic.push(args); return true; },
    },
  });

  const identifier = await provider.resolveDiscovery(candidate({ match: matched(catalogTrack('83')) }));
  assert.equal(identifier.provider, 'zvuk');
  assert.equal(identifier.providerTrackId, '83');
  assert.equal(identifier.providerParentId, '5');
  assert.equal(identifier.recordingId, 42);
  assert.equal(identifier.confidence, 'identifier');
  assert.equal(identifier.availability, 'playable');
  assert.equal(identifier.track.source, 'zvuk');
  assert.deepEqual(Object.keys(identifier.track).sort(), [
    'album', 'albumId', 'artist', 'artists', 'cover', 'duration', 'id', 'source', 'title',
  ]);

  const metadataMatch = await provider.resolveDiscovery(candidate({
    id: secondRecordingId,
    match: matched(catalogTrack('84'), 'metadata'),
  }));
  assert.equal(metadataMatch.confidence, 'metadata');
  assert.equal(metadataMatch.recordingId, 43);
  assert.equal(metadataMatch.availability, 'playable');

  assert.equal(searches, 0, 'a report match must not trigger a duplicate Zvuk request');
  assert.equal(automatic.length, 2);
  assert.equal(automatic[0][0], recordingId);
  assert.equal(automatic[0][1].source, 'zvuk');
  assert.equal(automatic[0][2], 'identifier');

  const review = await provider.resolveDiscovery(candidate({
    match: { status: 'review', choice: null, options: [{ track: catalogTrack('83'), confidence: 'review' }] },
  }));
  assert.equal(review, null);
  assert.equal(searches, 0);

  const notFound = await provider.resolveDiscovery(candidate({
    match: { status: 'not-found', choice: null, options: [] },
  }));
  assert.equal(notFound, null);
  assert.equal(searches, 0);

  // Even a malformed "matched" candidate must not accept a random review option.
  const reviewChoice = await provider.resolveDiscovery(candidate({ match: matched(catalogTrack('83'), 'review') }));
  assert.equal(reviewChoice, null);
});

test('an unanswered catalog is retried only when connected, and graph absence leaves recordingId null', async () => {
  let searches = 0;
  const offline = createPlaylistProvider({
    connected: false,
    searchZvuk: async () => { searches++; return [catalogTrack('83')]; },
  });
  assert.equal(await offline.resolveDiscovery(candidate({ match: { status: 'connect-zvuk', options: [] } })), null);
  assert.equal(searches, 0);

  const online = createPlaylistProvider({
    connected: () => true,
    searchZvuk: async () => { searches++; return [catalogTrack('83')]; },
  });
  const resolved = await online.resolveDiscovery(candidate({ match: { status: 'connect-zvuk', options: [] } }));
  assert.equal(resolved.providerTrackId, '83');
  assert.equal(resolved.recordingId, null);
  assert.equal(searches, 1);

  const failing = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { throw new Error('zvuk:unavailable'); },
  });
  assert.equal(await failing.resolveDiscovery(candidate({ match: undefined })), null);
});

test('a manual confirmed mapping is never forced or replaced by the automatic path', async () => {
  const automatic = [];
  const provider = createPlaylistProvider({
    connected: true,
    graph: {
      findProviderMapping(providerName, providerId) {
        assert.equal(providerName, 'zvuk');
        assert.equal(providerId, '83');
        return { entity_id: 9, confidence: 'confirmed', provider_parent_id: '5' };
      },
      async findRecordingByMbid() { return 9; },
      async recordAutomaticMapping(...args) {
        automatic.push(args);
        // Simulates mapProvider refusing to move a stronger manual mapping.
        return false;
      },
    },
  });

  const item = await provider.resolveDiscovery(candidate({ match: matched(catalogTrack('83'), 'metadata') }));
  assert.equal(item.recordingId, 9);
  assert.equal(item.availability, 'playable');
  assert.equal(automatic.length, 1);
  assert.equal(automatic[0].length, 3, 'only recording mbid, track and confidence are passed');
  assert.equal(automatic[0][2], 'metadata');
  assert.equal(automatic[0].some((value) => value && typeof value === 'object' && 'force' in value), false);
});

test('local tracks resolve through the local graph mapping without leaking paths or file names', async () => {
  const lookups = [];
  const provider = createPlaylistProvider({
    graph: {
      async findProviderMapping(providerName, providerId) {
        lookups.push([providerName, providerId]);
        return providerId === 'local-abc' ? { entity_id: 11, confidence: 'confirmed' } : null;
      },
    },
  });
  const localTrack = {
    id: 'local-abc',
    source: 'local',
    title: 'Crownless',
    artist: 'Nightwish',
    album: 'Wishmaster',
    duration: 269,
    cover: localCover,
    path: 'C:/Music/private.mp3',
    fileName: 'private.mp3',
    folder: 'C:/Music',
    url: 'https://cdn.example.test/stream?token=' + secret,
  };

  const item = await provider.resolveLocal(localTrack);
  assert.equal(item.provider, 'local');
  assert.equal(item.providerTrackId, 'local-abc');
  assert.equal(item.providerParentId, '');
  assert.equal(item.recordingId, 11);
  assert.equal(item.confidence, 'local');
  assert.equal(item.availability, 'playable');
  assert.equal(item.track.source, 'local');
  assert.equal(item.track.albumId, '');
  assert.equal(item.track.cover, localCover);
  assert.deepEqual(item.track.artists, [{ id: '', title: 'Nightwish' }]);
  privateKeys(item);

  assert.equal(await provider.resolveLocal({ ...localTrack, id: 'local-missing' }), null);
  assert.equal(await provider.resolveLocal({ ...localTrack, id: 'local-' }), null);
  assert.equal(await provider.resolveLocal({ ...localTrack, source: 'zvuk' }), null);
  assert.deepEqual(lookups, [['local', 'local-abc'], ['local', 'local-missing']]);
});

test('current-track resolution sanitizes Zvuk and local display data and ignores streams', () => {
  const provider = createPlaylistProvider({
    graph: {
      findProviderMapping(providerName, providerId) {
        if (providerName === 'zvuk' && providerId === '83') {
          return { entity_id: 5, provider_parent_id: '77', confidence: 'metadata' };
        }
        return null;
      },
    },
  });

  const zvuk = provider.resolveCurrentTrack({
    id: '83',
    source: 'zvuk',
    title: 'Crownless',
    artist: 'Nightwish',
    album: 'Wishmaster',
    albumId: '5',
    duration: 269,
    cover: 'https://cdn.example.test/cover.jpg',
    artists: [{ id: '7', title: 'Nightwish', url: 'https://evil.test/artist' }],
    url: 'https://cdn.example.test/stream?token=' + secret,
    stream: 'https://cdn.example.test/stream',
    token: secret,
    path: 'C:/Music/private.mp3',
    fileName: 'private.mp3',
  });
  assert.equal(zvuk.provider, 'zvuk');
  assert.equal(zvuk.providerTrackId, '83');
  assert.equal(zvuk.providerParentId, '5');
  assert.equal(zvuk.recordingId, 5);
  assert.equal(zvuk.confidence, 'metadata');
  assert.equal(zvuk.availability, 'playable');
  assert.equal(zvuk.track.cover, 'https://cdn.example.test/cover.jpg');
  assert.deepEqual(zvuk.track.artists, [{ id: '7', title: 'Nightwish' }]);
  privateKeys(zvuk);

  const local = provider.resolveCurrentTrack({
    id: 'local-xyz',
    title: 'Local song',
    artist: 'Local artist',
    duration: 12,
    cover: localCover,
    path: 'C:/Music/private.mp3',
    fileName: 'private.mp3',
    folder: 'C:/Music',
  });
  assert.equal(local.provider, 'local');
  assert.equal(local.recordingId, null);
  assert.equal(local.confidence, 'local');
  assert.equal(local.track.albumId, '');
  assert.deepEqual(local.track.artists, [{ id: '', title: 'Local artist' }]);
  privateKeys(local);

  assert.equal(provider.resolveCurrentTrack({ id: 'nodigits', source: 'zvuk', title: 'X' }), null);
  assert.equal(provider.resolveCurrentTrack({ id: 'local-', source: 'local', title: 'X' }), null);
  assert.equal(provider.resolveCurrentTrack({ source: 'other', id: '83' }), null);
});

test('searches are serialized and queued work honours cancellation without starting more requests', async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const provider = createPlaylistProvider({
    connected: true,
    concurrency: 1,
    searchZvuk: async () => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return [catalogTrack('83')];
    },
  });

  const results = await Promise.all([
    provider.resolveDiscovery(candidate({ id: recordingId, match: undefined })),
    provider.resolveDiscovery(candidate({ id: secondRecordingId, match: undefined })),
    provider.resolveDiscovery(candidate({ id: recordingId, match: { status: 'catalog-unavailable', options: [] } })),
    provider.resolveDiscovery(candidate({ id: secondRecordingId, match: { status: 'connect-zvuk', options: [] } })),
  ]);
  assert.equal(calls, 4);
  assert.equal(maxActive, 1);
  assert.ok(results.every((item) => item?.providerTrackId === '83'));

  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  let cancelledCalls = 0;
  const controller = new AbortController();
  const cancellable = createPlaylistProvider({
    connected: true,
    concurrency: 1,
    searchZvuk: (_query, signal) => {
      cancelledCalls++;
      startedResolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const first = cancellable.resolveDiscovery(candidate({ id: recordingId, match: undefined }), { signal: controller.signal });
  const second = cancellable.resolveDiscovery(candidate({ id: secondRecordingId, match: undefined }), { signal: controller.signal });
  await started;
  controller.abort(new Error('cancelled'));
  await assert.rejects(first, /cancelled/);
  await assert.rejects(second, /cancelled/);
  assert.equal(cancelledCalls, 1);
});

test('the optional search cache is preferred and written without exposing credentials', async () => {
  const scopes = [];
  const writes = [];
  let searches = 0;
  const provider = createPlaylistProvider({
    connected: true,
    catalogScope: () => 'account-1',
    cache: {
      getSearch(scope, query) {
        scopes.push([scope, query]);
        return [catalogTrack('99')];
      },
      putSearch(scope, query, results) { writes.push([scope, query, results]); },
    },
    searchZvuk: async () => { searches++; return []; },
  });

  const item = await provider.resolveDiscovery(candidate({ match: undefined }));
  assert.equal(item.providerTrackId, '99');
  assert.equal(searches, 0);
  assert.equal(writes.length, 0);
  assert.equal(scopes[0][0], 'account-1');
  assert.equal(scopes[0][1], 'Crownless Nightwish');

  const miss = createPlaylistProvider({
    connected: true,
    catalogScope: () => 'account-1',
    cache: {
      getSearch: () => null,
      putSearch(scope, query, results) { writes.push([scope, query, results]); },
    },
    searchZvuk: async () => { searches++; return [catalogTrack('100')]; },
  });
  const resolved = await miss.resolveDiscovery(candidate({ match: undefined }));
  assert.equal(resolved.providerTrackId, '100');
  assert.equal(searches, 1);
  assert.deepEqual(writes, [['account-1', 'Crownless Nightwish', [catalogTrack('100')]]]);
});

test('a recording created by automatic mapping is linked into the playlist item', async () => {
  let created = false;
  const provider = createPlaylistProvider({
    graph: {
      async findRecordingByMbid() { return created ? 77 : null; },
      async recordAutomaticMapping() { created = true; return true; },
    },
    connected: true,
  });
  const item = await provider.resolveDiscovery(candidate({ match: matched(catalogTrack('83')) }));
  assert.ok(item);
  assert.equal(item.recordingId, 77);
  assert.equal(created, true);
});

test('the exported sanitizer keeps only display fields and safe artwork', () => {
  const track = sanitizeTrack({
    id: '83',
    source: 'zvuk',
    title: 'Crownless',
    artist: 'Nightwish',
    album: 'Wishmaster',
    albumId: '5',
    duration: 270,
    cover: 'https://cdn.example.test/cover.jpg',
    artists: [
      { id: '7', title: 'Nightwish', path: 'C:/Music/private.mp3', token: secret },
      { id: '7', title: 'Nightwish' },
    ],
    url: 'https://cdn.example.test/stream?token=' + secret,
    streamUrl: 'https://cdn.example.test/stream',
    path: 'C:/Music/private.mp3',
    fileName: 'private.mp3',
    folder: 'C:/Music',
    nested: { token: secret, url: 'https://evil.test' },
  }, 'zvuk');

  assert.deepEqual(Object.keys(track).sort(), [
    'album', 'albumId', 'artist', 'artists', 'cover', 'duration', 'id', 'source', 'title',
  ]);
  assert.deepEqual(track.artists, [{ id: '7', title: 'Nightwish' }]);
  privateKeys(track);

  assert.equal(sanitizeTrack({ id: '83', cover: 'http://insecure.test/a.jpg' }, 'zvuk').cover, '');
  assert.equal(sanitizeTrack({ id: '83', cover: 'data:image/jpeg;base64,AAAA' }, 'zvuk').cover, '');
  assert.equal(sanitizeTrack({ id: '83', cover: 'file:///C:/cover.jpg' }, 'zvuk').cover, '');
  assert.equal(sanitizeTrack({ id: '83', cover: localCover }, 'zvuk').cover, localCover);
  assert.equal(sanitizeTrack({ id: '83', source: 'other' }, 'other'), null);
  assert.equal(sanitizeTrack({ id: 'nodigits' }, 'local'), null);
});

let recordingSequence = 0;
function nextMbid() {
  recordingSequence += 1;
  return 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(recordingSequence).padStart(12, '0');
}

test('a stored Zvuk mapping is reused before any search, skips unresolved ids and stays read-only', async () => {
  const searches = [];
  const fetches = [];
  const automatic = [];
  const mappingCalls = [];
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async (query) => { searches.push(query); return []; },
    tracksZvuk: async (ids) => {
      fetches.push([...ids]);
      const leaky = {
        url: 'https://cdn.example.test/stream?token=' + secret,
        path: 'C:/Music/private.mp3',
        fileName: 'private.mp3',
        folder: 'C:/Music',
        token: secret,
      };
      if (ids.includes('84')) return [catalogTrack('84', leaky)];
      return [catalogTrack('83', leaky)];
    },
    graph: {
      async findProviderMappings(id, providerName) {
        mappingCalls.push([id, providerName]);
        if (id === recordingId) {
          return [
            // An id the catalog cannot resolve must be skipped, not guessed.
            { providerId: '999', providerParentId: '7', confidence: 'confirmed' },
            { providerId: '83', providerParentId: '5', confidence: 'metadata' },
          ];
        }
        return [{ providerId: '84', providerParentId: '6', confidence: 'confirmed' }];
      },
      async findRecordingByMbid(id) { return id === recordingId ? { id: 42 } : { id: 43 }; },
      async recordAutomaticMapping(...args) { automatic.push(args); return true; },
    },
  });

  const unresolved = await provider.resolveDiscovery(candidate());
  assert.ok(unresolved);
  assert.equal(unresolved.provider, 'zvuk');
  assert.equal(unresolved.providerTrackId, '83');
  assert.equal(unresolved.providerParentId, '5');
  assert.equal(unresolved.confidence, 'metadata');
  assert.equal(unresolved.recordingId, 42);
  assert.deepEqual(fetches, [['999', '83']]);
  privateKeys(unresolved);

  // A report match also reuses the stored mapping before trusting its choice.
  const matchedCandidate = await provider.resolveDiscovery(candidate({
    id: secondRecordingId,
    match: matched(catalogTrack('84')),
  }));
  assert.equal(matchedCandidate.providerTrackId, '84');
  assert.equal(matchedCandidate.providerParentId, '6');
  assert.equal(matchedCandidate.confidence, 'confirmed');
  assert.equal(matchedCandidate.recordingId, 43);

  assert.deepEqual(mappingCalls, [
    [recordingId, 'zvuk'],
    [secondRecordingId, 'zvuk'],
  ]);
  assert.deepEqual(searches, [], 'mapping reuse must not call Zvuk search');
  assert.deepEqual(automatic, [], 'an existing mapping must not be rewritten');
});

test('a failed mapping fetch falls back to the report choice or to bounded search', async () => {
  let searches = 0;
  let automatic = 0;
  const provider = createPlaylistProvider({
    connected: true,
    tracksZvuk: async () => { throw new Error('zvuk:unavailable'); },
    searchZvuk: async () => { searches++; return [catalogTrack('85')]; },
    graph: {
      findProviderMappings() { return [{ providerId: '83', confidence: 'confirmed' }]; },
      findRecordingByMbid() { return { id: 50 }; },
      recordAutomaticMapping() { automatic++; return true; },
    },
  });

  const fromChoice = await provider.resolveDiscovery(candidate({ match: matched(catalogTrack('84')) }));
  assert.equal(fromChoice.providerTrackId, '84');
  assert.equal(searches, 0, 'the report choice still avoids an extra search');
  assert.equal(automatic, 1);

  const fromSearch = await provider.resolveDiscovery(candidate({ id: secondRecordingId }));
  assert.equal(fromSearch.providerTrackId, '85');
  assert.equal(searches, 1);
});

test('fallback search uses at most three deduplicated query variants', async () => {
  const queries = [];
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async (query) => { queries.push(query); return []; },
  });

  const featId = nextMbid();
  const feat = {
    ...metadata(featId),
    title: 'Crownless (feat. Guest)',
    artistCredit: 'Nightwish & Friends',
    artists: [{ id: '00a9f935-ba93-4fc8-a33a-993abe9c936b', credit: 'Nightwish & Friends' }],
  };
  assert.equal(await provider.resolveDiscovery({ id: featId, recording: feat }), null);
  assert.deepEqual(queries, [
    'Crownless (feat. Guest) Nightwish & Friends',
    'crownless nightwish and friends',
    'crownless nightwish and friends wishmaster',
  ]);
  assert.equal(new Set(queries).size, queries.length);
  assert.equal(provider.lastRejection(featId), 'not-found');

  queries.length = 0;
  const simpleId = nextMbid();
  assert.equal(await provider.resolveDiscovery({ id: simpleId, recording: metadata(simpleId) }), null);
  // The normalized exact query collapses into the exact query; only the album
  // variant remains distinct.
  assert.deepEqual(queries, [
    'Crownless Nightwish',
    'crownless nightwish wishmaster',
  ]);
});

test('every rejection is classified with the diagnostic vocabulary', async () => {
  assert.deepEqual(REJECTION_REASONS, [
    'not-found', 'ambiguous', 'title-mismatch', 'artist-mismatch',
    'duration-mismatch', 'edition-mismatch', 'insufficient-metadata', 'network',
  ]);

  async function classify(search, overrides = {}) {
    const id = nextMbid();
    const searches = [];
    const provider = createPlaylistProvider({
      connected: true,
      searchZvuk: async (query, signal) => {
        searches.push(query);
        return search(query, signal);
      },
    });
    const result = await provider.resolveDiscovery({
      id,
      recording: { ...metadata(id), ...overrides },
    });
    assert.equal(result, null);
    return { reason: provider.lastRejection(id), searches };
  }

  assert.equal((await classify(async () => [])).reason, 'not-found');
  assert.equal((await classify(async () => [catalogTrack('1'), catalogTrack('2')])).reason, 'ambiguous');
  assert.equal((await classify(async () => [catalogTrack('3', { title: 'Ghost Love Score' })])).reason, 'title-mismatch');
  assert.equal((await classify(async () => [catalogTrack('4', {
    artist: 'Other Artist',
    artists: [{ id: '9', title: 'Other Artist' }],
  })])).reason, 'artist-mismatch');
  assert.equal((await classify(async () => [catalogTrack('5', { duration: 500 })])).reason, 'duration-mismatch');
  assert.equal((await classify(async () => [catalogTrack('6', { title: 'Crownless (Live)' })])).reason, 'edition-mismatch');
  assert.equal((await classify(async () => [catalogTrack('7', { title: 'Crownless (Deluxe Edition)' })])).reason, 'edition-mismatch');

  const insufficient = await classify(async () => [], { artistCredit: '', artists: [] });
  assert.equal(insufficient.reason, 'insufficient-metadata');
  assert.deepEqual(insufficient.searches, [], 'missing metadata must not waste a catalog request');

  assert.equal((await classify(async () => { throw new Error('zvuk:unavailable'); })).reason, 'network');
});

test('review without a mapping and not-found stay final: no catalog search', async () => {
  const calls = { mappings: 0, tracks: 0, searches: 0, automatic: 0 };
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { calls.searches++; return []; },
    tracksZvuk: async () => { calls.tracks++; return []; },
    graph: {
      findProviderMappings() { calls.mappings++; return []; },
      findRecordingByMbid() { return { id: 1 }; },
      recordAutomaticMapping() { calls.automatic++; return true; },
    },
  });

  const review = await provider.resolveDiscovery(candidate({
    match: { status: 'review', choice: null, options: [{ track: catalogTrack('83'), confidence: 'review' }] },
  }));
  assert.equal(review, null);
  assert.equal(provider.lastRejection(recordingId), 'ambiguous');
  assert.deepEqual(calls, { mappings: 1, tracks: 0, searches: 0, automatic: 0 });

  const notFound = await provider.resolveDiscovery(candidate({
    id: secondRecordingId,
    match: { status: 'not-found', choice: null, options: [] },
  }));
  assert.equal(notFound, null);
  assert.equal(provider.lastRejection(secondRecordingId), 'not-found');
  // not-found is final and does not even read mappings.
  assert.deepEqual(calls, { mappings: 1, tracks: 0, searches: 0, automatic: 0 });

  // A malformed matched answer that only carries a review option is never chosen.
  let malformedSearches = 0;
  const noGraph = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { malformedSearches++; return [catalogTrack('83')]; },
  });
  const malformed = await noGraph.resolveDiscovery(candidate({ match: matched(catalogTrack('83'), 'review') }));
  assert.equal(malformed, null);
  assert.equal(noGraph.lastRejection(recordingId), 'ambiguous');
  assert.equal(malformedSearches, 0);
});

test('a review answer reuses a confirmed mapping without searching', async () => {
  let searches = 0;
  let fetches = 0;
  let automatic = 0;
  let mappingReads = 0;
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { searches++; return []; },
    tracksZvuk: async (ids) => { fetches++; return ids.map((id) => catalogTrack(id)); },
    graph: {
      findProviderMappings() {
        mappingReads++;
        return [{ providerId: '83', providerParentId: '5', confidence: 'confirmed' }];
      },
      findRecordingByMbid() { return { id: 77 }; },
      recordAutomaticMapping() { automatic++; return false; },
    },
  });

  const item = await provider.resolveDiscovery(candidate({
    match: { status: 'review', choice: null, options: [{ track: catalogTrack('84'), confidence: 'review' }] },
  }));
  assert.ok(item);
  assert.equal(item.providerTrackId, '83');
  assert.equal(item.providerParentId, '5');
  assert.equal(item.confidence, 'confirmed');
  assert.equal(item.recordingId, 77);
  assert.equal(provider.lastRejection(recordingId), null);
  assert.equal(searches, 0);
  assert.equal(fetches, 1);
  assert.equal(automatic, 0, 'mapping reuse stays read-only');
  assert.equal(mappingReads, 1);

  // not-found does not consult the mapping at all.
  const notFound = await provider.resolveDiscovery(candidate({
    id: secondRecordingId,
    match: { status: 'not-found', choice: null, options: [] },
  }));
  assert.equal(notFound, null);
  assert.equal(provider.lastRejection(secondRecordingId), 'not-found');
  assert.equal(mappingReads, 1);
  assert.equal(fetches, 1);
});

test('catalog track lookups are cached per provider with display fields only', async () => {
  let fetches = 0;
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { throw new Error('search must not run'); },
    tracksZvuk: async () => {
      fetches++;
      return [catalogTrack('83', {
        url: 'https://cdn.example.test/stream?token=' + secret,
        streamUrl: 'https://cdn.example.test/stream',
        path: 'C:/Music/private.mp3',
        fileName: 'private.mp3',
        folder: 'C:/Music',
        token: secret,
      })];
    },
    graph: {
      findProviderMappings() { return [{ providerId: '83', confidence: 'metadata' }]; },
      findRecordingByMbid() { return { id: 42 }; },
    },
  });

  const first = await provider.resolveDiscovery(candidate());
  const second = await provider.resolveDiscovery(candidate());
  privateKeys(first);
  privateKeys(second);
  assert.deepEqual(second.track, first.track);
  assert.equal(fetches, 1, 'repeat reuse must hit the per-provider track cache');
});

test('the per-provider track cache is bounded and evicts the oldest entry', async () => {
  let fetches = 0;
  const byRecording = new Map();
  for (let index = 1; index <= 501; index++) byRecording.set(nextMbid(), String(index));
  const provider = createPlaylistProvider({
    tracksZvuk: async (ids) => {
      fetches++;
      return ids.map((id) => catalogTrack(id));
    },
    graph: {
      findProviderMappings(id) { return [{ providerId: byRecording.get(id), confidence: 'confirmed' }]; },
      findRecordingByMbid(id) { return { id: Number(byRecording.get(id)) || null }; },
    },
  });

  for (const id of byRecording.keys()) {
    const item = await provider.resolveDiscovery({ id, recording: metadata(id) });
    assert.ok(item);
  }
  assert.equal(fetches, 501);

  const oldest = byRecording.keys().next().value;
  const refetched = await provider.resolveDiscovery({ id: oldest, recording: metadata(oldest) });
  assert.ok(refetched);
  assert.equal(fetches, 502, 'the oldest id was evicted at the 500-entry bound');
});

test('a reused confirmed mapping is read-only even when a matched report disagrees', async () => {
  const mapping = { providerId: '83', providerParentId: '5', confidence: 'confirmed' };
  const automatic = [];
  const provider = createPlaylistProvider({
    connected: true,
    searchZvuk: async () => { throw new Error('search must not run'); },
    tracksZvuk: async (ids) => {
      assert.deepEqual(ids, ['83']);
      return [catalogTrack('83')];
    },
    graph: {
      findProviderMappings() { return [mapping]; },
      findRecordingByMbid() { return { id: 9 }; },
      recordAutomaticMapping(...args) { automatic.push(args); return false; },
    },
  });

  const item = await provider.resolveDiscovery(candidate({ match: matched(catalogTrack('84')) }));
  assert.equal(item.providerTrackId, '83');
  assert.equal(item.confidence, 'confirmed');
  assert.equal(item.recordingId, 9);
  assert.deepEqual(automatic, []);
  assert.deepEqual(mapping, { providerId: '83', providerParentId: '5', confidence: 'confirmed' });
});

test('cancellation interrupts an in-flight mapping fetch', async () => {
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  let calls = 0;
  const controller = new AbortController();
  const provider = createPlaylistProvider({
    graph: { findProviderMappings() { return [{ providerId: '83', confidence: 'confirmed' }]; } },
    tracksZvuk: () => {
      calls++;
      startedResolve();
      return new Promise(() => {});
    },
  });

  const pending = provider.resolveDiscovery(candidate(), { signal: controller.signal });
  await started;
  controller.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/);
  assert.equal(calls, 1);
});
