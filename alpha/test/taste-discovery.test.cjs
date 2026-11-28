'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createProviders } = require('../src/discovery/providers.cjs');
const { Discovery } = require('../src/discovery/service.cjs');

const epica = '21985b14-1b0d-44fe-b357-310b29bba510';
const nightwish = '00a9f935-ba93-4fc8-a33a-993abe9c936b';
const recordingId = '55fda018-552c-4616-aced-2b4f7065e4a7';
const releaseId = '76d7a3b7-cf35-409f-9eb5-36d42fcae28b';
const groupId = 'c32724fe-9b96-3e3a-b687-fc76b1bcbe25';
const crownless = {
  id: recordingId, title: 'Crownless', length: 269000,
  'artist-credit': [{ name: 'Nightwish', artist: { id: nightwish, name: 'Nightwish' } }],
  releases: [{ id: releaseId, title: 'Wishmaster', date: '2000',
    'release-group': { id: groupId, title: 'Wishmaster', 'primary-type': 'Album' } }],
};
const storage = {
  readVotes: () => ({}), vote() {}, readToken: () => null,
  credentialInfo: () => ({ configured: false, secure: true }),
};
const providers = () => createProviders(async (href) => {
  const url = new URL(href);
  if (url.pathname.endsWith('/artist')) return Response.json({ artists: [{ id: epica, name: 'Epica' }] });
  if (url.pathname.includes('/lb-radio/artist/')) {
    return Response.json({ [nightwish]: [{ recording_mbid: recordingId, similar_artist_name: 'Nightwish' }] });
  }
  return Response.json(crownless);
});
const searchZvuk = async () => [];

function make(taste) {
  return new Discovery({
    providers: providers(), storage, connected: () => false, progress() {}, searchZvuk, taste,
  });
}

test('Alpha.1 report shape and export stay unchanged when taste is disabled', async () => {
  const discovery = make({
    profile: () => { throw new Error('taste must not be read'); },
    rank: () => { throw new Error('taste must not rank'); },
  });
  const [{ options }] = await discovery.identify(['Epica']);
  const report = await discovery.recommend([options[0].id], 'medium', 10);
  assert.equal(report.taste, undefined);
  assert.equal(report.candidates[0].taste, undefined);
  const exported = discovery.exportReport();
  assert.equal(exported.taste, undefined);
  assert.equal(exported.candidates[0].taste, undefined);
  assert.equal(exported.candidates.length, 1);
});

test('taste re-ranking is opt-in, explained and exportable without internal ids', async () => {
  let rankedWith = null;
  const discovery = make({
    profile: () => ({ sufficient: true, preferredArtists: [{ mbid: nightwish, name: 'Nightwish' }] }),
    rank: (candidates, profile) => {
      rankedWith = { count: candidates.length, profile };
      return {
        summary: { enabled: true, sufficient: true, known: 1, discoveries: 0, negative: 0, profileEvents: 12 },
        candidates: candidates.map((candidate, index) => ({ ...candidate,
          taste: { score: 3 - index, familiarity: 'known', negative: false,
            reasons: [{ code: 'artist_positive', weight: 2.5 }] } })),
      };
    },
  });
  const [{ options }] = await discovery.identify(['Epica']);
  const report = await discovery.recommend([options[0].id], 'medium', 10, { taste: true });
  assert.equal(rankedWith.count, 1);
  assert.deepEqual(report.taste, { enabled: true, sufficient: true, known: 1, discoveries: 0, negative: 0, profileEvents: 12 });
  assert.equal(report.candidates[0].taste.reasons[0].code, 'artist_positive');
  const exported = discovery.exportReport();
  assert.deepEqual(exported.taste, report.taste);
  assert.equal(exported.candidates[0].taste.familiarity, 'known');
  const serialized = JSON.stringify({ taste: exported.taste, candidateTaste: exported.candidates[0].taste });
  assert.equal(serialized.includes(nightwish), false, 'taste export must not leak artist MBIDs');
  assert.equal(serialized.includes('user_event'), false);
});

test('insufficient or broken taste never changes recommendations', async () => {
  const insufficient = make({
    profile: () => ({ sufficient: false }),
    rank: (candidates) => ({ candidates, summary: { enabled: true, sufficient: false, known: 0, discoveries: 0, negative: 0, profileEvents: 2 } }),
  });
  const [{ options }] = await insufficient.identify(['Epica']);
  const first = await insufficient.recommend([options[0].id], 'medium', 10, { taste: true });
  assert.equal(first.candidates.length, 1);
  assert.equal(first.candidates[0].taste, undefined);
  assert.ok(first.notices.includes('taste:insufficient'));

  const broken = make({
    profile: () => { throw new Error('broken'); },
    rank: () => { throw new Error('broken'); },
  });
  await broken.identify(['Epica']);
  const second = await broken.recommend([options[0].id], 'medium', 10, { taste: true });
  assert.equal(second.candidates.length, 1);
  assert.ok(second.notices.includes('taste:unavailable'));

  const unavailable = make(null);
  await unavailable.identify(['Epica']);
  const third = await unavailable.recommend([options[0].id], 'medium', 10, { taste: true });
  assert.equal(third.candidates.length, 1);
  assert.ok(third.notices.includes('taste:unavailable'));
});
