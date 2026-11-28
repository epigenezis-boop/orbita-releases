'use strict';

// Forward-only migrations for the local music graph. Each statement is applied
// inside a single transaction by database.cjs; `PRAGMA user_version` mirrors the
// highest applied version. No user data may be interpolated into this SQL.

const SCHEMA_VERSION = 5;

const migrations = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS graph_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artist (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  disambiguation TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  area TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '',
  begin_date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (mbid IS NULL OR length(mbid) = 36)
);

CREATE UNIQUE INDEX IF NOT EXISTS artist_local_identity
  ON artist(name_key, disambiguation) WHERE mbid IS NULL;

CREATE TABLE IF NOT EXISTS recording (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  disambiguation TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (mbid IS NULL OR length(mbid) = 36),
  CHECK (duration_ms IS NULL OR duration_ms > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS recording_local_identity
  ON recording(title_key, disambiguation) WHERE mbid IS NULL;

CREATE TABLE IF NOT EXISTS recording_isrc (
  isrc TEXT PRIMARY KEY,
  recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS release_group (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  primary_type TEXT NOT NULL DEFAULT '',
  secondary_types TEXT NOT NULL DEFAULT '[]',
  first_release_date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (mbid IS NULL OR length(mbid) = 36)
);

CREATE UNIQUE INDEX IF NOT EXISTS release_group_local_identity
  ON release_group(title_key, primary_type) WHERE mbid IS NULL;

CREATE TABLE IF NOT EXISTS release (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
  release_group_id INTEGER REFERENCES release_group(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  date TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (mbid IS NULL OR length(mbid) = 36)
);

CREATE UNIQUE INDEX IF NOT EXISTS release_local_identity
  ON release(title_key, date, release_group_id) WHERE mbid IS NULL;

CREATE TABLE IF NOT EXISTS release_track (
  id INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
  medium_position INTEGER,
  track_position INTEGER,
  title TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (medium_position IS NULL OR medium_position > 0),
  CHECK (track_position IS NULL OR track_position > 0),
  CHECK (duration_ms IS NULL OR duration_ms > 0),
  UNIQUE (release_id, medium_position, track_position)
);

CREATE TABLE IF NOT EXISTS tag (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS relation (
  id INTEGER PRIMARY KEY,
  subject_type TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  predicate TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  last_confirmed_at TEXT NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 1 CHECK (confirmations > 0),
  UNIQUE (subject_type, subject_id, predicate, object_type, object_id, source)
);

CREATE INDEX IF NOT EXISTS relation_subject
  ON relation(subject_type, subject_id, predicate);
CREATE INDEX IF NOT EXISTS relation_object
  ON relation(object_type, object_id, predicate);

CREATE TABLE IF NOT EXISTS relation_evidence (
  relation_id INTEGER NOT NULL REFERENCES relation(id) ON DELETE CASCADE,
  evidence_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (relation_id, evidence_key)
);

CREATE TABLE IF NOT EXISTS entity_tag (
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_confirmed_at TEXT NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 1 CHECK (confirmations > 0),
  PRIMARY KEY (entity_type, entity_id, tag_id, source)
);

CREATE TABLE IF NOT EXISTS provider_mapping (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_parent_id TEXT NOT NULL DEFAULT '',
  basis TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_confirmed_at TEXT NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 1 CHECK (confirmations > 0),
  UNIQUE (entity_type, entity_id, provider, provider_id)
);

CREATE INDEX IF NOT EXISTS provider_mapping_lookup
  ON provider_mapping(provider, provider_id, entity_type);

CREATE TABLE IF NOT EXISTS mapping_evidence (
  mapping_id INTEGER NOT NULL REFERENCES provider_mapping(id) ON DELETE CASCADE,
  evidence_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (mapping_id, evidence_key)
);

CREATE TABLE IF NOT EXISTS rating (
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  value INTEGER NOT NULL CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, source)
);

CREATE TABLE IF NOT EXISTS user_event (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id INTEGER,
  recording_id INTEGER REFERENCES recording(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT '',
  provider_track_id TEXT NOT NULL DEFAULT '',
  position_ms INTEGER,
  duration_ms INTEGER,
  played_ms INTEGER,
  created_at TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT UNIQUE
);

CREATE INDEX IF NOT EXISTS user_event_recording
  ON user_event(recording_id, created_at);
CREATE INDEX IF NOT EXISTS user_event_created
  ON user_event(created_at);

CREATE TABLE IF NOT EXISTS external_cache (
  key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  route TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS external_cache_expiry
  ON external_cache(expires_at);

CREATE TABLE IF NOT EXISTS cache_stats (
  provider TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 0,
  misses INTEGER NOT NULL DEFAULT 0,
  writes INTEGER NOT NULL DEFAULT 0,
  evictions INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
-- Earlier Alpha.2 development databases allowed several recordings per provider
-- track. Keep the strongest row before enforcing provider identity.
DELETE FROM provider_mapping
WHERE entity_type = 'recording'
  AND id NOT IN (
    SELECT id FROM provider_mapping AS candidate
    WHERE candidate.entity_type = 'recording'
      AND candidate.provider = provider_mapping.provider
      AND candidate.provider_id = provider_mapping.provider_id
    ORDER BY CASE candidate.confidence
      WHEN 'confirmed' THEN 4 WHEN 'identifier' THEN 3 WHEN 'metadata' THEN 2
      WHEN 'reported' THEN 1 ELSE 0 END DESC, candidate.id DESC
    LIMIT 1
  );

CREATE UNIQUE INDEX IF NOT EXISTS provider_mapping_recording_identity
  ON provider_mapping(provider, provider_id) WHERE entity_type = 'recording';
CREATE INDEX IF NOT EXISTS user_event_provider
  ON user_event(provider, provider_track_id);
ALTER TABLE tag ADD COLUMN kind TEXT NOT NULL DEFAULT '';
`,
  },
  {
    version: 3,
    sql: `
-- Local files are identified by a stable library id, never by a path. A local
-- recording keeps its own row, so files that share a title are not merged.
ALTER TABLE recording ADD COLUMN source_key TEXT;

DROP INDEX IF EXISTS recording_local_identity;
CREATE UNIQUE INDEX IF NOT EXISTS recording_local_identity
  ON recording(title_key, disambiguation)
  WHERE mbid IS NULL AND source_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS recording_source_key
  ON recording(source_key) WHERE source_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS local_track (
  local_id TEXT PRIMARY KEY,
  recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
  artist_id INTEGER REFERENCES artist(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  album TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  format TEXT NOT NULL DEFAULT '',
  metadata_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS local_track_recording
  ON local_track(recording_id);
`,
  },
  {
    version: 4,
    sql: `
-- Playlists are local-first. Zvuk is only a catalog/stream provider: no stream
-- URL, token, cookie or absolute file path is stored here.
CREATE TABLE IF NOT EXISTS playlist (
  id INTEGER PRIMARY KEY,
  system_key TEXT UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK(type IN ('manual', 'smart')),
  category TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  auto INTEGER NOT NULL DEFAULT 1,
  refresh_minutes INTEGER,
  personalization TEXT NOT NULL DEFAULT 'unknown',
  status TEXT NOT NULL DEFAULT 'new',
  current_version INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_version (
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

CREATE TABLE IF NOT EXISTS playlist_item (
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
CREATE INDEX IF NOT EXISTS playlist_item_recording ON playlist_item(recording_id);
CREATE INDEX IF NOT EXISTS playlist_item_provider ON playlist_item(provider, provider_track_id);

CREATE TABLE IF NOT EXISTS playlist_override (
  playlist_id INTEGER NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  recording_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('pinned', 'excluded', 'ordered')),
  position INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(playlist_id, recording_id, action)
);

CREATE TABLE IF NOT EXISTS generation_run (
  id INTEGER PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  reason TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL,
  candidates INTEGER NOT NULL DEFAULT 0,
  matched INTEGER NOT NULL DEFAULT 0,
  errors TEXT NOT NULL DEFAULT '[]',
  version_id INTEGER REFERENCES playlist_version(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS generation_run_playlist
  ON generation_run(playlist_id, started_at);

CREATE TABLE IF NOT EXISTS playlist_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 5,
    sql: `
-- Alpha.5 Album Discovery. A release group is the album as a work; a release is
-- one concrete edition. Distinct editions stay separate rows and are linked to
-- the same release group only when that relationship is confirmed.
ALTER TABLE release_group ADD COLUMN artist_credit TEXT NOT NULL DEFAULT '';
ALTER TABLE release_group ADD COLUMN disambiguation TEXT NOT NULL DEFAULT '';
ALTER TABLE release_group ADD COLUMN cover TEXT NOT NULL DEFAULT '';
ALTER TABLE release_group ADD COLUMN metadata_source TEXT NOT NULL DEFAULT '';
ALTER TABLE release_group ADD COLUMN metadata_updated_at TEXT NOT NULL DEFAULT '';

ALTER TABLE release ADD COLUMN track_count INTEGER;
ALTER TABLE release ADD COLUMN medium_count INTEGER;
ALTER TABLE release ADD COLUMN total_duration_ms INTEGER;
ALTER TABLE release ADD COLUMN edition TEXT NOT NULL DEFAULT '';
ALTER TABLE release ADD COLUMN release_type TEXT NOT NULL DEFAULT '';
ALTER TABLE release ADD COLUMN metadata_source TEXT NOT NULL DEFAULT '';
ALTER TABLE release ADD COLUMN metadata_updated_at TEXT NOT NULL DEFAULT '';

ALTER TABLE release_track ADD COLUMN artist_credit TEXT NOT NULL DEFAULT '';
ALTER TABLE release_track ADD COLUMN track_total INTEGER;
ALTER TABLE release_track ADD COLUMN medium_total INTEGER;

-- Orbita-owned album favorites. Zvuk collections are never modified.
CREATE TABLE IF NOT EXISTS album_favorite (
  release_group_id INTEGER PRIMARY KEY REFERENCES release_group(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

-- Album shelves mirror the immutable-version pattern of playlists. A new
-- generation creates a new snapshot; an older snapshot is never rewritten.
CREATE TABLE IF NOT EXISTS album_shelf (
  id INTEGER PRIMARY KEY,
  system_key TEXT UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  refresh_minutes INTEGER,
  auto INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  current_version INTEGER,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS album_shelf_version (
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

CREATE TABLE IF NOT EXISTS album_shelf_item (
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
CREATE INDEX IF NOT EXISTS album_shelf_item_group
  ON album_shelf_item(release_group_id);

CREATE TABLE IF NOT EXISTS album_run (
  id INTEGER PRIMARY KEY,
  shelf_id INTEGER NOT NULL REFERENCES album_shelf(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  finished_at TEXT,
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
CREATE INDEX IF NOT EXISTS album_run_shelf
  ON album_run(shelf_id, started_at);

-- Album listening is tracked per edition. The completion threshold is a
-- documented product rule (see ../albums/config.cjs), never an inferred like.
CREATE TABLE IF NOT EXISTS album_session (
  id INTEGER PRIMARY KEY,
  release_group_id INTEGER NOT NULL REFERENCES release_group(id) ON DELETE CASCADE,
  release_id INTEGER REFERENCES release(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  track_total INTEGER NOT NULL DEFAULT 0,
  completed_tracks INTEGER NOT NULL DEFAULT 0,
  listened_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS album_session_group
  ON album_session(release_group_id, started_at);

CREATE TABLE IF NOT EXISTS album_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
];

module.exports = { SCHEMA_VERSION, migrations };
