CREATE TABLE sources (
  name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-z0-9-]*'),
  cursor TEXT CHECK (length(CAST(cursor AS BLOB)) <= 65536),
  due_at_ms INTEGER NOT NULL,
  lease_id TEXT,
  lease_expires_at_ms INTEGER,
  last_client TEXT NOT NULL,
  last_success_at_ms INTEGER,
  failed_at_ms INTEGER,
  error TEXT CHECK (length(error) BETWEEN 1 AND 500),
  action TEXT CHECK (length(action) BETWEEN 1 AND 200),
  CHECK ((lease_id IS NULL) = (lease_expires_at_ms IS NULL)),
  CHECK ((failed_at_ms IS NULL) = (error IS NULL) AND (failed_at_ms IS NULL) = (action IS NULL))
);
