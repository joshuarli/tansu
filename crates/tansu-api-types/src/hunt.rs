use deser::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct HuntQuery {
    pub query: String,
    #[ts(type = "number")]
    pub at_ms: i64,
    pub shown: Vec<String>,
    /// The notes this search asked for more of.
    pub close: Vec<String>,
    /// The notes this search left out.
    pub dropped: Vec<String>,
    /// The browser searched its own copy, which matches only exact words.
    pub offline: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct HuntNote {
    pub note_id: String,
    #[ts(type = "number")]
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct SearchHunt {
    #[ts(type = "number")]
    pub started_at_ms: i64,
    pub queries: Vec<HuntQuery>,
    /// The notes that were looked at without opening them.
    pub looked: Vec<HuntNote>,
    pub opened: Option<HuntNote>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SearchHuntResponse {
    pub recorded: bool,
}
