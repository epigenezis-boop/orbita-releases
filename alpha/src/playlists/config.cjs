'use strict';

// Playlist Engine 0.1 configuration.
//
// The playlist engine is a pure, local module. It never talks to Electron,
// SQLite, the network or Zvuk directly: the caller supplies the playlist store,
// Taste profile, Music Graph snapshot, Discovery service, provider resolver and
// local library. Every tunable value used by the generator lives here so the
// module contract in ./README.md has one reviewable source of truth.

const TASTE_VERSION = 1;

// Discovery Radio only accepts these values (see discovery/service.cjs). The
// product contract asks for 25-30 candidates, so 30 is the only valid request
// that satisfies both boundaries.
const RECOMMEND_COUNT = 30;

const RULE_KEYS = Object.freeze([
  'mix_day',
  'around_favorite',
  'new_horizons',
  'weekly_discoveries',
]);

// Per-type rules. Seeds and candidate filters are implemented in engine.cjs;
// these values only describe counts and refresh behaviour.
const RULES = Object.freeze({
  mix_day: Object.freeze({
    key: 'mix_day',
    name: 'Микс дня',
    description: 'Сбалансированный микс знакомого и нового',
    category: 'daily',
    refreshMinutes: 24 * 60,
    mode: 'easy',
    maxPerArtist: 2,
    minArtists: 3,
    relaxBelow: 0,
    recommendCount: RECOMMEND_COUNT,
  }),
  around_favorite: Object.freeze({
    key: 'around_favorite',
    name: 'Вокруг любимого',
    description: 'Новая музыка рядом с любимыми исполнителями',
    category: 'daily',
    refreshMinutes: 24 * 60,
    mode: 'medium',
    maxPerArtist: 2,
    minArtists: 3,
    relaxBelow: 0,
    recommendCount: RECOMMEND_COUNT,
  }),
  new_horizons: Object.freeze({
    key: 'new_horizons',
    name: 'Новые горизонты',
    description: 'Незнакомые исполнители с близким вкусом',
    category: 'daily',
    refreshMinutes: 24 * 60,
    mode: 'hard',
    maxPerArtist: 2,
    minArtists: 3,
    relaxBelow: 10,
    recommendCount: RECOMMEND_COUNT,
  }),
  weekly_discoveries: Object.freeze({
    key: 'weekly_discoveries',
    name: 'Открытия недели',
    description: 'Новые находки без повторов прошлых выпусков',
    category: 'weekly',
    refreshMinutes: 7 * 24 * 60,
    mode: 'medium',
    maxPerArtist: 2,
    minArtists: 3,
    relaxBelow: 10,
    recommendCount: RECOMMEND_COUNT,
  }),
});

// Definitions handed to store.ensureSystemPlaylists. Both snake_case (schema)
// and camelCase are present so a store implementation can use either spelling
// without inventing a second definition format.
const SYSTEM_PLAYLISTS = Object.freeze(RULE_KEYS.map((key) => {
  const rule = RULES[key];
  return Object.freeze({
    systemKey: key,
    system_key: key,
    key,
    engine: key,
    name: rule.name,
    description: rule.description,
    type: 'smart',
    category: rule.category,
    refresh_minutes: rule.refreshMinutes,
    refreshMinutes: rule.refreshMinutes,
    auto: 1,
    active: 1,
  });
}));

const DEFAULTS = {
  tasteVersion: TASTE_VERSION,
  candidateCount: RECOMMEND_COUNT,
  seeds: {
    max: 4,
    min: 1,
  },
  limits: {
    maxCandidates: RECOMMEND_COUNT,
    maxLocalTracks: RECOMMEND_COUNT,
    maxErrors: 20,
  },
  rules: RULES,
};

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

// Callers may pass a partial config. Arrays and plain objects are merged one
// level deep so a custom rule does not erase the other documented defaults.
function mergeConfig(input) {
  const source = input && typeof input === 'object' ? input : {};
  const rules = {};
  for (const key of RULE_KEYS) {
    rules[key] = {
      ...RULES[key],
      ...(source.rules && typeof source.rules[key] === 'object' ? source.rules[key] : {}),
    };
  }
  return {
    ...DEFAULTS,
    ...source,
    seeds: { ...DEFAULTS.seeds, ...(source.seeds || {}) },
    limits: { ...DEFAULTS.limits, ...(source.limits || {}) },
    rules,
  };
}

const CONFIG = deepFreeze(mergeConfig(DEFAULTS));

module.exports = {
  TASTE_VERSION,
  RECOMMEND_COUNT,
  RULE_KEYS,
  RULES,
  SYSTEM_PLAYLISTS,
  // Alias used by callers that expect a definition list name.
  SYSTEM_PLAYLIST_DEFINITIONS: SYSTEM_PLAYLISTS,
  // Alias used by main/IPC code.
  PLAYLIST_TYPES: RULE_KEYS,
  DEFAULTS: CONFIG,
  CONFIG,
  mergeConfig,
};
