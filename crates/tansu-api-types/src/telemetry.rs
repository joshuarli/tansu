use deser::{Deserialize, Serialize};
use ts_rs::TS;

macro_rules! labels {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $label:tt,)+ }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
        pub enum $name {
            $(#[deser(rename = $label)] #[ts(rename = $label)] $variant,)+
        }

        impl $name {
            pub fn label(self) -> &'static str {
                match self {
                    $(Self::$variant => $label,)+
                }
            }
        }
    };
}

labels! {
    /// What the web app measures. The names go to Stats as they are.
    BrowserOperation {
        Start = "web.start",
        StartOffline = "web.start.offline",
        Search = "web.search",
        SearchOffline = "web.search.offline",
        Hunt = "web.hunt",
        NoteOpen = "web.note.open",
        NoteFetch = "web.note.fetch",
        Interaction = "web.interaction",
        LongTask = "web.long_task",
        Checkpoint = "web.checkpoint",
        Sync = "web.sync",
        SyncOffline = "web.sync.offline",
        SyncWaiting = "web.sync.waiting",
        SyncConflict = "web.sync.conflict",
        SyncRefused = "web.sync.refused",
        Reconnect = "web.reconnect",
        Request = "web.request",
        Photo = "web.photo",
        Storage = "web.storage",
        Action = "web.action",
        Error = "web.error",
    }
}

labels! {
    BrowserOutcome {
        Ok = "ok",
        Cancelled = "cancelled",
        Failed = "failed",
    }
}

labels! {
    BrowserErrorCode {
        Error = "client.error",
        TypeError = "client.type_error",
        RangeError = "client.range_error",
        ReferenceError = "client.reference_error",
        SyntaxError = "client.syntax_error",
        DomException = "client.dom_exception",
        AggregateError = "client.aggregate_error",
        Other = "client.other",
        StorageUnavailable = "storage.unavailable",
        StorageQuota = "storage.quota",
        StorageTransaction = "storage.transaction",
        StorageCorrupt = "storage.corrupt",
        ApiUnreachable = "api.unreachable",
        ApiSignedOut = "api.signed_out",
        ApiRefused = "api.refused",
        ApiIncompatible = "api.incompatible",
        SyncStalled = "sync.stalled",
        SyncConflict = "sync.conflict",
        SyncRefused = "sync.refused",
        NoteUnavailable = "note.unavailable",
        PhotoUnreadable = "photo.unreadable",
        PhotoRefused = "photo.refused",
    }
}

labels! {
    BrowserMeasure {
        Added = "added",
        Asset = "asset",
        BusyMs = "busy_ms",
        Candidates = "candidates",
        Column = "column",
        DelayMs = "delay_ms",
        Dropped = "dropped",
        Kept = "kept",
        Line = "line",
        Looks = "looks",
        Notes = "notes",
        Offline = "offline",
        Persisted = "persisted",
        QuotaBytes = "quota_bytes",
        Rank = "rank",
        Searches = "searches",
        Status = "status",
        UsedBytes = "used_bytes",
        Worker = "worker",
    }
}

labels! {
    BrowserKind {
        ChromiumPhone = "web-chromium-phone",
        ChromiumDesktop = "web-chromium-desktop",
        WebkitPhone = "web-webkit-phone",
        WebkitDesktop = "web-webkit-desktop",
        GeckoPhone = "web-gecko-phone",
        GeckoDesktop = "web-gecko-desktop",
        Other = "web-other",
    }
}

/// Joins a request to what the server records about it. Both parts are random.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct BrowserTrace {
    pub trace_id: String,
    pub span_id: String,
}

/// Holds only labels from closed sets, numbers, and random identifiers, so that nothing a person
/// wrote can be in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct BrowserEvent {
    /// 32 lowercase hexadecimal digits. Sending an event again does not count it twice.
    pub id: String,
    /// The time since the event by the browser's clock, which need not agree with the server's.
    #[ts(type = "number")]
    pub age_ms: u64,
    pub operation: BrowserOperation,
    pub outcome: BrowserOutcome,
    /// Given exactly when the outcome is `failed`.
    pub code: Option<BrowserErrorCode>,
    #[ts(type = "number")]
    pub duration_ms: u64,
    #[ts(type = "Array<[BrowserMeasure, number]>")]
    pub work: Vec<(BrowserMeasure, u64)>,
    pub trace: Option<BrowserTrace>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(deny_unknown_fields)]
pub struct BrowserLoss {
    /// 32 lowercase hexadecimal digits. Sending a loss again does not count it twice.
    pub id: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct BrowserReport {
    /// The release of the running page, which the service worker can keep after a deployment.
    pub release: String,
    pub browser: BrowserKind,
    /// The events that this browser lost since it last reported a loss.
    pub lost: Option<BrowserLoss>,
    pub events: Vec<BrowserEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct BrowserReportResponse {
    /// False when this server reports to no Stats service, so the browser can stop measuring.
    pub accepted: bool,
}
