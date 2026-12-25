mod clue;
mod epoch;
mod hunt;
mod ingest;
mod source;
mod telemetry;

use deser::{Deserialize, Serialize};
use std::ops::RangeInclusive;
use ts_rs::TS;

pub use clue::{ClueCandidate, CluePassage, ClueRequest, ClueResponse, ClueSource};
pub use epoch::{RecoverNoteRequest, RecoverNoteResponse, RecoverOutcome, RecoveredState};
pub use hunt::{HuntNote, HuntQuery, SearchHunt, SearchHuntResponse};
pub use ingest::{
    ClaimImportRequest, ClaimImportResponse, ClientInfo, ClientScope, CompleteImportRequest,
    FailImportRequest, ImportClaim, ImportRecord, ImportState, IngestItem, IngestOutcome,
    IngestRequest, IngestResponse, KnownItems, KnownItemsRequest, SaveLinkRequest, TagSuggestions,
};
pub use source::{
    CheckpointSourceRequest, ClaimSourceRequest, ClaimSourceResponse, FailSourceRequest,
    FinishSourceRequest, SourceClaim, SourceCollection, SourceHealth, SourceLease, SourceList, SourceStatus,
};
pub use telemetry::{
    BrowserErrorCode, BrowserEvent, BrowserKind, BrowserLoss, BrowserMeasure, BrowserOperation, BrowserOutcome,
    BrowserReport, BrowserReportResponse, BrowserTrace,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct NoteMeta {
    pub note_id: String,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    #[ts(type = "number")]
    pub seq: i64,
    pub content_hash: String,
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct RevisionMeta {
    #[ts(type = "number")]
    pub event_id: i64,
    pub note_id: String,
    #[ts(type = "number")]
    pub seq: i64,
    pub kind: NoteEventKind,
    pub source: NoteEventSource,
    pub content_hash: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "snake_case")]
#[ts(rename_all = "snake_case")]
pub enum NoteEventKind {
    Baseline,
    Create,
    Import,
    Save,
    Rename,
    Delete,
    ExternalEdit,
    ExternalRename,
    ExternalDelete,
    ConflictRecovery,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "snake_case")]
#[ts(rename_all = "snake_case")]
pub enum NoteEventSource {
    User,
    Import,
    External,
    Repair,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ConflictDraftMeta {
    #[ts(type = "number")]
    pub draft_id: i64,
    pub note_id: String,
    #[ts(type = "number")]
    pub base_seq: i64,
    pub base_hash: String,
    pub content_hash: String,
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(default)]
pub struct Settings {
    pub excluded_folders: Vec<String>,
    pub search_title_weight: f32,
    pub search_heading_weight: f32,
    pub search_tag_weight: f32,
    pub search_content_weight: f32,
    pub recency_boost: f32,
    #[ts(type = "number")]
    pub autosave_delay_ms: u64,
    #[ts(type = "number")]
    pub undo_stack_max: usize,
    pub image_webp_quality: f32,
    pub search_journal: bool,
}

pub const AUTOSAVE_DELAY_MS_RANGE: RangeInclusive<u64> = 150..=3_600_000;
pub const UNDO_STACK_MAX_RANGE: RangeInclusive<usize> = 20..=10_000;
pub const IMAGE_WEBP_QUALITY_RANGE: RangeInclusive<f32> = 0.1..=1.0;
pub const SEARCH_WEIGHT_RANGE: RangeInclusive<f32> =
    0.0..=tansu_search_policy::SearchWeightPolicy::MAX;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidSettings(String);

impl InvalidSettings {
    pub fn message(&self) -> &str {
        &self.0
    }

    pub fn into_message(self) -> String {
        self.0
    }
}

impl std::fmt::Display for InvalidSettings {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for InvalidSettings {}

#[derive(Debug, Clone)]
pub struct ValidatedSettings(Settings);

impl ValidatedSettings {
    pub fn as_settings(&self) -> &Settings {
        &self.0
    }

    pub fn into_settings(self) -> Settings {
        self.0
    }

    #[must_use]
    pub fn with_search_journal(mut self, enabled: bool) -> Self {
        self.0.search_journal = enabled;
        self
    }
}

impl TryFrom<Settings> for ValidatedSettings {
    type Error = InvalidSettings;

