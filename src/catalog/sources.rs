use rusqlite::{OptionalExtension, ToSql, TransactionBehavior, params};

use crate::Result;
use crate::api_types::{SourceClaim, SourceCollection, SourceHealth, SourceStatus};
use crate::catalog::{Catalog, generate_note_id};

const LEASE_MS: i64 = 5 * 60 * 1000;
const OVERDUE_MS: i64 = 24 * 60 * 60 * 1000;

impl Catalog {
    pub fn sources(&self, now: i64) -> Result<Vec<SourceStatus>> {
        let mut statement = self.conn.prepare(
            "SELECT name, due_at_ms, lease_expires_at_ms, last_client, last_success_at_ms, failed_at_ms, error, action
             FROM sources ORDER BY name",
        )?;
        let rows = statement.query_map([], |row| {
            let due_at_ms = row.get(1)?;
            let running = row.get::<_, Option<i64>>(2)?.is_some_and(|expires| expires > now);
            let last_client: String = row.get(3)?;
            let health = match (row.get(5)?, row.get(6)?, row.get(7)?) {
                (Some(failed_at_ms), Some(error), Some(action)) => SourceHealth::Failing { error, action, failed_at_ms },
                _ if !running && due_at_ms + OVERDUE_MS <= now => SourceHealth::Overdue {
                    action: format!("Open the browser where \"{last_client}\" is installed."),
                },
                _ => SourceHealth::Healthy,
            };
            Ok(SourceStatus {
                name: row.get(0)?,
                health,
                running,
                last_client,
                last_success_at_ms: row.get(4)?,
                due_at_ms,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn source_collections(&self) -> Result<Vec<SourceCollection>> {
        let mut statement = self.conn.prepare(
            "SELECT notes.provenance_source, COUNT(*), MAX(note_events.created_at_ms)
             FROM notes JOIN note_events ON note_events.note_id=notes.note_id AND note_events.seq=1
             WHERE notes.tombstoned=0 AND notes.provenance_source IS NOT NULL
             GROUP BY notes.provenance_source ORDER BY notes.provenance_source",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(SourceCollection { source: row.get(0)?, note_count: row.get(1)?, last_arrived_at_ms: row.get(2)? })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn claim_source(&mut self, names: &[String], client: &str, now: i64) -> Result<Option<SourceClaim>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for name in names {
            tx.execute(
                "INSERT INTO sources(name, due_at_ms, last_client) VALUES(?1, ?2, ?3) ON CONFLICT(name) DO NOTHING",
                params![name, now, client],
            )?;
        }
        let placeholders = vec!["?"; names.len()].join(",");
        let lease_id = generate_note_id();
        let expires = now + LEASE_MS;
        let mut values: Vec<&dyn ToSql> = vec![&lease_id, &expires, &client, &now];
        values.extend(names.iter().map(|name| name as &dyn ToSql));
        let claim = tx
            .query_row(
                &format!("UPDATE sources SET lease_id=?1, lease_expires_at_ms=?2, last_client=?3
                 WHERE name=(
                   SELECT name FROM sources
                   WHERE due_at_ms<=?4 AND (lease_id IS NULL OR lease_expires_at_ms<=?4) AND name IN ({placeholders})
                   ORDER BY due_at_ms, name LIMIT 1)
                 RETURNING name, cursor, lease_id, lease_expires_at_ms"),
                values.as_slice(),
                |row| {
                    Ok(SourceClaim {
                        name: row.get(0)?,
                        cursor: row.get(1)?,
                        lease_id: row.get(2)?,
                        lease_expires_at_ms: row.get(3)?,
                    })
                },
            )
            .optional()?;
        tx.commit()?;
        Ok(claim)
    }

    pub fn checkpoint_source(&mut self, name: &str, lease_id: &str, cursor: Option<&str>, now: i64) -> Result<Option<i64>> {
        let expires = now + LEASE_MS;
        let changed = self.conn.execute(
            "UPDATE sources SET cursor=?3, lease_expires_at_ms=?4
             WHERE name=?1 AND lease_id=?2 AND lease_expires_at_ms>?5",
            params![name, lease_id, cursor, expires, now],
        )?;
        Ok((changed == 1).then_some(expires))
    }

    pub fn finish_source(&mut self, name: &str, lease_id: &str, cursor: Option<&str>, now: i64, due_at_ms: i64) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE sources SET cursor=?3, last_success_at_ms=?4, due_at_ms=?5,
               lease_id=NULL, lease_expires_at_ms=NULL, failed_at_ms=NULL, error=NULL, action=NULL
             WHERE name=?1 AND lease_id=?2 AND lease_expires_at_ms>?4",
            params![name, lease_id, cursor, now, due_at_ms],
        )?;
        Ok(changed == 1)
    }

    pub fn fail_source(&mut self, name: &str, lease_id: &str, error: &str, action: &str, now: i64, due_at_ms: i64) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE sources SET error=?3, action=?4, failed_at_ms=?5, due_at_ms=?6, lease_id=NULL, lease_expires_at_ms=NULL
             WHERE name=?1 AND lease_id=?2 AND lease_expires_at_ms>?5",
            params![name, lease_id, error, action, now, due_at_ms],
        )?;
        Ok(changed == 1)
    }

    pub fn forget_source(&mut self, name: &str) -> Result<()> {
        self.conn.execute("DELETE FROM sources WHERE name=?1", params![name])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 60 * 60 * 1000;

    fn catalog() -> (tempfile::TempDir, Catalog) {
        let dir = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(&dir.path().join("vault.db")).unwrap();
        (dir, catalog)
    }

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn a_backfill_resumes_from_its_last_checkpoint_after_the_browser_dies() {
        let (_dir, mut catalog) = catalog();
        let x = names(&["x-bookmarks"]);
        let first = catalog.claim_source(&x, "laptop", 0).unwrap().unwrap();
        assert_eq!(first.cursor, None);
        let expires = catalog.checkpoint_source(&first.name, &first.lease_id, Some("page 2"), 1000).unwrap().unwrap();
        assert!(expires > first.lease_expires_at_ms);
        assert!(catalog.claim_source(&x, "desktop", expires - 1).unwrap().is_none());

        let second = catalog.claim_source(&x, "desktop", expires).unwrap().unwrap();
        assert_eq!(second.cursor.as_deref(), Some("page 2"));
        assert_eq!(catalog.checkpoint_source(&first.name, &first.lease_id, Some("late"), expires).unwrap(), None);
        assert!(!catalog.finish_source(&first.name, &first.lease_id, None, expires, expires).unwrap());
        assert!(!catalog.fail_source(&first.name, &first.lease_id, "late", "none", expires, expires).unwrap());
        assert!(catalog.finish_source(&second.name, &second.lease_id, Some("newest"), expires, expires + HOUR).unwrap());

        assert!(catalog.claim_source(&x, "laptop", expires + HOUR - 1).unwrap().is_none());
        let third = catalog.claim_source(&x, "laptop", expires + HOUR).unwrap().unwrap();
        assert_eq!(third.cursor.as_deref(), Some("newest"));
    }

    #[test]
    fn an_expired_lease_changes_nothing_even_before_another_client_claims() {
        let (_dir, mut catalog) = catalog();
        let x = names(&["x-bookmarks"]);
        let claim = catalog.claim_source(&x, "laptop", 0).unwrap().unwrap();
        let expires = catalog.checkpoint_source(&claim.name, &claim.lease_id, Some("page 2"), 0).unwrap().unwrap();
        assert_eq!(catalog.checkpoint_source(&claim.name, &claim.lease_id, Some("late"), expires).unwrap(), None);
        assert!(!catalog.finish_source(&claim.name, &claim.lease_id, Some("late"), expires, expires + HOUR).unwrap());
        assert!(!catalog.fail_source(&claim.name, &claim.lease_id, "late", "none", expires, expires + HOUR).unwrap());

        let next = catalog.claim_source(&x, "laptop", expires).unwrap().unwrap();
        assert_eq!(next.cursor.as_deref(), Some("page 2"));
        assert_eq!(catalog.sources(expires).unwrap()[0].health, SourceHealth::Healthy);
    }

    #[test]
    fn the_catalog_refuses_values_outside_the_documented_limits() {
        let (_dir, mut catalog) = catalog();
        for name in ["", "X", "x_y", "a/b", &"x".repeat(65)] {
            assert!(catalog.claim_source(&names(&[name]), "laptop", 0).is_err(), "{name:?}");
        }
        let claim = catalog.claim_source(&names(&[&"x".repeat(64)]), "laptop", 0).unwrap().unwrap();
        let longest_cursor = "é".repeat(32 * 1024);
        assert!(catalog.checkpoint_source(&claim.name, &claim.lease_id, Some(&longest_cursor), 0).unwrap().is_some());
        assert!(catalog.checkpoint_source(&claim.name, &claim.lease_id, Some(&(longest_cursor + "x")), 0).is_err());
        for (error, action) in [("", "act"), ("error", ""), (&*"é".repeat(501), "act"), ("error", &*"é".repeat(201))] {
            assert!(catalog.fail_source(&claim.name, &claim.lease_id, error, action, 0, HOUR).is_err());
        }
        assert!(catalog.fail_source(&claim.name, &claim.lease_id, &"é".repeat(500), &"é".repeat(200), 0, HOUR).unwrap());
    }

    #[test]
    fn the_source_that_waited_longest_is_claimed_first() {
        let (_dir, mut catalog) = catalog();
        let both = names(&["chatgpt", "x-bookmarks"]);
        let first = catalog.claim_source(&both, "laptop", 0).unwrap().unwrap();
        assert!(catalog.finish_source(&first.name, &first.lease_id, None, 0, HOUR).unwrap());
        let second = catalog.claim_source(&both, "laptop", HOUR).unwrap().unwrap();
        assert_eq!((first.name.as_str(), second.name.as_str()), ("chatgpt", "x-bookmarks"));
        assert!(catalog.claim_source(&names(&["photos"]), "laptop", HOUR).unwrap().is_some_and(|claim| claim.name == "photos"));
    }

    #[test]
    fn a_source_reports_a_failure_until_it_succeeds_and_silence_becomes_overdue() {
        let (_dir, mut catalog) = catalog();
        let x = names(&["x-bookmarks"]);
        let claim = catalog.claim_source(&x, "laptop", 0).unwrap().unwrap();
        assert!(catalog.sources(1).unwrap()[0].running);
        assert!(catalog.fail_source(&claim.name, &claim.lease_id, "signed out", "Sign in to X.", 1, HOUR).unwrap());
        let failing = SourceHealth::Failing { error: "signed out".into(), action: "Sign in to X.".into(), failed_at_ms: 1 };
        assert_eq!(catalog.sources(1).unwrap()[0].health, failing);

        let claim = catalog.claim_source(&x, "laptop", HOUR).unwrap().unwrap();
        assert_eq!(catalog.sources(HOUR).unwrap()[0].health, failing);
        assert!(catalog.finish_source(&claim.name, &claim.lease_id, None, HOUR, 2 * HOUR).unwrap());
        let healthy = &catalog.sources(2 * HOUR).unwrap()[0];
        assert_eq!((&healthy.health, healthy.running, healthy.last_success_at_ms), (&SourceHealth::Healthy, false, Some(HOUR)));

        let silent = &catalog.sources(2 * HOUR + OVERDUE_MS).unwrap()[0].health;
        assert!(matches!(silent, SourceHealth::Overdue { action } if action.contains("laptop")), "{silent:?}");

        catalog.forget_source("x-bookmarks").unwrap();
        assert!(catalog.sources(0).unwrap().is_empty());
    }
}
