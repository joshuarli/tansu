ALTER TABLE notes ADD COLUMN imported_hash TEXT;

CREATE INDEX notes_provenance_lookup
  ON notes(provenance_source, provenance_external_id)
  WHERE provenance_source IS NOT NULL;

CREATE TABLE api_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (name <> ''),
  scopes_json TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER
);

CREATE UNIQUE INDEX api_clients_live_name
  ON api_clients(name)
  WHERE revoked_at_ms IS NULL;

CREATE TABLE imports (
  import_id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'leased', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at_ms INTEGER NOT NULL,
  lease_id TEXT,
  lease_expires_at_ms INTEGER,
  outcome_json TEXT,
  error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (state <> 'leased' OR (lease_id IS NOT NULL AND lease_expires_at_ms IS NOT NULL)),
  CHECK ((state = 'done') = (outcome_json IS NOT NULL)),
  CHECK (state <> 'failed' OR error IS NOT NULL)
);

CREATE INDEX imports_claim ON imports(state, host, available_at_ms);
