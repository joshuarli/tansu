use rusqlite::{OptionalExtension, ToSql, TransactionBehavior, params};

use crate::api_types::{ImportClaim, ImportRecord, ImportState, IngestOutcome};
use crate::catalog::{Catalog, generate_note_id, now_ms};
use crate::{Error, Result};

const LEASE_MS: i64 = 5 * 60 * 1000;
const FIRST_RETRY_MS: i64 = 60 * 1000;
const MAX_ATTEMPTS: u32 = 5;
const ANY_HOST: &str = "*";
const MAX_URL_BYTES: usize = 2048;
const COLUMNS: &str = "import_id, url, state, attempts, lease_expires_at_ms, outcome_json, error, created_at_ms, updated_at_ms";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportUrl {
    url: String,
    host: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidLink(pub &'static str);

impl std::fmt::Display for InvalidLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for InvalidLink {}

impl ImportUrl {
    pub fn parse(input: &str) -> std::result::Result<Self, InvalidLink> {
        let input = input.trim();
        let input = input.split_once('#').map_or(input, |(before, _)| before);
        if input.len() > MAX_URL_BYTES {
            return Err(InvalidLink("link is too long"));
        }
        if input.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(InvalidLink("link contains whitespace"));
        }
        let (scheme, rest) = input.split_once("://").ok_or(InvalidLink("link must start with http:// or https://"))?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            return Err(InvalidLink("link must start with http:// or https://"));
        }
        let end = rest.find(['/', '?']).unwrap_or(rest.len());
        let (authority, path) = rest.split_at(end);
        if authority.contains(['@', '\\']) {
            return Err(InvalidLink("link must not contain credentials"));
        }
        let authority = authority.to_ascii_lowercase();
        let host = match authority.rsplit_once(':') {
            Some((host, port)) if port.bytes().all(|byte| byte.is_ascii_digit()) => host,
            _ => authority.as_str(),
        };
        if host.is_empty() {
            return Err(InvalidLink("link has no host"));
        }
        let path = if path.is_empty() { "/" } else { path };
        Ok(Self { url: format!("{scheme}://{authority}{path}"), host: host.to_string() })
    }

    pub fn as_str(&self) -> &str {
        &self.url
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseStatus {
    Held,
    Finished(IngestOutcome),
    Lost,
}

impl Catalog {
    pub fn save_import(&mut self, link: &ImportUrl) -> Result<ImportRecord> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO imports(import_id, url, host, state, available_at_ms, created_at_ms, updated_at_ms)
             VALUES(?1, ?2, ?3, 'pending', ?4, ?4, ?4)
             ON CONFLICT(url) DO UPDATE SET state='pending', attempts=0, available_at_ms=?4, lease_id=NULL, lease_expires_at_ms=NULL, error=NULL, updated_at_ms=?4
             WHERE state='failed'",
            params![generate_note_id(), link.url, link.host, now],
        )?;
        let columns = self.conn.query_row(
            &format!("SELECT {COLUMNS} FROM imports WHERE url=?1"),
            params![link.url],
            import_columns,
        )?;
        columns.into_record()
    }

    pub fn import_record(&self, import_id: &str) -> Result<Option<ImportRecord>> {
        self.conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM imports WHERE import_id=?1"),
                params![import_id],
                import_columns,
            )
            .optional()?
            .map(ImportColumns::into_record)
            .transpose()
    }

    pub fn recent_imports(&self, limit: u32) -> Result<Vec<ImportRecord>> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM imports ORDER BY updated_at_ms DESC, import_id LIMIT ?1"
        ))?;
        let rows = statement.query_map(params![limit], import_columns)?.collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().map(ImportColumns::into_record).collect()
    }

    pub fn claim_import(&mut self, hosts: &[String], now: i64) -> Result<Option<ImportClaim>> {
        let placeholders = vec!["?"; hosts.len()].join(",");
        let lease_id = generate_note_id();
        let expires = now + LEASE_MS;
        let any_host = hosts.iter().any(|host| host == ANY_HOST);
        let mut values: Vec<&dyn ToSql> = vec![&lease_id, &expires, &now, &any_host];
        values.extend(hosts.iter().map(|host| host as &dyn ToSql));
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE imports SET state='failed', error='every attempt lost its lease', updated_at_ms=?1
             WHERE state='leased' AND lease_expires_at_ms<=?1 AND attempts>=?2",
            params![now, MAX_ATTEMPTS],
        )?;
        let claim = tx
            .query_row(
                &format!("UPDATE imports SET state='leased', attempts=attempts+1, lease_id=?1, lease_expires_at_ms=?2, updated_at_ms=?3
                 WHERE import_id=(
                   SELECT import_id FROM imports
                   WHERE (?4 OR host IN ({placeholders}))
                     AND ((state='pending' AND available_at_ms<=?3) OR (state='leased' AND lease_expires_at_ms<=?3))
                   ORDER BY available_at_ms, created_at_ms, import_id LIMIT 1)
                 RETURNING import_id, url, lease_id, lease_expires_at_ms"),
                values.as_slice(),
                |row| {
                    Ok(ImportClaim {
                        import_id: row.get(0)?,
                        url: row.get(1)?,
                        lease_id: row.get(2)?,
                        lease_expires_at_ms: row.get(3)?,
                    })
                },
            )
            .optional()?;
        tx.commit()?;
        Ok(claim)
    }

    pub fn import_lease(&self, import_id: &str, lease_id: &str) -> Result<LeaseStatus> {
        let row = self
            .conn
            .query_row(
                "SELECT state, outcome_json FROM imports WHERE import_id=?1 AND lease_id=?2",
                params![import_id, lease_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        match row {
            Some((state, _)) if state == "leased" => Ok(LeaseStatus::Held),
            Some((_, Some(outcome))) => Ok(LeaseStatus::Finished(deser_json::from_str(&outcome)?)),
            _ => Ok(LeaseStatus::Lost),
        }
    }

    pub fn finish_import(&mut self, import_id: &str, lease_id: &str, outcome: &IngestOutcome) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE imports SET state='done', outcome_json=?3, error=NULL, updated_at_ms=?4
             WHERE import_id=?1 AND lease_id=?2 AND state='leased'",
            params![import_id, lease_id, deser_json::to_string(outcome)?, now_ms()],
        )?;
        Ok(changed == 1)
    }

    pub fn fail_import(&mut self, import_id: &str, lease_id: &str, error: &str, retryable: bool) -> Result<bool> {
        let now = now_ms();
        let changed = self.conn.execute(
            "UPDATE imports SET
               state=CASE WHEN ?4 AND attempts<?5 THEN 'pending' ELSE 'failed' END,
               available_at_ms=?6 + (?7 << (2 * (attempts - 1))),
               error=?3, lease_id=NULL, lease_expires_at_ms=NULL, updated_at_ms=?6
             WHERE import_id=?1 AND lease_id=?2 AND state='leased'",
            params![import_id, lease_id, error, retryable, MAX_ATTEMPTS, now, FIRST_RETRY_MS],
        )?;
        Ok(changed == 1)
    }
}

