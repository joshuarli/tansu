use std::path::Path;
use std::time::UNIX_EPOCH;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use crate::Result;
use crate::catalog::{Catalog, generate_note_id, now_ms};

const KEPT_EPOCHS: i64 = 8;
const REPLACED: &str = "replaced";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpochBase {
    pub revision: i64,
    pub source_hash: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EpochHistory {
    Unknown,
    Known(Option<EpochBase>),
}

impl EpochHistory {
    pub fn base(&self) -> Option<&EpochBase> {
        match self {
            Self::Unknown => None,
            Self::Known(base) => base.as_ref(),
        }
    }
}

pub fn file_identity(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;

    let metadata = std::fs::metadata(path)?;
    let created = metadata
        .created()
        .ok()
        .and_then(|created| created.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |created| created.as_nanos());
    Ok(format!("{}:{created}", metadata.ino()))
}

fn current(conn: &Connection) -> Result<(String, Option<String>)> {
    Ok(conn.query_row(
        "SELECT epoch, file_identity FROM vault_epochs ORDER BY sequence DESC LIMIT 1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

impl Catalog {
    pub fn enter_epoch(&mut self, identity: &str) -> Result<String> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (ending, recorded) = current(&tx)?;
        if recorded.as_deref() == Some(identity) {
            return Ok(ending);
        }
        if recorded.is_none() {
            tx.execute("UPDATE vault_epochs SET file_identity=?1 WHERE epoch=?2", params![identity, ending])?;
            tx.commit()?;
            return Ok(ending);
        }
        tx.execute(
            "INSERT OR REPLACE INTO epoch_bases(epoch, note_id, revision, source_hash, path)
             SELECT ?1, note_id, seq, content_hash, path FROM notes",
            [&ending],
        )?;
        let epoch = generate_note_id();
        tx.execute(
            "INSERT INTO vault_epochs(epoch, file_identity, started_at_ms) VALUES(?1, ?2, ?3)",
            params![epoch, identity, now_ms()],
        )?;
        tx.execute(
            "DELETE FROM vault_epochs WHERE sequence <= (SELECT max(sequence) FROM vault_epochs) - ?1",
            [KEPT_EPOCHS],
        )?;
        tx.commit()?;
        Ok(epoch)
    }

    pub fn request_new_epoch(&mut self) -> Result<()> {
        self.conn.execute(
            "UPDATE vault_epochs SET file_identity=?1 WHERE sequence=(SELECT max(sequence) FROM vault_epochs)",
            [REPLACED],
        )?;
        Ok(())
    }

    pub fn epoch_history(&self, epoch: &str, note_id: &str) -> Result<EpochHistory> {
        let known: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM vault_epochs WHERE epoch=?1)",
            [epoch],
            |row| row.get(0),
        )?;
        if !known {
            return Ok(EpochHistory::Unknown);
        }
        let base = self
            .conn
            .query_row(
                "SELECT revision, source_hash, path FROM epoch_bases WHERE epoch=?1 AND note_id=?2",
                params![epoch, note_id],
                |row| Ok(EpochBase { revision: row.get(0)?, source_hash: row.get(1)?, path: row.get(2)? }),
            )
            .optional()?;
        Ok(EpochHistory::Known(base))
    }

    pub fn advance_epoch_base(&mut self, epoch: &str, note_id: &str, base: &EpochBase) -> Result<()> {
        self.conn.execute(
            "INSERT INTO epoch_bases(epoch, note_id, revision, source_hash, path) VALUES(?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(epoch, note_id) DO UPDATE SET
               revision=excluded.revision, source_hash=excluded.source_hash, path=excluded.path",
            params![epoch, note_id, base.revision, base.source_hash, base.path],
        )?;
        Ok(())
    }

    pub fn note_ever_had(&self, note_id: &str, source_hash: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM note_events WHERE note_id=?1 AND content_hash=?2)",
            params![note_id, source_hash],
            |row| row.get(0),
        )?)
    }
}
