use super::{V2Result, V2VaultError, VaultRuntime};
use crate::api_types::{SearchHunt, SearchHuntResponse, V2ApiErrorKind};

const MAX_QUERIES: usize = 64;
const MAX_QUERY_BYTES: usize = 1024;
const MAX_SHOWN: usize = 20;
const MAX_JUDGED: usize = 64;
const MAX_LOOKED: usize = 64;
const MAX_NOTE_ID_BYTES: usize = 64;

impl VaultRuntime {
    pub fn record_hunt(&self, hunt: &SearchHunt) -> V2Result<SearchHuntResponse> {
        validate_hunt(hunt)
            .map_err(|message| V2VaultError::Api(V2ApiErrorKind::BadRequest { message: message.to_string() }))?;
        let mut catalog = self.lock_catalog();
        let recorded = catalog.settings()?.search_journal;
        if recorded {
            catalog.record_hunt(hunt)?;
        }
        Ok(SearchHuntResponse { recorded })
    }
}

fn validate_hunt(hunt: &SearchHunt) -> Result<(), &'static str> {
    if hunt.queries.is_empty() || hunt.queries.len() > MAX_QUERIES {
        return Err("a hunt has 1 to 64 queries");
    }
    for query in &hunt.queries {
        if query.query.is_empty() || query.query.len() > MAX_QUERY_BYTES {
            return Err("a hunt query has 1 to 1024 bytes");
        }
        if query.shown.len() > MAX_SHOWN {
            return Err("a hunt query lists at most 20 shown notes");
        }
        if query.close.len() > MAX_JUDGED || query.dropped.len() > MAX_JUDGED {
            return Err("a hunt query lists at most 64 close and 64 dropped notes");
        }
    }
    if hunt.looked.len() > MAX_LOOKED {
        return Err("a hunt lists at most 64 looks");
    }
    let listed = hunt.queries.iter().flat_map(|query| query.shown.iter().chain(&query.close).chain(&query.dropped));
    let visited = hunt.looked.iter().chain(&hunt.opened).map(|note| &note.note_id);
    if listed.chain(visited).any(|id| id.is_empty() || id.len() > MAX_NOTE_ID_BYTES) {
        return Err("a hunt names notes by their identifier");
    }
    Ok(())
}
