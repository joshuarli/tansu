use deser::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct RecoverNoteRequest {
    /// The epoch in which the client read or wrote this copy.
    pub epoch: String,
    /// The last revision of the note that the client saw in that epoch.
    #[ts(type = "number")]
    pub revision: i64,
    pub state: RecoveredState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[deser(deny_unknown_fields)]
pub enum RecoveredState {
    Live { path: String, content: String, source_hash: String },
    Deleted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum RecoverOutcome {
    /// The server keeps its own version, which already includes this copy or replaces it.
    Superseded,
    /// The copy is in the note, merged with later edits where they touch different text.
    Recovered,
    /// The copy and the server's version touch the same text; the copy is a conflict draft.
    Conflict,
    /// The note is deleted.
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct RecoverNoteResponse {
    pub outcome: RecoverOutcome,
}
