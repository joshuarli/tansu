use rusqlite::{Connection, TransactionBehavior, params};

use crate::catalog::now_ms;
use crate::{Error, Result};

struct Migration {
    version: i64,
    sql: &'static str,
}

impl Migration {
    fn checksum(&self) -> String {
        blake3::hash(self.sql.as_bytes()).to_hex().to_string()
    }
}

const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, sql: include_str!("migrations/0001_baseline.sql") },
    Migration { version: 2, sql: include_str!("migrations/0002_ingest.sql") },
    Migration { version: 3, sql: include_str!("migrations/0003_search_hunts.sql") },
    Migration { version: 4, sql: include_str!("migrations/0004_sources.sql") },
    Migration { version: 5, sql: include_str!("migrations/0005_epochs.sql") },
];

pub fn apply(conn: &mut Connection) -> Result<()> {
    apply_all(conn, MIGRATIONS)
}

pub fn require_current(conn: &Connection) -> Result<()> {
    let applied = if has_history(conn)? { applied(conn)? } else { Vec::new() };
    check_history(&applied, MIGRATIONS)?;
    if applied.len() < MIGRATIONS.len() {
        return Err(Error::BadRequest(
            "vault catalog schema is not current; start the Tansu server once to migrate it".to_string(),
        ));
    }
    Ok(())
}

fn apply_all(conn: &mut Connection, migrations: &[Migration]) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS catalog_migrations (
           version INTEGER PRIMARY KEY,
           checksum TEXT NOT NULL,
           applied_at_ms INTEGER NOT NULL
         );",
    )?;
    let applied = applied(conn)?;
    check_history(&applied, migrations)?;
    for migration in migrations.iter().skip(applied.len()) {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(migration.sql)?;
        tx.execute(
            "INSERT INTO catalog_migrations(version, checksum, applied_at_ms) VALUES(?1, ?2, ?3)",
            params![migration.version, migration.checksum(), now_ms()],
        )?;
        tx.commit()?;
    }
    Ok(())
}

fn has_history(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog_migrations')",
        [],
        |row| row.get(0),
    )?)
}

fn applied(conn: &Connection) -> Result<Vec<(i64, String)>> {
    let mut statement = conn.prepare("SELECT version, checksum FROM catalog_migrations ORDER BY version")?;
    let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn check_history(applied: &[(i64, String)], migrations: &[Migration]) -> Result<()> {
    if applied.len() > migrations.len() {
        return Err(Error::Internal(format!(
            "vault catalog schema version {} is newer than this release supports ({})",
            applied.len(),
            migrations.len()
        )));
    }
    for ((version, checksum), migration) in applied.iter().zip(migrations) {
        if *version != migration.version {
            return Err(Error::Internal(format!(
                "vault catalog migration history has version {version} where {} is expected",
                migration.version
            )));
        }
        if *checksum != migration.checksum() {
            return Err(Error::Internal(format!(
                "vault catalog migration {version} does not match the applied checksum"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: Migration = Migration { version: 1, sql: "CREATE TABLE one(id INTEGER);" };
    const TWO: Migration = Migration { version: 2, sql: "CREATE TABLE two(id INTEGER);" };

    fn table_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
            params![name],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn an_unversioned_catalog_keeps_its_rows_and_becomes_current() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(MIGRATIONS[0].sql).unwrap();
        conn.execute("UPDATE vault_meta SET value='7' WHERE key='sync_version'", []).unwrap();
        assert!(require_current(&conn).is_err());
        apply(&mut conn).unwrap();
        apply(&mut conn).unwrap();
        require_current(&conn).unwrap();
        let version: String = conn
            .query_row("SELECT value FROM vault_meta WHERE key='sync_version'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, "7");
    }

    #[test]
    fn a_changed_newer_or_gapped_history_is_refused() {
        let mut conn = Connection::open_in_memory().unwrap();
        apply_all(&mut conn, &[ONE, TWO]).unwrap();
        let newer = apply_all(&mut conn, &[ONE]).unwrap_err().to_string();
        assert!(newer.contains("newer than this release"), "{newer}");
        let changed = Migration { version: 1, sql: "CREATE TABLE other(id INTEGER);" };
        let checksum = apply_all(&mut conn, &[changed, TWO]).unwrap_err().to_string();
        assert!(checksum.contains("checksum"), "{checksum}");
        assert!(!table_exists(&conn, "other"));
        conn.execute("DELETE FROM catalog_migrations WHERE version=1", []).unwrap();
        let gap = apply_all(&mut conn, &[ONE, TWO]).unwrap_err().to_string();
        assert!(gap.contains("where 1 is expected"), "{gap}");
    }

    #[test]
    fn a_failed_migration_leaves_no_partial_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        let broken = Migration { version: 2, sql: "CREATE TABLE two(id INTEGER); SELECT * FROM missing;" };
        assert!(apply_all(&mut conn, &[ONE, broken]).is_err());
        assert!(table_exists(&conn, "one"));
        assert!(!table_exists(&conn, "two"));
        apply_all(&mut conn, &[ONE, TWO]).unwrap();
        assert!(table_exists(&conn, "two"));
    }
}