    fn try_from(settings: Settings) -> Result<Self, Self::Error> {
        for folder in &settings.excluded_folders {
            if folder.is_empty()
                || folder == "."
                || folder == ".."
                || folder.contains(['/', '\\', '\0'])
            {
                return Err(InvalidSettings(format!(
                    "excludedFolders entries must be single folder names, got {folder:?}"
                )));
            }
        }
        check_range(
            "autosaveDelayMs",
            settings.autosave_delay_ms,
            &AUTOSAVE_DELAY_MS_RANGE,
        )?;
        check_range("undoStackMax", settings.undo_stack_max, &UNDO_STACK_MAX_RANGE)?;
        check_range(
            "imageWebpQuality",
            settings.image_webp_quality,
            &IMAGE_WEBP_QUALITY_RANGE,
        )?;
        check_range("searchTitleWeight", settings.search_title_weight, &SEARCH_WEIGHT_RANGE)?;
        check_range(
            "searchHeadingWeight",
            settings.search_heading_weight,
            &SEARCH_WEIGHT_RANGE,
        )?;
        check_range("searchTagWeight", settings.search_tag_weight, &SEARCH_WEIGHT_RANGE)?;
        check_range(
            "searchContentWeight",
            settings.search_content_weight,
            &SEARCH_WEIGHT_RANGE,
        )?;
        check_range("recencyBoost", settings.recency_boost, &SEARCH_WEIGHT_RANGE)?;
        Ok(Self(settings))
    }
}

fn check_range<T>(field: &str, value: T, range: &RangeInclusive<T>) -> Result<(), InvalidSettings>
where
    T: PartialOrd + std::fmt::Display,
{
    if range.contains(&value) {
        Ok(())
    } else {
        Err(InvalidSettings(format!(
            "{field} must be a finite value between {} and {}, got {value}",
            range.start(),
            range.end()
        )))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct AppVaultSettings {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct AppAuthSettings {
    pub external_origin: String,
    pub rp_id: String,
    pub rp_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct AppSettings {
    pub vaults: Vec<AppVaultSettings>,
    pub auth: Option<AppAuthSettings>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2AppSettingsResponse {
    pub settings: Option<AppSettings>,
    pub restart_required: bool,
}

impl Default for Settings {
    fn default() -> Self {
        let weights = tansu_search_policy::SearchWeightPolicy::DEFAULT;
        Self {
            excluded_folders: Vec::new(),
            search_title_weight: weights.title,
            search_heading_weight: weights.headings,
            search_tag_weight: weights.tags,
            search_content_weight: weights.content,
            recency_boost: weights.recency_boost,
            autosave_delay_ms: 900,
            undo_stack_max: 200,
            image_webp_quality: 0.85,
            search_journal: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SearchStatus {
    pub dirty: bool,
    pub degraded: bool,
    pub unindexed_oversize_notes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct TextEdit {
    pub start: TextPosition,
    pub end: TextPosition,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct TextPosition {
    #[ts(type = "number")]
    pub line: usize,
    #[ts(type = "number")]
    pub character: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(tag = "code", rename_all = "snake_case")]
#[ts(tag = "code", rename_all = "snake_case")]
pub enum ApiErrorKind {
    PathInvalid {
        reason: PathValidationReason,
    },
    PathCollision {
        path: String,
    },
    NoteNotFound {
        note_id: String,
    },
    UnresolvedNote {
        note_id: String,
        reason: UnresolvedReason,
    },
    BadRequest {
        message: String,
    },
    Internal {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "snake_case")]
#[ts(rename_all = "snake_case")]
pub enum PathValidationReason {
    Empty,
    Absolute,
    Traversal,
    DotTansu,
    NotMarkdown,
    NestedVault,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "snake_case")]
#[ts(rename_all = "snake_case")]
pub enum UnresolvedReason {
    CaseFoldCollision,
    InvalidUtf8,
    MissingSnapshot,
    CorruptSnapshot,
    FileCatalogMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2VaultMeta {
    pub vault_id: String,
    pub name: String,
    #[deser(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2BootstrapResponse {
    #[ts(type = "number")]
    pub api_version: u32,
    pub server_instance_id: String,
    pub vaults: Vec<V2VaultMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2SkippedEntry {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2VaultBootstrapResponse {
    pub vault: V2VaultMeta,
    /// Changes when the vault continues from a restored copy.
    pub epoch: String,
    /// The last event that `notes` includes. Later changes are in the event stream after it.
    #[ts(type = "number")]
    pub event_version: u64,
    pub notes: Vec<V2NoteMeta>,
    pub settings: Settings,
    pub search_status: SearchStatus,
    pub skipped_entries: Vec<V2SkippedEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2NoteMeta {
    pub note_id: String,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    #[ts(type = "number")]
    pub revision: i64,
    pub source_hash: String,
    pub disk_hash: String,
    #[ts(type = "number")]
    pub source_hash_format_version: u16,
    #[ts(type = "number")]
    pub disk_hash_format_version: u16,
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2NoteDocument {
    pub meta: V2NoteMeta,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2LinkedNote {
    pub note_id: String,
    pub path: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2NotePreview {
    pub note_id: String,
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2NotePrecondition {
    #[ts(type = "number")]
    pub base_revision: i64,
    pub base_source_hash: String,
    pub base_disk_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2CreateNoteRequest {
    pub mutation_id: String,
    /// 32 lowercase hexadecimal digits chosen by the client. The server chooses one when it is absent.
    #[deser(default, skip_serializing_if = Option::is_none)]
    #[ts(optional)]
    pub note_id: Option<String>,
    pub path: String,
    pub content: String,
    pub source_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct ReadNotesRequest {
    pub note_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ReadNotesResponse {
    pub documents: Vec<V2NoteDocument>,
    /// Notes that cannot be read. Opening one alone returns the reason.
    pub unavailable: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2SaveNoteRequest {
    pub mutation_id: String,
    pub precondition: V2NotePrecondition,
    pub content: String,
    pub source_hash: String,
    #[deser(default, skip_serializing_if = is_false)]
    #[ts(as = "Option<bool>", optional)]
    pub merge: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2SaveNoteDeltaRequest {
    pub mutation_id: String,
    pub precondition: V2NotePrecondition,
    pub source_hash: String,
    pub edits: Vec<TextEdit>,
    #[deser(default, skip_serializing_if = is_false)]
    #[ts(as = "Option<bool>", optional)]
    pub merge: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2RenameNoteRequest {
    pub mutation_id: String,
    pub precondition: V2NotePrecondition,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2DeleteNoteRequest {
    pub mutation_id: String,
    pub precondition: V2NotePrecondition,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2RestoreRevisionRequest {
    pub mutation_id: String,
    pub precondition: V2NotePrecondition,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2RestoreConflictRequest {
    pub mutation_id: String,
    pub precondition: V2NotePrecondition,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2ConflictDraftMeta {
    #[ts(type = "number")]
    pub draft_id: i64,
    pub note_id: String,
    #[ts(type = "number")]
    pub base_revision: i64,
    pub base_source_hash: String,
    pub source_hash: String,
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2ConflictDraftDocument {
    pub draft: V2ConflictDraftMeta,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2RevisionMeta {
    #[ts(type = "number")]
    pub revision: i64,
    pub note_id: String,
    pub kind: NoteEventKind,
    pub source: NoteEventSource,
    pub source_hash: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2RevisionDocument {
    pub revision: V2RevisionMeta,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2SettingsRequest {
    pub mutation_id: String,
    pub settings: Settings,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2SettingsResponse {
    pub mutation_id: String,
    pub settings: Settings,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2ImageUploadResponse {
    pub mutation_id: String,
    pub name: String,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum V2MutationOutcome {
    Accepted { result: Option<V2NoteMeta> },
    PendingMaterialization {
        operation_id: String,
    },
    Conflict {
        current: Box<V2NoteDocument>,
        draft: V2ConflictDraftMeta,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2MutationResponse {
    pub mutation_id: String,
    pub outcome: V2MutationOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "snake_case")]
#[ts(rename_all = "snake_case")]
pub enum V2SearchMode {
    Default,
    TypoOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum V2SearchOverlay {
    Saved {
        note_id: String,
        #[ts(type = "number")]
        base_revision: i64,
        base_source_hash: String,
        #[ts(type = "number")]
        local_revision: u64,
        title: String,
        path: String,
        content: String,
    },
    New {
        local_id: String,
        #[ts(type = "number")]
        local_revision: u64,
        title: String,
        path: String,
        content: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[deser(deny_unknown_fields)]
pub struct V2SearchRequest {
    pub query: String,
    pub mode: V2SearchMode,
    pub limit: u16,
    pub overlays: Vec<V2SearchOverlay>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2ExcerptRange {
    #[ts(type = "number")]
    pub start_utf16: u32,
    #[ts(type = "number")]
    pub end_utf16: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2SourceRange {
    #[ts(type = "number")]
    pub start_utf16: u32,
    #[ts(type = "number")]
    pub end_utf16: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum V2SearchHitIdentity {
    Canonical {
        note_id: String,
        #[ts(type = "number")]
        revision: i64,
        source_hash: String,
    },
    SavedOverlay {
        note_id: String,
        #[ts(type = "number")]
        local_revision: u64,
        source_hash: String,
    },
    NewLocalDraft {
        local_id: String,
        #[ts(type = "number")]
        local_revision: u64,
        source_hash: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2SearchHit {
    pub identity: V2SearchHitIdentity,
    pub title: String,
    pub path: String,
    pub score: f32,
    pub excerpt: String,
    pub excerpt_ranges: Vec<V2ExcerptRange>,
    pub source_range: Option<V2SourceRange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[deser(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum V2OverlayCoverage {
    Complete,
    Partial { skipped_note_count: u16 },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2SearchResponse {
    pub hits: Vec<V2SearchHit>,
    pub overlay_coverage: V2OverlayCoverage,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum V2ServerEventUpdate {
    Ready,
    VaultChanged { notes: Vec<V2NoteMeta> },
    NoteChanged { note: V2NoteMeta },
    NoteDeleted { note_id: String },
    SearchChanged { dirty: bool, degraded: bool },
    ResyncRequired,
}

#[derive(Debug, Clone, Serialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2ServerEvent {
    #[ts(type = "number")]
    event_version: u64,
    resync_required: bool,
    update: V2ServerEventUpdate,
}

impl V2ServerEvent {
    pub fn new(event_version: u64, update: V2ServerEventUpdate) -> Self {
        let resync_required = matches!(update, V2ServerEventUpdate::ResyncRequired);
        Self {
            event_version,
            resync_required,
            update,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct V2ApiErrorResponse {
    pub error: V2ApiErrorKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[deser(
    tag = "code",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(tag = "code", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum V2ApiErrorKind {
    ApiVersionUnsupported {
        requested_version: Option<u32>,
        supported_version: u32,
    },
    VaultNotFound {
        vault_id: String,
    },
    VaultUnavailable {
        vault_id: String,
        message: String,
    },
    ServerInstanceMismatch {
        expected: String,
        received: String,
    },
    EpochChanged {
        epoch: String,
    },
    MutationIdReuse {
        mutation_id: String,
    },
    PathInvalid {
        reason: PathValidationReason,
    },
    PathCollision {
        path: String,
    },
    NoteNotFound {
        note_id: String,
    },
    NoteIdTaken {
        note_id: String,
    },
    RevisionNotFound {
        note_id: String,
        #[ts(type = "number")]
        revision: i64,
    },
    ConflictDraftNotFound {
        note_id: String,
        #[ts(type = "number")]
        draft_id: i64,
    },
    AssetNotFound {
        name: String,
    },
    ImportLeaseLost {
        import_id: String,
    },
    SourceLeaseLost {
        source: String,
    },
    SaveConflict {
        current: Box<V2NoteDocument>,
        draft: V2ConflictDraftMeta,
    },
    UnresolvedNote {
        note_id: String,
        reason: UnresolvedReason,
    },
    PendingMaterialization {
        note_id: String,
        operation_id: String,
    },
    SourceHashMismatch {
        expected: String,
        received: String,
    },
    DiskHashMismatch {
        expected: String,
        received: String,
    },
    RevisionMismatch {
        #[ts(type = "number")]
        expected: i64,
        #[ts(type = "number")]
        received: i64,
    },
    RequestTooLarge {
        limit_bytes: u32,
    },
    AuthRequired,
    Forbidden,
    CsrfRejected,
    OriginRejected,
    RateLimited {
        retry_after_ms: u32,
    },
    NotImplemented,
    BadRequest {
        message: String,
    },
    Internal {
        request_id: String,
    },
}

#[cfg(test)]
mod v2_tests {
    use super::{V2ApiErrorKind, V2ServerEvent, V2ServerEventUpdate};
    use deser_value::value as json;

    #[test]
    fn v2_error_uses_code_discriminator_and_camel_case_fields() {
        let error = V2ApiErrorKind::MutationIdReuse {
            mutation_id: "mutation-1".to_string(),
        };

        assert_eq!(
            deser_value::to_value(&error).unwrap(),
            json!({"code": "mutation_id_reuse", "mutationId": "mutation-1"})
        );

        let unavailable = V2ApiErrorKind::VaultUnavailable {
            vault_id: "vault-1".to_string(),
            message: "broken".to_string(),
        };
        assert_eq!(
            deser_value::to_value(&unavailable).unwrap(),
            json!({"code": "vault_unavailable", "vaultId": "vault-1", "message": "broken"})
        );
    }

    #[test]
    fn resync_flag_tracks_the_event_update_variant() {
        let ordinary = V2ServerEvent::new(7, V2ServerEventUpdate::Ready);
        let resync = V2ServerEvent::new(8, V2ServerEventUpdate::ResyncRequired);

        assert_eq!(
            deser_value::to_value(&ordinary).unwrap(),
            json!({
                "eventVersion": 7,
                "resyncRequired": false,
                "update": {"kind": "ready"}
            })
        );
        assert_eq!(
            deser_value::to_value(&resync).unwrap(),
            json!({
                "eventVersion": 8,
                "resyncRequired": true,
                "update": {"kind": "resyncRequired"}
            })
        );
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn defaults_and_range_boundaries_are_valid() {
        assert!(ValidatedSettings::try_from(Settings::default()).is_ok());
        let low = Settings {
            autosave_delay_ms: *AUTOSAVE_DELAY_MS_RANGE.start(),
            undo_stack_max: *UNDO_STACK_MAX_RANGE.start(),
            image_webp_quality: *IMAGE_WEBP_QUALITY_RANGE.start(),
            search_title_weight: *SEARCH_WEIGHT_RANGE.start(),
            ..Settings::default()
        };
        assert!(ValidatedSettings::try_from(low).is_ok());
        let high = Settings {
            autosave_delay_ms: *AUTOSAVE_DELAY_MS_RANGE.end(),
            undo_stack_max: *UNDO_STACK_MAX_RANGE.end(),
            image_webp_quality: *IMAGE_WEBP_QUALITY_RANGE.end(),
            recency_boost: *SEARCH_WEIGHT_RANGE.end(),
            ..Settings::default()
        };
        assert!(ValidatedSettings::try_from(high).is_ok());
    }

    #[test]
    fn serialized_representation_is_unchanged() {
        let value = deser_value::to_value(&Settings::default()).unwrap();
        assert_eq!(value["autosaveDelayMs"], 900);
        assert_eq!(value["undoStackMax"], 200);
        assert_eq!(value["excludedFolders"], deser_value::value!([]));
        assert!(value["imageWebpQuality"].as_f64().is_some());
    }

    #[test]
    fn rejection_names_the_offending_field() {
        let error = ValidatedSettings::try_from(Settings {
            search_tag_weight: f32::NAN,
            ..Settings::default()
        })
        .unwrap_err();
        assert!(error.message().contains("searchTagWeight"), "{error}");
    }
}

#[cfg(test)]
mod wire_format_tests {
    use super::*;

    #[test]
    fn default_settings_serialize_to_the_stored_json() {
        let text = r#"{"excludedFolders":[],"searchTitleWeight":10.0,"searchHeadingWeight":5.0,"searchTagWeight":2.0,"searchContentWeight":1.0,"recencyBoost":0.0,"autosaveDelayMs":900,"undoStackMax":200,"imageWebpQuality":0.85,"searchJournal":false}"#;
        assert_eq!(deser_json::to_string(&Settings::default()).unwrap(), text);
        let parsed: Settings = deser_json::from_str(text).unwrap();
        assert_eq!(deser_json::to_string(&parsed).unwrap(), text);
    }

    #[test]
    fn internally_tagged_variants_round_trip_through_their_wire_text() {
        let overlay = r#"{"kind":"saved","noteId":"n","baseRevision":3,"baseSourceHash":"h","localRevision":2,"title":"t","path":"p.md","content":"c"}"#;
        let parsed: V2SearchOverlay = deser_json::from_str(overlay).unwrap();
        assert_eq!(deser_json::to_string(&parsed).unwrap(), overlay);

        let coverage = r#"{"status":"partial","skippedNoteCount":4}"#;
        let parsed: V2OverlayCoverage = deser_json::from_str(coverage).unwrap();
        assert_eq!(deser_json::to_string(&parsed).unwrap(), coverage);
        assert_eq!(deser_json::to_string(&V2OverlayCoverage::Complete).unwrap(), r#"{"status":"complete"}"#);
    }

    #[test]
    fn unknown_fields_are_rejected_where_denied() {
        assert!(deser_json::from_str::<TextPosition>(r#"{"line":1,"character":2,"extra":3}"#).is_err());
        assert!(deser_json::from_str::<AppSettings>(r#"{"vaults":[],"auth":null,"extra":1}"#).is_err());
        let settings: AppSettings = deser_json::from_str(r#"{"vaults":[],"auth":null}"#).unwrap();
        assert_eq!(deser_json::to_string(&settings).unwrap(), r#"{"vaults":[],"auth":null}"#);
    }
}
