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

const THEMES = [
  [
    "day_energy",
    "Энергия дня",
    "Динамичная музыка с опорой на твой вкус"
  ],
  [
    "deep_dive",
    "Глубокое погружение",
    "Атмосферная и эмоциональная музыка"
  ],
  [
    "retro_future",
    "Ретро-футуризм",
    "Synthwave и близкая электроника"
  ]
];

const RULE_KEYS = Object.freeze([
  'mix_day',
  'around_favorite',
  'new_horizons',
  'weekly_discoveries',
  ...THEMES.map(([key]) => key),
]);

// Goals, not licences to add random music. The adaptive pool stops as soon as
// the selected pool can fill the target; a thin catalog stays honestly smaller.
const TARGETS = Object.freeze({
  mix_day: 50,
  around_favorite: 30,
  new_horizons: 30,
  weekly_discoveries: 30,
  ...Object.fromEntries(THEMES.map(([key]) => [key, 30])),
});

// Discovery only accepts 10/20/30 candidates per request. One call therefore
// cannot fill mix_day, so the engine may call again with different seeds/modes.
// The budget is hard: at most `maxCalls` requests and `maxCandidates` unique
// candidates for one bounded generation run.
const POOL = Object.freeze({
  maxCalls: 4,
  candidateCount: RECOMMEND_COUNT,
  maxCandidates: RECOMMEND_COUNT * 4,
  seedsPerCall: 4,
  modes: Object.freeze(['easy', 'medium', 'hard']),
  // Real catalogs reject a large share of Discovery candidates. Collect enough
  // candidates for roughly four times the target (hard-capped by maxCandidates)
  // so shortfall rounds have material, and let resolution retry unused views in
  // a hard-bounded number of rounds.
  collectMultiplier: 4,
  maxSelectionRounds: 4,
});

// Exactly one novelty code is appended to every mix_day item. `mixLocalShare`
// is the maximum share of the mix reserved for the local library as a real
// familiar source; it is only taken from the familiar part of the novelty mix.
const NOVELTY = Object.freeze({
  codes: Object.freeze([
    'novelty-familiar',
    'novelty-known-artist',
    'novelty-new-artist',
    'novelty-unknown',
  ]),
  mixLocalShare: 0.3,
});

// Per-type rules. Seeds and candidate filters are implemented in engine.cjs;
// these values only describe counts and refresh behaviour.
const RULES = Object.freeze({
  ...Object.fromEntries(THEMES.map(([key, name, description]) => [key, Object.freeze({
    key, name, description, category: 'daily', refreshMinutes: 24 * 60,
    mode: 'medium', maxPerArtist: 2, target: TARGETS[key], recommendCount: RECOMMEND_COUNT,
  })])),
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
    target: TARGETS.mix_day,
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
    target: TARGETS.around_favorite,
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
    target: TARGETS.new_horizons,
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
    target: TARGETS.weekly_discoveries,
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
  targets: TARGETS,
  pool: POOL,
  novelty: NOVELTY,
  seeds: {
    max: 4,
    min: 1,
  },
  limits: {
    // Per Discovery response. The adaptive pool may collect several responses,
    // bounded separately by pool.maxCandidates.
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
    targets: { ...DEFAULTS.targets, ...(source.targets || {}) },
    pool: { ...DEFAULTS.pool, ...(source.pool || {}) },
    novelty: { ...DEFAULTS.novelty, ...(source.novelty || {}) },
    rules,
  };
}

const CONFIG = deepFreeze(mergeConfig(DEFAULTS));

module.exports = {
  TASTE_VERSION,
  RECOMMEND_COUNT,
  TARGETS,
  POOL,
  NOVELTY,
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