struct ImportColumns {
    import_id: String,
    url: String,
    state: String,
    attempts: u32,
    lease_expires_at_ms: Option<i64>,
    outcome_json: Option<String>,
    error: Option<String>,
    created_at_ms: i64,
    updated_at_ms: i64,
}

fn import_columns(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImportColumns> {
    Ok(ImportColumns {
        import_id: row.get(0)?,
        url: row.get(1)?,
        state: row.get(2)?,
        attempts: row.get(3)?,
        lease_expires_at_ms: row.get(4)?,
        outcome_json: row.get(5)?,
        error: row.get(6)?,
        created_at_ms: row.get(7)?,
        updated_at_ms: row.get(8)?,
    })
}

impl ImportColumns {
    fn into_record(self) -> Result<ImportRecord> {
        let state = match (self.state.as_str(), self.lease_expires_at_ms, self.outcome_json, self.error) {
            ("pending", _, _, last_error) => ImportState::Pending { attempts: self.attempts, last_error },
            ("leased", Some(lease_expires_at_ms), _, _) => ImportState::Leased { lease_expires_at_ms },
            ("done", _, Some(outcome), _) => ImportState::Done { outcome: deser_json::from_str(&outcome)? },
            ("failed", _, _, Some(error)) => ImportState::Failed { error },
            _ => return Err(Error::Internal(format!("import {} has an invalid state", self.import_id))),
        };
        Ok(ImportRecord {
            import_id: self.import_id,
            url: self.url,
            state,
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> (tempfile::TempDir, Catalog) {
        let dir = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(&dir.path().join("vault.db")).unwrap();
        (dir, catalog)
    }

    fn hosts() -> Vec<String> {
        vec!["example.com".to_string()]
    }

    #[test]
    fn a_runner_that_reads_any_page_claims_any_link() {
        let (_dir, mut catalog) = catalog();
        let saved = save(&mut catalog, "https://example.com/a");
        let claim = catalog.claim_import(&["*".to_string()], now_ms()).unwrap().unwrap();
        assert_eq!(claim.import_id, saved.import_id);
        assert!(catalog.claim_import(&["*".to_string()], now_ms()).unwrap().is_none());
    }

    fn save(catalog: &mut Catalog, url: &str) -> ImportRecord {
        catalog.save_import(&ImportUrl::parse(url).unwrap()).unwrap()
    }

    #[test]
    fn links_are_normalized_and_unsafe_ones_are_refused() {
        let link = ImportUrl::parse(" HTTPS://Example.com:8443/A?b=C#part ").unwrap();
        assert_eq!(link.as_str(), "https://example.com:8443/A?b=C");
        assert_eq!(link.host, "example.com");
        assert_eq!(ImportUrl::parse("https://example.com").unwrap().as_str(), "https://example.com/");
        for bad in ["", "example.com", "javascript://x/", "file:///etc", "https://", "https://a@b.com/", "https://a b/"] {
            assert!(ImportUrl::parse(bad).is_err(), "{bad}");
        }
        assert!(ImportUrl::parse(&format!("https://example.com/{}", "a".repeat(2048))).is_err());
    }

    #[test]
    fn one_runner_holds_a_job_until_its_lease_expires() {
        let (_dir, mut catalog) = catalog();
        let saved = save(&mut catalog, "https://example.com/a");
        assert_eq!(save(&mut catalog, "https://example.com/a#x").import_id, saved.import_id);
        assert!(catalog.claim_import(&["other.com".to_string()], now_ms()).unwrap().is_none());
        let first = catalog.claim_import(&hosts(), now_ms()).unwrap().unwrap();
        assert!(catalog.claim_import(&hosts(), now_ms()).unwrap().is_none());
        let second = catalog.claim_import(&hosts(), first.lease_expires_at_ms).unwrap().unwrap();
        assert_eq!(second.import_id, first.import_id);
        let outcome = IngestOutcome::Unchanged { note_id: "n".into(), path: "n.md".into() };
        assert_eq!(catalog.import_lease(&first.import_id, &first.lease_id).unwrap(), LeaseStatus::Lost);
        assert!(!catalog.finish_import(&first.import_id, &first.lease_id, &outcome).unwrap());
        assert!(!catalog.fail_import(&first.import_id, &first.lease_id, "late", true).unwrap());
        assert!(catalog.finish_import(&second.import_id, &second.lease_id, &outcome).unwrap());
        assert_eq!(
            catalog.import_lease(&second.import_id, &second.lease_id).unwrap(),
            LeaseStatus::Finished(outcome.clone()),
        );
        assert_eq!(save(&mut catalog, "https://example.com/a").state, ImportState::Done { outcome });
        assert!(catalog.claim_import(&hosts(), i64::MAX / 2).unwrap().is_none());
    }

    #[test]
    fn a_slow_runner_can_finish_after_expiry_until_another_runner_claims() {
        let (_dir, mut catalog) = catalog();
        save(&mut catalog, "https://example.com/a");
        let claim = catalog.claim_import(&hosts(), now_ms()).unwrap().unwrap();
        catalog.conn.execute("UPDATE imports SET lease_expires_at_ms=1", []).unwrap();
        assert_eq!(catalog.import_lease(&claim.import_id, &claim.lease_id).unwrap(), LeaseStatus::Held);
        let outcome = IngestOutcome::Unchanged { note_id: "n".into(), path: "n.md".into() };
        assert!(catalog.finish_import(&claim.import_id, &claim.lease_id, &outcome).unwrap());
        assert!(catalog.claim_import(&hosts(), now_ms()).unwrap().is_none());
    }

    #[test]
    fn failures_back_off_then_stop_and_saving_again_requeues() {
        let (_dir, mut catalog) = catalog();
        let saved = save(&mut catalog, "https://example.com/a");
        let mut now = now_ms();
        for minutes in [1, 4, 16, 64] {
            let claim = catalog.claim_import(&hosts(), now).unwrap().unwrap();
            assert!(catalog.fail_import(&claim.import_id, &claim.lease_id, "offline", true).unwrap());
            now = now_ms() + minutes * 60 * 1000;
            assert!(catalog.claim_import(&hosts(), now - 5_000).unwrap().is_none());
        }
        let claim = catalog.claim_import(&hosts(), now).unwrap().unwrap();
        catalog.fail_import(&claim.import_id, &claim.lease_id, "offline", true).unwrap();
        let failed = catalog.import_record(&saved.import_id).unwrap().unwrap();
        assert_eq!(failed.state, ImportState::Failed { error: "offline".into() });
        let requeued = save(&mut catalog, "https://example.com/a");
        assert_eq!(requeued.state, ImportState::Pending { attempts: 0, last_error: None });
        let claim = catalog.claim_import(&hosts(), now_ms()).unwrap().unwrap();
        catalog.fail_import(&claim.import_id, &claim.lease_id, "private video", false).unwrap();
        assert!(catalog.claim_import(&hosts(), i64::MAX / 2).unwrap().is_none());
    }

    #[test]
    fn a_runner_that_keeps_dying_does_not_hold_a_job_forever() {
        let (_dir, mut catalog) = catalog();
        let saved = save(&mut catalog, "https://example.com/a");
        let mut now = now_ms();
        for _ in 0..MAX_ATTEMPTS {
            now = catalog.claim_import(&hosts(), now).unwrap().unwrap().lease_expires_at_ms;
        }
        assert!(catalog.claim_import(&hosts(), now).unwrap().is_none());
        let state = catalog.import_record(&saved.import_id).unwrap().unwrap().state;
        assert!(matches!(state, ImportState::Failed { .. }), "{state:?}");
    }
}
