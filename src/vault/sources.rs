use super::{V2Result, V2VaultError, VaultRuntime};
use super::ingest::{bad_request, is_source_name};
use crate::api_types::{
    CheckpointSourceRequest, FailSourceRequest, FinishSourceRequest, SourceClaim, SourceLease,
    SourceList, V2ApiErrorKind,
};
use crate::catalog::now_ms;

const MAX_CLAIM_SOURCES: usize = 32;
const MAX_CURSOR_BYTES: usize = 64 * 1024;
const MAX_ERROR_CHARS: usize = 500;
const MAX_ACTION_CHARS: usize = 200;
const MAX_WAIT_MINUTES: u32 = 30 * 24 * 60;

impl VaultRuntime {
    pub fn sources(&self) -> V2Result<SourceList> {
        let catalog = self.lock_catalog();
        Ok(SourceList { sources: catalog.sources(now_ms())?, collections: catalog.source_collections()? })
    }

    pub fn claim_source(&self, names: &[String], client: &str) -> V2Result<Option<SourceClaim>> {
        if names.is_empty() || names.len() > MAX_CLAIM_SOURCES || !names.iter().all(|name| is_source_name(name)) {
            return Err(bad_request("a claim must name 1 to 32 sources in lowercase letters, digits or hyphens"));
        }
        Ok(self.lock_catalog().claim_source(names, client, now_ms())?)
    }

    pub fn checkpoint_source(&self, name: &str, request: &CheckpointSourceRequest) -> V2Result<SourceLease> {
        let cursor = checked_cursor(request.cursor.as_deref())?;
        self.lock_catalog()
            .checkpoint_source(name, &request.lease_id, cursor, now_ms())?
            .map(|lease_expires_at_ms| SourceLease { lease_expires_at_ms })
            .ok_or_else(|| lease_lost(name))
    }

    pub fn finish_source(&self, name: &str, request: &FinishSourceRequest) -> V2Result<()> {
        let cursor = checked_cursor(request.cursor.as_deref())?;
        let now = now_ms();
        let due = now + wait_ms(request.next_in_minutes)?;
        held(name, self.lock_catalog().finish_source(name, &request.lease_id, cursor, now, due)?)
    }

    pub fn fail_source(&self, name: &str, request: &FailSourceRequest) -> V2Result<()> {
        let error = shortened(&request.error, MAX_ERROR_CHARS);
        let action = shortened(&request.action, MAX_ACTION_CHARS);
        if error.is_empty() || action.is_empty() {
            return Err(bad_request("a failed source needs an error and an action"));
        }
        let now = now_ms();
        let due = now + wait_ms(request.retry_in_minutes)?;
        held(name, self.lock_catalog().fail_source(name, &request.lease_id, &error, &action, now, due)?)
    }

    pub fn forget_source(&self, name: &str) -> V2Result<()> {
        Ok(self.lock_catalog().forget_source(name)?)
    }
}

fn checked_cursor(cursor: Option<&str>) -> V2Result<Option<&str>> {
    if cursor.is_some_and(|cursor| cursor.len() > MAX_CURSOR_BYTES) {
        return Err(bad_request("a cursor must be at most 64 KiB"));
    }
    Ok(cursor)
}

fn wait_ms(minutes: u32) -> V2Result<i64> {
    if !(1..=MAX_WAIT_MINUTES).contains(&minutes) {
        return Err(bad_request("the next run must be 1 minute to 30 days away"));
    }
    Ok(i64::from(minutes) * 60 * 1000)
}

fn shortened(text: &str, max_chars: usize) -> String {
    text.trim().chars().take(max_chars).collect()
}

fn held(name: &str, held: bool) -> V2Result<()> {
    if held { Ok(()) } else { Err(lease_lost(name)) }
}

fn lease_lost(name: &str) -> V2VaultError {
    V2VaultError::Api(V2ApiErrorKind::SourceLeaseLost { source: name.to_string() })
}
