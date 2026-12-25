use rusqlite::{Transaction, TransactionBehavior, params};

use crate::Result;
use crate::api_types::{SearchHunt, ValidatedSettings};
use crate::catalog::Catalog;

const MAX_HUNTS: i64 = 20_000;

impl Catalog {
    pub fn set_search_journal(&mut self, enabled: bool) -> Result<()> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let mut settings = self.settings()?;
        settings.search_journal = enabled;
        let settings = ValidatedSettings::try_from(settings)
            .map_err(|error| crate::Error::BadRequest(error.into_message()))?;
        self.write_settings(&settings)?;
        tx.commit()?;
        Ok(())
    }

    pub fn save_settings_keeping_journal(&mut self, settings: ValidatedSettings) -> Result<ValidatedSettings> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let settings = settings.with_search_journal(self.settings()?.search_journal);
        self.write_settings(&settings)?;
        tx.commit()?;
        self.set_search_dirty(true, false)?;
        self.advance_sync()?;
        Ok(settings)
    }

    /// Records a hunt once, however often a browser that missed the answer sends it.
    pub fn record_hunt(&mut self, hunt: &SearchHunt) -> Result<()> {
        let hunt = deser_json::to_string(hunt)?;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO search_hunts(hunt_json) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM search_hunts WHERE hunt_json=?1)", params![hunt])?;
        tx.execute("DELETE FROM search_hunts WHERE hunt_id<=(SELECT MAX(hunt_id) FROM search_hunts)-?1", params![MAX_HUNTS])?;
        tx.commit()?;
        Ok(())
    }

    pub fn hunts(&self) -> Result<Vec<String>> {
        let mut statement = self.conn.prepare("SELECT hunt_json FROM search_hunts ORDER BY hunt_id")?;
        let rows = statement.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn clear_hunts(&mut self) -> Result<usize> {
        Ok(self.conn.execute("DELETE FROM search_hunts", [])?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_types::HuntQuery;

    #[test]
    fn the_journal_drops_its_oldest_hunts() {
        let dir = tempfile::tempdir().unwrap();
        let mut catalog = Catalog::open(&dir.path().join("vault.db")).unwrap();
        let hunt = |query: &str| SearchHunt {
            started_at_ms: 1,
            queries: vec![HuntQuery {
                query: query.to_string(),
                at_ms: 1,
                shown: Vec::new(),
                close: Vec::new(),
                dropped: Vec::new(),
                offline: false,
            }],
            looked: Vec::new(),
            opened: None,
        };
        catalog.record_hunt(&hunt("oldest")).unwrap();
        catalog.record_hunt(&hunt("second")).unwrap();
        catalog.conn.execute("UPDATE search_hunts SET hunt_id=?1 WHERE hunt_id=2", params![MAX_HUNTS]).unwrap();
        catalog.record_hunt(&hunt("newest")).unwrap();
        catalog.conn.execute(
            "INSERT INTO note_events(event_id,note_id,seq,kind,source,path,created_at_ms) VALUES(?1,'n',1,'save','user','n.md',1)",
            params![MAX_HUNTS * 10],
        ).unwrap();
        catalog.record_hunt(&hunt("newest")).unwrap();
        let kept = catalog.hunts().unwrap();
        assert_eq!(kept.len(), 2);
        assert!(kept[0].contains("second") && kept[1].contains("newest"), "{kept:?}");
        assert_eq!(catalog.clear_hunts().unwrap(), 2);
        assert!(catalog.hunts().unwrap().is_empty());
    }
}
