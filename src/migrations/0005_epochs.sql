CREATE TABLE vault_epochs (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch TEXT NOT NULL UNIQUE CHECK (length(epoch) = 32),
  file_identity TEXT,
  started_at_ms INTEGER NOT NULL
);
CREATE TABLE epoch_bases (
  epoch TEXT NOT NULL REFERENCES vault_epochs(epoch) ON DELETE CASCADE,
  note_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (epoch, note_id)
) WITHOUT ROWID;
INSERT INTO vault_epochs(epoch, started_at_ms)
  VALUES(lower(hex(randomblob(16))), CAST(strftime('%s', 'now') AS INTEGER) * 1000);
