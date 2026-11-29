# Album Discovery 0.1 — module contract

This directory owns local album shelves, album favorites and album listening
analytics. Zvuk is only a catalog, cover and stream provider: no remote album
collection is read or modified, and no stream URL, token, cookie or filesystem
path is stored. MusicBrainz supplies release-group/release metadata through the
existing read-only Discovery provider. Generation runs in the Electron main
process, is bounded by `config.cjs` and never touches the audio engine or the
current queue.

## Files

| File | Responsibility |
| --- | --- |
| `config.cjs` | Documented weights, shelf targets, refresh intervals, network bounds, edition labels and the completion threshold. |
| `model.cjs` | Pure helpers: edition classification, MusicBrainz release-group/release parsing, Zvuk comparison, availability and rejection codes. |
| `store.cjs` | Schema v5 repository for shelves, immutable versions, items, runs, sessions, favorites, album signals and diagnostics. |
| `provider.cjs` | MusicBrainz enrichment and bounded Zvuk artist/discography/album resolution; persists only confirmed mappings. |
| `engine.cjs` | Candidate collection, scoring, per-category eligibility, diversity and version commit/keep decisions. |
| `service.cjs` | Application facade: serial generation, cancellation, progress, detail resolution, favorites, ratings, sessions and diagnostics. |
| `../albums-ui.js` | Classic shelf and album page; builds the album queue from one edition, owns presentation only. |
| `../albums.css` | Styles for shelf rows, cards, album page, notices and responsive layout. |

There is no `index.cjs`: `src/main.cjs` wires `createAlbumStore`,
`createAlbumProvider`, `createAlbumEngine` and `createAlbumService`, reuses the
serial `createPlaylistScheduler` for due checks and exposes IPC. `src/graph/`
attaches the store as `musicGraph.albums`.

## Schema v5

Migration `5` (`src/graph/schema.cjs`) adds album metadata columns and the album
tables. A release group is the album as a **work**, a release is one concrete
**edition**, and a `release_track` is a **position on that edition**. Distinct
editions are separate `release` rows and are never merged into one track list;
they are linked to the same group only by confirmed metadata
(`has_release`). Consequently two editions of one album can be scored,
matched and played independently.

```sql
-- added to release_group
artist_credit, disambiguation, cover,
metadata_source, metadata_updated_at

-- added to release
track_count, medium_count, total_duration_ms,
edition, release_type, metadata_source, metadata_updated_at

-- added to release_track
artist_credit, track_total, medium_total

CREATE TABLE album_favorite (
  release_group_id INTEGER PRIMARY KEY REFERENCES release_group(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE TABLE album_shelf (
  id INTEGER PRIMARY KEY,
  system_key TEXT UNIQUE,             -- album_day/may_like/new_worlds/return_favorite
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  refresh_minutes INTEGER,
  auto INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  current_version INTEGER,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE album_shelf_version (
  id INTEGER PRIMARY KEY,
  shelf_id INTEGER NOT NULL REFERENCES album_shelf(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  item_count INTEGER NOT NULL DEFAULT 0,
  full_count INTEGER NOT NULL DEFAULT 0,
  partial_count INTEGER NOT NULL DEFAULT 0,
  unconfirmed_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  error TEXT,
  UNIQUE(shelf_id, version)
);

CREATE TABLE album_shelf_item (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES album_shelf_version(id) ON DELETE CASCADE,
  release_group_id INTEGER REFERENCES release_group(id) ON DELETE SET NULL,
  release_id INTEGER REFERENCES release(id) ON DELETE SET NULL,
  position INTEGER NOT NULL,
  album_json TEXT NOT NULL DEFAULT 'null',
  score_json TEXT NOT NULL DEFAULT '{}',
  reason_json TEXT NOT NULL DEFAULT '{}',
  availability TEXT NOT NULL DEFAULT 'unavailable',
  UNIQUE(version_id, position)
);
CREATE INDEX album_shelf_item_group ON album_shelf_item(release_group_id);

CREATE TABLE album_run (
  id INTEGER PRIMARY KEY,
  shelf_id INTEGER NOT NULL REFERENCES album_shelf(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL, finished_at TEXT,
  reason TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL,
  candidates INTEGER NOT NULL DEFAULT 0,
  matched INTEGER NOT NULL DEFAULT 0,
  full_count INTEGER NOT NULL DEFAULT 0,
  partial_count INTEGER NOT NULL DEFAULT 0,
  unconfirmed_count INTEGER NOT NULL DEFAULT 0,
  errors TEXT NOT NULL DEFAULT '[]',
  version_id INTEGER REFERENCES album_shelf_version(id) ON DELETE SET NULL
);

CREATE TABLE album_session (
  id INTEGER PRIMARY KEY,
  release_group_id INTEGER NOT NULL REFERENCES release_group(id) ON DELETE CASCADE,
  release_id INTEGER REFERENCES release(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  track_total INTEGER NOT NULL DEFAULT 0,
  completed_tracks INTEGER NOT NULL DEFAULT 0,
  listened_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  detail TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE album_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
```

