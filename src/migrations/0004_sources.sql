CREATE TABLE sources (
  name TEXT PRIMARY KEY CHECK (name <> ''),
  cursor TEXT,
  due_at_ms INTEGER NOT NULL,
  lease_id TEXT,
  lease_expires_at_ms INTEGER,
  last_client TEXT NOT NULL,
  last_success_at_ms INTEGER,
  failed_at_ms INTEGER,
  error TEXT,
  action TEXT,
  CHECK ((lease_id IS NULL) = (lease_expires_at_ms IS NULL)),
  CHECK ((failed_at_ms IS NULL) = (error IS NULL) AND (failed_at_ms IS NULL) = (action IS NULL))
);
