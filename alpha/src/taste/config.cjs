'use strict';

// Taste Engine 0.1 configuration.
//
// Every value below is part of the module contract in ./README.md. The engine
// never invents a coefficient at runtime: half-lives, signal weights,
// thresholds and Discovery caps live here so they can be reviewed and changed
// in one place. Nothing here depends on Electron, SQLite, the network, an LLM
// or a paid service.

const PROFILE_VERSION = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

// Half-lives (README: "Decay and confidence").
//
// Each signal is multiplied by 0.5 ** (ageDays / halfLifeDays). The ordering is
// deliberate and follows how long the evidence stays meaningful:
//   * explicit 180 d - a deliberate like/dislike is the most durable statement
//     of intent and should survive a whole season of listening;
//   * complete   60 d - one finished listen says something about the current
//     rotation, but tastes move within a couple of months;
//   * replay     45 d - an immediate repeat is stronger evidence than one
//     completion, and it also ages out a little faster because it is tied to a
//     particular moment;
//   * skip       30 d - an early switch is the weakest and most situational
//     signal; a short half-life prevents an old bad first impression from
//     punishing an artist forever.
// `play` has no half-life because it is a neutral observation (see weights).
const halfLives = Object.freeze({
  explicitDays: 180,
  completeDays: 60,
  replayDays: 45,
  skipDays: 30,
});

// Signal weights (README: "Signal interpretation").
//
// The scale is intentionally small so a handful of strong explicit actions can
// be balanced against repeated listening without numeric overshoot:
//   * like/dislike are +/-3. They are the canonical explicit pair.
//   * favorite_add is the event fallback for the same +3 favourite signal.
//     favorite_remove is neutral (0), never -3: removing a favourite is not a
//     dislike. This preserves the README rule "unlike / favorite_remove is
//     neutral; never an automatic dislike".
//   * complete +1, replay +1.5, skip -1.5. A replay is a separate session and
//     may count in addition to the completion that preceded it, but a single
//     event row is still interpreted once.
//   * play is 0. Frequent plays are reported as observations, not as positive
//     preference evidence.
const weights = Object.freeze({
  play: 0,
  complete: 1,
  replay: 1.5,
  skip: -1.5,
  like: 3,
  dislike: -3,
  favorite_add: 3,
  favorite_remove: 0,
});

// Preference thresholds.
//
// A decayed score of 0.5 is reached by a single fresh completion (1.0) or a
// single replay (1.5), so one genuine listen can start shaping the profile.
// The symmetric negative threshold means one fresh skip (-1.5) is already a
// negative artist/genre, while a skip that has decayed below 0.5 is no longer
// treated as a current dislike. Scores are net values: mixed evidence can cancel
// out and disappear from both lists.
const thresholds = Object.freeze({
  preferred: 0.5,
  negative: 0.5,
});

// A skip is confirmed only after this much real listening. Shorter skips and
// seeks are neutral observations, matching playback.cjs.
const skipMinPlayedMs = 3000;

// Confidence saturation (README: "Decay and confidence").
//
// confidence = evidence / (evidence + 2), where evidence is accumulated
// absolute decayed weight. It is a documented saturating measure, not a
// probability. With 2 units of evidence confidence is 0.5; with 6 it is 0.75.
const confidenceSaturation = 2;

// New-interest window (README: "Profile shape" -> newInterests).
//
// A positive entity is "new" when its first positive signal is at most 30 days
// old. Thirty days is the same order as the completion half-life: after roughly
// one half-life the profile has already seen enough subsequent behaviour to
// treat the interest as established rather than new.
const newInterestDays = 30;

// Sufficiency tiers (README: "Profile shape" -> sufficiency).
//
// Events alone are not enough because plays are neutral. A tier therefore
// requires both a minimum number of observed events and a minimum number of
// scoring signals (explicit or behavioural):
//   * emerging - about one listening session (20 events, 3 signals);
//   * usable   - a few listening sessions (50 events, 10 signals);
//   * strong   - sustained use (200 events, 40 signals).
// The engine reports `sufficient: true` from `emerging` upwards. Discovery may
// still choose to show a gentler explanation for emerging profiles, but it is
// the first tier where reranking is allowed by the contract.
const sufficiency = Object.freeze({
  emerging: Object.freeze({ minEvents: 20, minSignals: 3 }),
  usable: Object.freeze({ minEvents: 50, minSignals: 10 }),
  strong: Object.freeze({ minEvents: 200, minSignals: 40 }),
});

// Discovery re-ranking caps (README: "Discovery re-ranking").
//
// These caps keep one artist, genre or tag from taking over a recommendation
// list while still letting a clear preference move candidates up:
//   * artistAffinityCap 2.5 - no single known artist can dominate more than the
//     equivalent of one strong explicit like after decay;
//   * tagAffinityCap 2 - genre and tag affinity share one bounded budget;
//   * noveltyBonus 0.9 - a new artist gets a small, fixed advantage that can be
//     outweighed by a real positive artist but not by a negative one;
//   * repeatArtistPenalty 0.5 - each already-placed candidate by the same artist
//     costs 0.5, so favourite loops fall down the list;
//   * maxPerArtist 2 - at most two tracks by one artist are selected into the
//     ranked prefix; remaining tracks are kept but appended after the prefix;
//   * negativeArtistPenalty 2.5 - a negative artist is demoted by at most this
//     amount, enough to sit below a new artist (0.9);
//   * recordingDislikePenalty 2 - an explicitly disliked recording is demoted
//     even when its artist is otherwise unknown or neutral.
const discovery = Object.freeze({
  artistAffinityCap: 2.5,
  tagAffinityCap: 2,
  noveltyBonus: 0.9,
  repeatArtistPenalty: 0.5,
  maxPerArtist: 2,
  negativeArtistPenalty: 2.5,
  recordingDislikePenalty: 2,
});

// Bounded output helpers.
//
// Frequent recordings are shown to the listener and are not preference
// evidence. Keeping the list bounded avoids turning a profile export into a
// playback log; the full graph remains the source of truth for history.
const limits = Object.freeze({
  frequentRecordings: 100,
});

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const CONFIG = deepFreeze({
  profileVersion: PROFILE_VERSION,
  dayMs: DAY_MS,
  halfLives,
  weights,
  thresholds,
  skipMinPlayedMs,
  confidenceSaturation,
  newInterestDays,
  sufficiency,
  discovery,
  limits,
});

module.exports = {
  PROFILE_VERSION,
  DAY_MS,
  CONFIG,
  // Alias kept for callers that prefer the lower-case module name.
  config: CONFIG,
};