Every generation writes a new immutable `album_shelf_version` plus its items and
moves `album_shelf.current_version`; an older snapshot is never rewritten.
A generation that produces nothing playable records an `album_run` with
`version_id = NULL` and keeps the previous version.

## Store API (`createAlbumStore(database, repository)`)

```js
ensureSystemShelves()
list() / shelf(key, version?) / history(key, limit) / runs(shelfId, limit)
dueShelves(at) / isDue(shelfId, at) / settings() / setAuto(enabled)
commit(shelfKey, albums, {source, scores, reasons, reason}) / reject(shelfKey, meta)
rememberArtist/Recording/ReleaseGroup/Release/ReleaseTrack(value)
candidateGroups(limit) / candidateGroup(groupId) / albumDetail(groupId)
releasesForGroup(groupId) / releaseTracks(releaseId) / groupArtists / groupTags
groupsFromRatings(value, limit) / groupsForRecordingIds(ids) / groupSignals(groupId)
localAlbums(limit) / localAlbumTracks(album, artist) / localAlbumCandidates(limit)
findMapping / mappingsFor / mapProvider / linkGroupArtist / linkGroupRelease / tagGroup
recentRecommendations(days, limit) / recentlyRecommended(groupId, days)
favorites() / isFavorite(groupId) / setFavorite(groupId, liked)
recordEvent(type, groupId, detail) / openSession / updateSession
albumStats() / diagnostics()
```

Album input is sanitized before storage: text is clipped, `cover` must be an
`https:` URL, `provider` is `'zvuk'` or `'local'`, availability is
`full|partial|unconfirmed|unavailable`, tracks are capped at 200 and items at
60. Track shape:

```js
{ id, title, artist, artists: [{id, title}], duration, recordingId,
  disc, track, trackTotal }
```

`album_json` is display data only; no absolute path, token or stream URL is
accepted. `duePlaylists` is a compatibility alias so the playlist scheduler can
drive shelves.

## Shelves

| key | name | target | min | max | refresh |
| --- | --- | --- | --- | --- | --- |
| `album_day` | Альбом дня | 1 | 1 | 1 | 24 h |
| `may_like` | Альбомы, которые могут понравиться | 10 | 6 | 12 | 24 h |
| `new_worlds` | Новые музыкальные миры | 10 | 6 | 12 | 7 d |
| `return_favorite` | Возвращение к любимому | 6 | 4 | 8 | 24 h |

The target is the normal result size; `max` is the hard upper bound. For
scheduled runs, a result below `min` does not replace an existing version that
is already at or above `min`. Manual refresh may commit a shorter shelf. Album
Day additionally requires at least one `full` edition and never accepts a local
album.

## Sources

`engine.collectCandidates()` merges deduplicated groups from:

- **Taste artists** — preferred artist MBIDs from the Taste profile, each
  resolved through MusicBrainz artist release groups (`taste-artist`).
- **Positive ratings** — recordings rated `+1`, mapped to their release groups
  (`positive-rating`).
- **History** — release groups containing the profile's frequent recordings
  (`history`).
