# Playlist Engine 0.1 — module contract

Orbita owns playlists locally. Zvuk is only a catalog/stream provider. No remote
playlist is created or modified, and no stream URL is stored.

## Files

| File | Responsibility |
| --- | --- |
| `store.cjs` | Schema v4 CRUD: playlists, immutable versions, items, overrides, runs, settings. |
| `engine.cjs` | Candidate selection, diversity, version construction and smart-playlist rules. |
| `provider.cjs` | Resolve candidates against Zvuk/local playback and sanitize playable track data. |
| `scheduler.cjs` | Due checks, background serial generation, catch-up, retry/backoff. |
| `index.cjs` | Facade used by main/IPC. |

## Schema v4

```sql
playlist(
  id INTEGER PRIMARY KEY,
  system_key TEXT UNIQUE,             -- mix_day/around_favorite/new_horizons/weekly_discoveries
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK(type IN ('manual','smart')),
  category TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  auto INTEGER NOT NULL DEFAULT 1,
  refresh_minutes INTEGER,
  personalization TEXT NOT NULL DEFAULT 'unknown',
  status TEXT NOT NULL DEFAULT 'new',
  current_version INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

playlist_version(
  id INTEGER PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  taste_version INTEGER,
  item_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  error TEXT,
  UNIQUE(playlist_id, version)
);

playlist_item(
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES playlist_version(id) ON DELETE CASCADE,
  recording_id INTEGER,
  provider TEXT NOT NULL DEFAULT '',
  provider_track_id TEXT NOT NULL DEFAULT '',
  provider_parent_id TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '{}',
  confidence TEXT NOT NULL DEFAULT '',
  availability TEXT NOT NULL DEFAULT 'unavailable',
  track_json TEXT NOT NULL DEFAULT 'null',
  created_at TEXT NOT NULL,
  UNIQUE(version_id, position)
);
CREATE INDEX playlist_item_recording ON playlist_item(recording_id);
CREATE INDEX playlist_item_provider ON playlist_item(provider, provider_track_id);

playlist_override(
  playlist_id INTEGER NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  recording_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('pinned','excluded','ordered')),
  position INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(playlist_id, recording_id, action)
);

generation_run(
  id INTEGER PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL, finished_at TEXT,
  reason TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL,
  candidates INTEGER NOT NULL DEFAULT 0,
  matched INTEGER NOT NULL DEFAULT 0,
  errors TEXT NOT NULL DEFAULT '[]',
  version_id INTEGER REFERENCES playlist_version(id) ON DELETE SET NULL
);
CREATE INDEX generation_run_playlist ON generation_run(playlist_id, started_at);

playlist_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
```

Versions of smart playlists are immutable snapshots. A new generation creates a
new version. Manual edits also create a new version so history survives. The
current queue is never mutated by generation.

## Store API (`createPlaylistStore(database)`)

```js
ensureSystemPlaylists(definitions)
settings() -> { auto: boolean }
setAuto(enabled)
list() -> playlist summaries (current version metadata, no rows)
get(id) -> { playlist, version, items, overrides, versions }
version(id, version)
createManual({name, description})
rename(id, {name, description})
remove(id)
setActive(id, enabled)
createVersion(playlistId, {version? no, items, source, tasteVersion, status, error})
addManualVersion(playlistId, items, reason)
setOverrides(playlistId, overrides) / setOverride(playlistId, recordingId, action, position) / removeOverride(...)
setStatus(playlistId, status, personalization, error)
recordRun({playlistId, startedAt, finishedAt, reason, result, candidates, matched, errors, versionId})
dueAt(playlist, now) / isDue(playlist, now)
historyRecordingIds(playlistId)
```

Playlist item input:

```js
{
  recordingId, provider, providerTrackId, providerParentId,
  position, source, reason, confidence, availability,
  track: { id, title, artist, album, albumId, duration, artists, cover, source }
}
```

`provider` is `'zvuk'` or `'local'`; `track.source` matches the playback source.
No `url`, token, cookie or absolute path is accepted. `reason` is a JSON-safe
object/array of reason codes.

System playlist seeds (name/category/refresh):

| key | name | category | refresh |
| --- | --- | --- | --- |
| `mix_day` | Микс дня | daily | 24 h |
| `around_favorite` | Вокруг любимого | daily | 24 h |
| `new_horizons` | Новые горизонты | daily | 24 h |
| `weekly_discoveries` | Открытия недели | weekly | 7 d |

## Generation sources

- Taste profile (preferred/negative artists, genres, tags, frequent recordings).
- Music Graph events/ratings/mappings.
- ListenBrainz Radio through an isolated Discovery instance.
- MusicBrainz metadata already returned by Discovery.
- Local library metadata as an offline/fallback source.
- Zvuk search/match results for playability.

If Taste is `insufficient`, generation still uses available graph/ListenBrainz
data and marks the playlist `personalization='insufficient-profile'`; it must not
claim full personalization. If the provider is unavailable, keep the previous
version. Never replace a good version with an empty one.

## Diversity and rules

- Mix day: prefer positive artists/genres, include some recent and some new
  material, at most 2 tracks per artist, no negative artists/recordings.
- Around favourite: seed from positive artists; exclude exact explicitly liked
  recordings; do not become a copy of the favourites list.
- New horizons: exclude familiar artists, recently played recordings and negative
  preferences; require genre/artist affinity or a confirmed ListenBrainz link.
- Weekly discoveries: broader seeds, at most 1–2 per artist, exclude recordings
  already present in previous versions of this playlist, favour new
  genre/tag combinations.
- Pins and exclusions override algorithm output. User order overrides are applied
  after generation and before version commit.
- Unmatched/review items are stored as unavailable and are not included in the
  playable queue.

## Provider

`provider.cjs` accepts a `findPlayable(recording, signal)` function returning:

```js
{ provider, providerTrackId, providerParentId, confidence, availability, track }
```

or `{ availability:'unavailable'|'review' }`.
Only `identifier`/`metadata` (or manually confirmed) Zvuk matches are playable.
No random review choice. The provider adapter uses existing search cache and
never stores stream URLs.

## Scheduler

`createPlaylistScheduler({store, engine, now, checkIntervalMs})` starts a timer,
runs one generation at a time, honours the global auto setting, startup catch-up,
refresh intervals and retry/backoff. `stop()` aborts in-flight work. It never
starts playback.

## IPC (main window only)

- `playlists-list`
- `playlist-get` (id)
- `playlist-version` (id, version)
- `playlist-create` ({name, description})
- `playlist-rename` (id, {name, description})
- `playlist-delete` (id)
- `playlist-update` (id)
- `playlist-auto-get` / `playlist-auto-set`
- `playlist-add-current` (playlistId, track)
- `playlist-remove-item` (playlistId, itemId/recordingId)
- `playlist-move-item` (playlistId, from, to)
- `playlist-set-override` (playlistId, recordingId, action|null)
- `playlist-toggle-active` (id, enabled)

Renderer gets only playlist metadata, track display data, reasons and version
numbers — no absolute paths, tokens, stream URLs or raw graph rows.
