use deser::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct ClueRequest {
    pub fragments: Vec<String>,
    pub close: Vec<String>,
    pub dropped: Vec<String>,
    pub limit: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ClueSource {
    pub name: String,
    pub url: Option<String>,
    #[ts(type = "number | null")]
    pub captured_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ClueCandidate {
    pub note_id: String,
    pub title: String,
    pub path: String,
    #[ts(type = "number")]
    pub updated_at_ms: i64,
    pub image: Option<String>,
    pub phrase: Option<String>,
    pub source: Option<ClueSource>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ClueResponse {
    pub candidates: Vec<ClueCandidate>,
    pub probably_absent: bool,
}