- **ListenBrainz Radio** — a bounded number of preferred artists seeds return
  similar artist MBIDs which are then resolved like discographies (`radio`).
  Radio is a discovery source, not the whole catalog.
- **Music graph** — groups already known from Discovery, playlists or earlier
  runs (`graph`).
- **Discographies** — MusicBrainz artist release groups for discovery; the Zvuk
  artist discography is used when matching a concrete edition.
- **Zvuk track favorites** — favorites recorded in the graph as `favorite_add`
  events and recording ratings. Album favorites are Orbita-only and the Zvuk
  collection API is not called.

All four recommendation shelves are streaming-only: every committed album must
be matched to a Zvuk release and local albums never enter the candidate pool.
Local listening history, ratings and local artist names may still inform Taste
Engine and seed discovery. If the Taste profile, ListenBrainz or Zvuk is
unavailable, the remaining sources are used and the error is recorded; the
engine does not fail the whole shelf because one optional source is missing. The
Music Graph itself is required: without it the album service is not initialized.

## Scoring

Weights, bounds and thresholds live only in `config.cjs`. Positive evidence is
normalized to 0..1 before a weight is applied. The applied coefficients are:
artist affinity 34, genre affinity 20, tag affinity 10, recording rating 16,
album completion 14, familiarity 6, novelty 12, full edition +12,
partial edition −10, unconfirmed edition −2, negative artist −40, negative
genre −18, negative recording −20, recent recommendation −45, return gap 12,
local album −6. Category-specific constants (known artist, new-worlds and
may-like adjustments, the Album Day balance around novelty 0.45, the return
favorite history floor) are inline in `engine.cjs` next to their conditions.

Principles:

- **Popularity is not a taste signal.** Popularity is not collected, stored or
  weighted anywhere. Ranking uses the listener's own evidence only.
- **One highly rated track is not enough.** Likes saturate at three tracks
  (each contributes at most a third of the rating weight); album-level history
  and real completions carry the rest. A single rating never becomes a taste
  proof.
- **Familiarity** is capped: plays/8 plus half of the completion score. It
  rewards known material without letting play count dominate.
- **Novelty** is intentional, not random. For new worlds a new artist scores
  1.0, a known artist without history 0.35, everything else 0.1; Album Day
  prefers a balanced point instead of an endless favourite loop.
- **Return gap** grows from 30 to 210 days and is used by
  «Возвращение к любимому»; an album without any history is ineligible there.
- **Recent-recommendation penalty** −45 applies when the group appeared in any
  shelf version within 21 days (14 days for Album Day), so shelves do not
  repeat themselves daily.
- **Negative evidence** subtracts; negative artists above 0.6 affinity are
  excluded before matching.

## Diversity and eligibility

- At most 2 albums per artist and 4 per genre in one shelf
  (`maxPerArtistPerShelf`, `maxPerGenrePerShelf`).
- Groups already present in another shelf's current version are excluded by the
  service, so the four shelves do not become rotations of one list.
- A bounded shortlist is scored and sorted; ties break on title for stable
  output.
- Eligible candidates: May like needs artist/genre/tag affinity or a known
  artist; New worlds needs a new artist or no affinity at all; Return favorite
  needs history and a valid gap; Album Day accepts any remaining candidate but
  rejects partial editions during resolution.
- Unmatched, ambiguous or unavailable candidates are rejected with a code and
  never placed in the playable shelf. Rejection codes: `network`, `metadata`,
  `not-found`, `artist`, `title`, `edition`, `track-list`, `ambiguous`,
  `unavailable`, plus generation-level `no-full-edition`, `same-artist`,
  `same-genre`.

Generation results are `updated`, `kept`, `below-minimum`, `no-candidates`,
`no-full-edition`, `cancelled` or `failed`. An empty result never replaces a
good version.

## Bounded network budget and caching

`provider.budget()` is created once per generation; the bounded network steps
consume it:

| Counter | Limit |
| --- | --- |
| artist release-group lookups | 8 |
| groups per artist (candidates kept) | 12 |
| release-group enrichments | 32 |
| release-detail lookups | 32 |
| Zvuk catalog albums fetched | 120 |
| Zvuk discography pages fetched | 48 |
| Radio seeds / returned similar artists | 3 / 6 |
| candidates from the graph | 240 |
| recorded errors | 20 |

