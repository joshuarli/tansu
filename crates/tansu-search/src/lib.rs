mod clues;
mod error;
mod index;
mod overlay;
mod schema;
mod search;
mod service;
mod tokenizer;
mod types;

pub use clues::{Clue, Clues};
pub use error::SearchError;
pub use overlay::{MAX_OVERLAY_BYTES, MAX_OVERLAY_NOTES};
pub use service::{MAX_INDEXED_NOTE_BYTES, MAX_REBUILD_NOTES, MAX_REBUILD_SOURCE_BYTES, SearchService};
pub use types::{
    DirtyNoteSnapshot, DocumentInput, ExcerptRange, Fuzziness, MatchInfo,
    NoteIdentity, NoteRange, OverlaySearchResult, SearchLimit, SearchMode,
    SearchOptions, SearchResult, SearchStatus, SearchWeights, UpdateOutcome,
};
