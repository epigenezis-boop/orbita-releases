# Taste Engine 0.1 — module contract

This directory owns the local, explainable model of the listener's preferences.
It runs only in the Electron main process, uses the Music Graph and never sends
listening history to a remote service. No LLM or paid API is involved.

## Boundaries

| File | Responsibility |
| --- | --- |
| `config.cjs` | Documented weights, half-lives, thresholds and Discovery caps. |
| `engine.cjs` | Pure aggregation of graph snapshots into a profile and optional Discovery re-ranking. |

The Music Graph facade supplies a snapshot through `loadData()`. The engine does
not open SQLite itself, so it can be tested with fixtures and called without
blocking playback. When a `revision()` callback is supplied, the computed profile
is cached until the graph revision changes; settings refreshes and repeated
Discovery calls reuse it.

```js
const { createTasteEngine } = require('./engine.cjs');
const taste = createTasteEngine({ loadData: () => graph.tasteData() });
const profile = taste.profile();          // full, includes MBIDs for Discovery
const uiProfile = taste.sanitizedProfile(); // no internal ids, paths or history rows
const ranked = taste.rank(candidates, profile);
```

## Snapshot contract (`graph.tasteData()`)

```js
{
  events: [{
    id, type, recording_id, created_at, played_ms, duration_ms, provider, detail
  }],
  ratings: [{ entity_type, entity_id, source, value, updated_at }],
  recordings: [{ id, title, mbid, duration_ms }],          // referenced recordings only
  artists: [{ id, name, mbid }],                          // referenced artists only
  recordingArtists: [{ recording_id, artist_id }],
  recordingTags: [{ recording_id, name, kind }],          // kind: genre | tag
  artistTags: [{ artist_id, name, kind }],
  counts: {
    events, ratings, recordings, artists, tags,
    linkedEvents, unlinkedEvents, localEvents, zvukEvents
  }
}
```

Events are bounded by the store defaults (the 50 000 most recent within 730
days); ratings are not truncated. All ids stay inside the main process. The
`limits` section in `config.cjs` controls only the size of the visible profile lists.

## Signal interpretation

| Signal | Meaning | Score |
| --- | --- | --- |
| `play` | Listening started | Neutral observation, `0` |
| `complete` | Genuine listened completion | Positive behavioral |
| `replay` | A separate repeat listen | Additional positive behavioral |
| `skip` | Confirmed early switch after the minimum listened threshold | Negative behavioral |
| `like` / `favorite_add` | Explicit positive, unless a rating already represents it | Strong positive |
| `dislike` | Explicit negative | Strong negative |
| `unlike` / `favorite_remove` | Rating removed | Neutral; never an automatic dislike |

Ratings are canonical explicit state. An explicit `like` event and its rating are
counted once, not twice. A `play` never becomes positive by itself. A complete
listen and a replay are distinct sessions and may both count, but one event is
never interpreted through two rows.

## Decay and confidence

Recent signals matter more. Every signal weight is multiplied by
`0.5 ** (ageDays / halfLifeDays)`. Explicit ratings have the longest half-life,
skips the shortest, so a bad early impression does not punish an artist forever.
The values and rationale are in `config.cjs`.

Preference confidence is a documented saturating measure of accumulated evidence:
`evidence / (evidence + confidenceSaturation)`. It is not a probability and is
not presented as one. Preferred and negative lists keep their evidence and
confidence.

## Profile shape

Full profile:

```js
{
  profileVersion: 1,
  generatedAt,
  sufficient,
  sufficiency: 'insufficient' | 'emerging' | 'usable' | 'strong',
  data: {
    totalEvents, byType, linked, unlinked, local, zvuk,
    ratings: { like, dislike }, recordings, artists, tags,
    firstEventAt, lastEventAt
  },
  preferredArtists: [{ id, mbid, name, score, confidence, evidence, explicit, behavioral, firstSeenAt, lastSeenAt }],
  preferredGenres: [{ name, score, confidence, evidence }],
  preferredTags: [{ name, score, confidence, evidence }],
  negativeArtists: [{ id, mbid, name, score, confidence, evidence }],
  negativeGenres: [{ name, score, confidence, evidence }],
  negativeTags: [{ name, score, confidence, evidence }],
  frequentRecordings: [{ id, mbid, title, artist, plays, completions, skips, lastPlayedAt }],
  newInterests: [{ type: 'artist' | 'genre' | 'tag', name, score, confidence, firstSeenAt }],
  explicit: { positives, negatives, evidence },
  behavioral: { positives, negatives, evidence },
  neutral: { plays, linkedObservations, unlinkedObservations },
  lastUpdated
}
```

`sanitizedProfile()` removes `id`/`mbid` fields and raw events. It is the only
shape allowed across the settings IPC boundary.

## Discovery re-ranking

`rank(candidates, profile)` is used only when the listener explicitly enables
"Учитывать мой вкус". It:

- adds positive affinity for known preferred artists, with a capped contribution;
- adds genre/tag affinity from the graph;
- gives a bounded novelty bonus to artists with no profile evidence, so new
  discoveries remain possible;
- penalizes negative artists and explicitly disliked recordings;
- penalizes repeated artists already placed, limiting endless favourite loops;
- keeps the original ListenBrainz order as the stable tie-break;
- returns explanations per candidate (`code`, `weight`) and a summary with
  `known`/`discoveries`/`negative` counts.

With insufficient data the candidates are returned unchanged. With the option
disabled, Discovery output remains exactly the Alpha.1/Alpha.2 result.

Allowed reason codes: `artist_positive`, `artist_negative`, `genre_affinity`,
`tag_affinity`, `new_artist`, `known_artist`, `repeat_artist`,
`recording_disliked`, `profile_insufficient`.
