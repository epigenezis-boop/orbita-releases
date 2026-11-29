# Alpha.4.1 quality contract (agents)

Binding interfaces for the parallel Alpha.4.1 work. Base commit `b034871`.
Do not change architecture, schema v4 tables, stable Orbita, or files outside
your ownership.

## Shared user-facing rules

- Playlists stay local to Orbita. Zvuk is catalog/covers/streams only.
- Never store a stream URL, token, cookie or absolute path.
- Never lower match confidence, never pick a random/review edition, never
  overwrite a manual mapping, never invent artist/track data.
- Generation never starts playback and never mutates the queue.
- One generation per playlist at a time; cancellation leaves the current
  version intact.

## Preferences (lead-owned store/service)

`store.preferences()` returns `{ mixNovelty: 0..100, minItems: 1..200 }`
(default `50`, `10`). `store.setMixNovelty(n)`, `store.setMinItems(n)`.
`playlistService.update(id, { reason, signal, onProgress })` passes
`preferences` and `onProgress` into `engine.generate()`.

`onProgress({ stage, ... })` stages used by the UI:
`pool`, `select`, `resolve`, `commit`, `done` (plus `start`, emitted by the
service). Payload may include `candidates`, `matched`, `target`.

## Engine (Quality Agent)

`generate(idOrKey, { reason, signal, preferences, onProgress })`:

1. Compute `preferences` with defaults `{mixNovelty:50,minItems:10}` when absent.
2. Resolve batches before requesting the next one. Stop at the playable target,
   the 300-candidate or 10-batch limit, or a five-minute deadline. The endless
   mix uses shorter budgets. Vary artist groups, Radio modes and thematic tags.
   Deduplicate before metadata lookup and keep temporary failures distinct.
3. Targets: `mix_day` 50, `around_favorite` 30, `new_horizons` 30,
   `weekly_discoveries` 30. The three thematic playlists accept 20–30. After
   resolving a batch that reaches 20, do not request another batch.
4. Minimum: if a previous version exists and the new playable count is below
   `max(minItems, ceil(previousPlayableCount * 0.5))`, do NOT commit; keep the
   previous version and return `{ result:'failed', errors:[...,'below-minimum'] }`.
   On a first run a partial version is allowed when at least one item is
   playable.
5. Novelty for `mix_day`: `mixNovelty` is the target share of unfamiliar
   recordings (0 = familiar, 50 = mixed, 100 = new). Classify every selected
   item and append exactly one code to `item.reason.codes`:
   `novelty-familiar`, `novelty-known-artist`, `novelty-new-artist`,
   `novelty-unknown`. Try to hit the target; if impossible, keep the best real
   mix and report the actual ratio through the codes. Never fabricate status.
   Other rules keep their own novelty policies.
6. Source mix: `mix_day` must use the local library as a real familiar source
   (not only an emergency fallback), while Discovery/Zvuk supplies new music.
7. Cross-playlist diversity: read other playlists' current versions from the
   store and avoid reusing the same recordings everywhere. Small overlap is
   acceptable when the pool is thin; do not let all four playlists become the
   same list in a different order.
8. Local library is a weak interest signal, not a confirmed preference. Use the
   canonical Taste state (`profile()` / graph ratings); do not add a second
   interpretation of likes.
9. Report progress at `pool`, `select`, `resolve`, `commit`; support
   cancellation via the signal and never commit on abort.

## Provider (Matching Agent)

Keep only playable confidences (`identifier`, `metadata`, `confirmed`).

- First reuse an already confirmed Zvuk mapping for the recording:
  `graph.findProviderMappings(recordingMbid,'zvuk')` -> `tracksZvuk([providerId])`
  -> build the item with the mapping confidence. Never guess metadata.
- Otherwise search with a bounded set of query variants: exact
  `title + artist`, normalized title/artist (case, punctuation, diacritics,
  `feat.`/`ft.` removal), and artist alias only when MusicBrainz supplied it.
  Deduplicate requests and cache them through the existing cache helpers.
- Classify every rejection in `match.reasons`/returned diagnostics as one of:
  `not-found`, `ambiguous`, `title-mismatch`, `artist-mismatch`,
  `duration-mismatch`, `edition-mismatch`, `insufficient-metadata`, `network`.
  Never report a rejection as "not in catalog" unless search returned nothing.
- Remaster/deluxe/live/acoustic: only accept a version when the matcher
  confirms it; never silently substitute an edition. Manual/confirmed mappings
  are read-only.
- `tracksZvuk(ids)` may fetch up to 100 known track ids; failures are soft.

## UI (UI Agent)

- Cards: cover, name, short musical description, item count, update date,
  play, shuffle, context menu. Whole card opens the playlist. No `Умный`,
  `Готова`, profile status, version number, category, repeated counts, eyebrow
  or long lead text. Equal card heights.
- Open playlist header: back, name, count, Play, Shuffle, Refresh, context menu.
  Version history lives in the context menu. No badges/version/status.
- Rows: keep the existing Classic row component (number, cover, title, artist
  under the title, album, duration, like, queue, menu). Do not print reason
  text, confidence or match data in rows. Reason is available from the menu.
- Diagnostics belong to settings, not the main view.
- Generation: subscribe `window.desktop.onPlaylistProgress?.(fn)`, show a
  compact progress/cancel control for the active playlist, call
  `playlist-cancel` (id). Repeated refresh must not start a parallel run.
- Novelty: for `mix_day` show a 0–100 slider plus the actual familiar/new ratio
  when available. IPC: `playlist-novelty-get` -> `{mixNovelty,minItems}`,
  `playlist-novelty-set` -> same. Do not add badges per card/row.
- Artist links only when `track.artists[i].id` is a non-empty string; strings
  from legacy snapshots must render as plain names (already handled in
  `renderer.js`).

## Diagnostics (Diagnostics Agent)

`playlists-diagnostics` (settings window) returns:

```js
{ available, auto, preferences:{mixNovelty,minItems},
  playlists:[{ id, systemKey, name, type, status, personalization, active,
    version:{version,createdAt,itemCount,status,source}|null,
    items, playable, providers:{zvuk,local},
    novelty:{familiar,knownArtist,newArtist,unknown,total},
    lastRun:{startedAt,finishedAt,reason,result,candidates,matched,errors},
    runs:[...10] }] }
```

Render a compact «Подборки» card in Music Base settings: per-playlist version,
items/playable, match percentage, personalization, novelty ratio, last run and
rejection/error reasons. No controls that duplicate the main view except
optionally the minimum size and novelty values as read-only diagnostics.
