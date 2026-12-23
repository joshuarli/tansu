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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct HuntOpened {
    pub note_id: String,
    #[ts(type = "number")]
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct SearchHunt {
    pub queries: Vec<HuntQuery>,
    pub opened: Option<HuntOpened>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SearchHuntResponse {
    pub recorded: bool,
}
