use deser::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SourceHealth {
    Healthy,
    Failing {
        error: String,
        action: String,
        #[ts(type = "number")]
        failed_at_ms: i64,
    },
    Overdue { action: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SourceStatus {
    pub name: String,
    pub health: SourceHealth,
    pub running: bool,
    pub last_client: String,
    #[ts(type = "number | null")]
    pub last_success_at_ms: Option<i64>,
    #[ts(type = "number")]
    pub due_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SourceList {
    pub sources: Vec<SourceStatus>,
    pub collections: Vec<SourceCollection>,
}

/// The notes that came from one source, which is not always a scheduled one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SourceCollection {
    pub source: String,
    pub note_count: u32,
    #[ts(type = "number")]
    pub last_arrived_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct ClaimSourceRequest {
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SourceClaim {
    pub name: String,
    pub cursor: Option<String>,
    pub lease_id: String,
    #[ts(type = "number")]
    pub lease_expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ClaimSourceResponse {
    pub claim: Option<SourceClaim>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct CheckpointSourceRequest {
    pub lease_id: String,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SourceLease {
    #[ts(type = "number")]
    pub lease_expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct FinishSourceRequest {
    pub lease_id: String,
    pub cursor: Option<String>,
    #[ts(type = "number")]
    pub next_in_minutes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct FailSourceRequest {
    pub lease_id: String,
    pub error: String,
    pub action: String,
    #[ts(type = "number")]
    pub retry_in_minutes: u32,
}
