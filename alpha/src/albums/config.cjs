'use strict';

// Album Discovery 0.1 configuration. This is the single reviewable source of
// ranking weights, target sizes and network bounds. Values are product rules,
// not probabilities; the UI never shows coefficients.

const SHELF_KEYS = Object.freeze(['album_day', 'may_like', 'new_worlds', 'return_favorite']);

const TARGETS = Object.freeze({
  album_day: 1,
  may_like: 10,
  new_worlds: 10,
  return_favorite: 6,
});

const MINIMUMS = Object.freeze({
  album_day: 1,
  may_like: 6,
  new_worlds: 6,
  return_favorite: 4,
});

const MAXIMUMS = Object.freeze({
  album_day: 1,
  may_like: 12,
  new_worlds: 12,
  return_favorite: 8,
});

const REFRESH_MINUTES = Object.freeze({
  album_day: 24 * 60,
  may_like: 24 * 60,
  new_worlds: 7 * 24 * 60,
  return_favorite: 24 * 60,
});

// Ranking contributions. Positive evidence is normalized to 0..1 before a
// weight is applied; negative preferences subtract. Popularity is deliberately
// absent: it is not a taste signal.
const WEIGHTS = Object.freeze({
  artistAffinity: 34,
  genreAffinity: 20,
  tagAffinity: 10,
  recordingRating: 16,
  albumCompletion: 14,
  albumReplay: 8,
  familiarity: 6,
  novelty: 12,
  fullEdition: 12,
  partialEdition: -10,
  unconfirmedEdition: -2,
  negativeArtist: -40,
  negativeGenre: -18,
  negativeRecording: -20,
  recentRecommendation: -45,
  sameArtistPenalty: -12,
  sameGenrePenalty: -5,
  returnGap: 12,
  localOnly: -6,
});

// Bounded work per generation. Network requests are serialized by the existing
// providers and capped here so a thin or offline catalog never loops.
const LIMITS = Object.freeze({
  maxCandidates: 240,
  maxGroupsPerArtist: 12,
  maxArtistLookups: 8,
  maxGroupEnrichments: 32,
  maxReleaseLookups: 32,
  maxCatalogAlbums: 120,
  maxCatalogPages: 48,
  maxRadioSeeds: 3,
  maxRadioArtists: 6,
  maxShelfItems: 12,
  maxPerArtistPerShelf: 2,
  maxPerGenrePerShelf: 4,
  maxErrors: 20,
});

const NOVELTY = Object.freeze({
  albumDayRecentDays: 14,
  newArtistWindowDays: 90,
  returnGapDays: 30,
  recentRecommendationDays: 21,
});

// Album completion is measured from real listened tracks, not from reaching the
// last track. A session counts as complete when at least this share of edition
// tracks was genuinely completed, and at least two tracks were heard.
const COMPLETION = Object.freeze({
  trackShare: 0.7,
  minTracks: 2,
  partialMinPlayedMs: 30_000,
});

const EDITION = Object.freeze({
  labels: Object.freeze({
    original: 'Оригинальное издание',
    remaster: 'Ремастер',
    deluxe: 'Deluxe',
    expanded: 'Расширенное издание',
    live: 'Концертное издание',
    acoustic: 'Акустическое издание',
    compilation: 'Сборник',
    anniversary: 'Юбилейное издание',
    single: 'Сингл',
    ep: 'EP',
  }),
  primaryTypes: Object.freeze(['Album', 'EP', 'Single']),
});

function mergeConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    shelfKeys: SHELF_KEYS,
    targets: { ...TARGETS, ...(source.targets || {}) },
    minimums: { ...MINIMUMS, ...(source.minimums || {}) },
    maximums: { ...MAXIMUMS, ...(source.maximums || {}) },
    refreshMinutes: { ...REFRESH_MINUTES, ...(source.refreshMinutes || {}) },
    weights: { ...WEIGHTS, ...(source.weights || {}) },
    limits: { ...LIMITS, ...(source.limits || {}) },
    novelty: { ...NOVELTY, ...(source.novelty || {}) },
    completion: { ...COMPLETION, ...(source.completion || {}) },
    edition: { ...EDITION, ...(source.edition || {}) },
  };
}

const CONFIG = mergeConfig();

module.exports = {
  SHELF_KEYS,
  TARGETS,
  MINIMUMS,
  MAXIMUMS,
  REFRESH_MINUTES,
  WEIGHTS,
  LIMITS,
  NOVELTY,
  COMPLETION,
  EDITION,
  CONFIG,
  mergeConfig,
};
