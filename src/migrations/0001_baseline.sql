CREATE TABLE IF NOT EXISTS vault_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  note_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  seq INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  visible_hash TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  tombstoned INTEGER NOT NULL DEFAULT 0,
  unresolved_reason TEXT,
  item_kind TEXT NOT NULL DEFAULT 'note',
  provenance_source TEXT,
  provenance_external_id TEXT,
  provenance_captured_at_ms INTEGER,
  provenance_original_url TEXT,
  distilled_hash TEXT,
  distilled_media_type TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS notes_live_path_key_unique
  ON notes(path_key)
  WHERE tombstoned = 0 AND unresolved_reason IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notes_provenance_unique
  ON notes(provenance_source, provenance_external_id)
  WHERE provenance_source IS NOT NULL AND provenance_external_id IS NOT NULL AND tombstoned = 0;
CREATE TABLE IF NOT EXISTS assets (
  name TEXT PRIMARY KEY,
  blob_hash TEXT NOT NULL,
  media_type TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS note_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  content_hash TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conflict_drafts (
  draft_id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  base_seq INTEGER NOT NULL,
  base_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mutation_operations (
  mutation_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared', 'pending_materialization', 'accepted', 'conflict')),
  kind TEXT NOT NULL,
  note_id TEXT,
  path TEXT,
  old_path TEXT,
  expected_disk_hash TEXT,
  source_hash TEXT,
  disk_hash TEXT,
  result_json TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_events (
  event_version INTEGER PRIMARY KEY,
  payload_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
INSERT OR IGNORE INTO vault_meta(key, value) VALUES('sync_version', '0');
INSERT OR IGNORE INTO vault_meta(key, value) VALUES('search_dirty', 'false');
INSERT OR IGNORE INTO vault_meta(key, value) VALUES('search_degraded', 'false');
