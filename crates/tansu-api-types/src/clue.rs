use deser::{Deserialize, Serialize};
use ts_rs::TS;

use crate::V2SourceRange;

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
pub struct CluePassage {
    pub text: String,
    pub source_range: V2SourceRange,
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
    #[ts(type = "number")]
    pub revision: i64,
    pub image: Option<CluePassage>,
    pub phrase: Option<CluePassage>,
    pub source: Option<ClueSource>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ClueResponse {
    pub candidates: Vec<ClueCandidate>,
    pub words: Vec<String>,
    pub probably_absent: bool,
}