MusicBrainz responses are cached for 14 days and Zvuk responses for 6 hours;
provider memory caches hold at most 256 keys and also use the graph's scoped
external cache (`catalogScope`, e.g. the account) so another account does not
reuse results. Album detail is cached in the service for 5 minutes. The Zvuk
discography reads at most twelve pages / 120 albums (`maxCatalogAlbums`), so a
deep catalogue can still reach older studio albums. No unbounded search or retry
loop exists.

## Zvuk matching

`model.compareAlbum()` compares a MusicBrainz edition with a Zvuk album, never
by title alone:

| Evidence | Score |
| --- | --- |
| same artist | +40 |
| title (exact or containment) | +30 |
| year within 1 / 3 | +18 / +6 |
| compatible edition | +14 |
| track list ≥ 90% / ≥ 65% / < 40% | +35 / +18 / −25 |
| track count equal / ±1 | +12 / +4 |

Artist and title are mandatory; a non-original edition also requires a
compatible edition or the candidate is sent to review. `matched` requires a
≥90% track list and score ≥100 (or artist+title+score ≥85 when no track list was
available). Availability is then derived as:

- `full` — at least 98% of the edition's tracks matched a Zvuk track id;
- `partial` — some tracks matched, the rest are unavailable;
- `unconfirmed` — no track comparison was possible;
- `unavailable` — the album was not found or no Zvuk track id exists.

The playable track order always comes from the MusicBrainz edition (disc, then
track). Zvuk supplies the track id and cover for each matched position; duration
comes from the edition metadata with the Zvuk value as fallback. Matching does
**not** precheck stream URLs: a track with a Zvuk id is treated as
playable and may still fail at request time. A confirmed mapping is persisted
for the group and the edition; the store upserts by provider id and keeps
existing parent/basis/confidence when the new value is empty, so a manually
verified mapping is not replaced by an automatic one. There is no random
choice and no lowered threshold.

## Playback contract

The renderer (`albums-ui.js`) owns queue construction; the main process never
starts playback.

- The queue is built from exactly one edition, in disc/track order as stored for
  that release.
- Playing an album replaces the queue (`queue = tracks`, `index = -1`), turns
  shuffle off, resets queue order and persists state.
- Selecting a track starts that queue from the selected track onward.
  Unavailable tracks are filtered out before playback and numbering.
- «В очередь» appends the same edition without starting playback.
- `album-start` opens an analytics session with the group, edition and full
  playable track count.
- A shelf refresh only writes new versions and refreshes the visible list; it
  never mutates the current queue. Only an explicit Play/Add action changes it.

## Album analytics

Signals are stored on `release_group` and are separate from recording events:

| Event | When |
| --- | --- |
| `album_open` | Album page opened (deduplicated for 5 minutes) |
| `album_play` | Playback session started for an album without prior completion |
| `album_replay` | A new session after a full album completion |
| `album_partial` | Session ended with ≥30 s listened but below the completion threshold |
| `album_complete` | Completion threshold reached |
| `album_like` / `album_dislike` / `album_unlike` | Explicit rating or favorite change |

A track counts toward completion when at least 80% of its duration was actually
listened and the position is within 1.5 s of the end. An album is complete when
at least **70% of the edition's tracks** and **at least 2 tracks** were
completed (`config.completion`). Only one session is active at a time; switching
albums or quitting the app finalizes the previous session, and a session that
ends below the threshold is meant to leave an `album_partial` event after at
least 30 s of listening.

Album events are never translated into individual track events and a track
event is not re-counted as an album event. The Taste snapshot exposes album
evidence as a separate `albumSignals` list, and `groupSignals` keeps recording
signals and album signals in distinct fields.

## Favorites and the Zvuk collection

`album_favorite` is local Orbita data keyed by release group. Adding or removing
a favorite writes `album_like`/`album_unlike` and shows the album in the
«Избранные альбомы» section. Nothing is written to the Zvuk collection, and an
unfavorite in Orbita does not modify Zvuk.

«Не рекомендовать» writes an explicit `album_dislike` rating and event. The
Taste profile treats it as negative artist/tag evidence, so later generations
penalize that artist and its genres. It is not a per-album blocklist: there is no
table that permanently excludes one release group, so the same album can still
reappear, and the current shelf is not edited in place.

## Local library

The local library remains a fully functional Classic section and a Taste Engine
signal, but it is not an album recommendation source. Local albums are no longer
collected into shelves, matched, pinned or kept as a current version. A local
album can still be saved in Orbita favorites by the user; automatic shelves stay
Zvuk-only. Old shelf versions containing local albums remain only in history.

## Diagnostics

`albums-diagnostics` is available only in the settings window and renders in the
«Музыкальная база» section via `discovery-settings.js`. Payload:

```js
{
  available: true,
  settings: { auto },
  stats: {
    releaseGroups, releases, releaseTracks, positionedTracks,
    favorites, versions, completedSessions,
    albumPlays, albumCompletes, albumPartials,
    mappedGroups, mappedReleases,
    availability: { full, partial, unconfirmed, unavailable }
  },
  shelves: [{
    id, systemKey, name, currentVersion, status, updatedAt,
    version: { version, createdAt, itemCount, fullCount, partialCount, unconfirmedCount, status },
    items: [{ releaseGroupId, title, artist, year, availability, edition, providerAlbumId, reason }],
    lastRun: { startedAt, finishedAt, reason, result, candidates, matched, errors },
    history: [/* last 5 versions */]
  }]
}
```

`album_run.errors` also contains `album-rejected:<reason>:<count>` counters.
Diagnostics contains no token, cookie, stream URL, absolute path or raw SQLite
handle.

## IPC (main window unless noted)

- `albums-list`
- `album-detail` (id)
- `album-update` (target: shelf key, numeric id or `'all'`)
- `album-cancel` (optional target)
- `album-favorite` (id, liked)
- `album-rate` (id, value)
- `album-open` (id)
- `album-start` ({releaseGroupId, releaseId, trackTotal})
- `album-auto-get` / `album-auto-set`
- `albums-diagnostics` (settings window only)

Pushes: `album-progress` with `{shelfKey, stage, reason?, candidates?, matched?, result?, error?}`
and `albums-updated`. The renderer receives only sanitized album display data,
scores/reason codes and flags — no MBIDs, session data, tokens or URLs beyond
the https cover.

## Known limits of Alpha.5

- Enrichment chooses at most two releases per group (the earliest and one
  alternative edition). Other editions stay unenumerated until a later run
  selects them, so a deluxe or anniversary edition may be missing even when it
  exists.
- Zvuk matching depends on the artist discography being resolvable and on the
  album title appearing plausibly among up to 120 catalog albums. Poor or
  ambiguous metadata ends in review/unavailable; there is no manual mapping UI
  yet.
- `full`/`partial` describe matched Zvuk track ids, not verified streams. No
  stream URL is requested during generation, so playback can still fail for a
  track that was considered available.
- The catalog match may point a group at a Zvuk edition whose track list
  contains the wanted one (for example a deluxe edition of an original
  release). The queue still uses only the MusicBrainz edition's tracks, but the
  stored provider album id and cover then belong to that other edition.
- Session finalization checks the explicit completion flag, so a session below
  the 70%/2-track threshold is stored as `partial` and is never reported as a
  completed album.
- Local albums are not automatic recommendations. They remain playable in the
  local library and can be saved as Orbita favorites; old mixed shelf versions
  stay in history only.
- Album favorites are Orbita-only: Zvuk album favorites are neither imported nor
  exported, and the Zvuk collection is never changed.
- Only the four system shelves exist. There are no custom album shelves, pins,
  manual reordering or album-level history UI beyond the last five versions in
  diagnostics.
- Album runs are serialized; a second update waits or is rejected through the
  pending map. Generation is bounded and cancellable, but a very thin catalog
  can legitimately leave a shelf short or unchanged.
- The album surface is implemented in Classic only; the shelf is not a source of
  stream URLs, downloads or exports.
