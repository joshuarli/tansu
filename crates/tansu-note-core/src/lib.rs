mod document;
mod edit;
mod hash;
mod merge;
mod precondition;
mod save;
mod state;
mod submitted;

pub use document::{InvalidUtf8, LineEnding, SourceDocument, SourceNotLf};
pub use edit::{TextEditError, apply_text_edits};
pub use hash::{FileDigest, FileHasher, disk_hash, normalize_lf, source_hash};
pub use merge::merge_sources;
pub use precondition::{PreconditionMismatch, RecordedNote};
pub use save::{SavePlan, SaveVerdict, plan_save};
pub use state::{NoteState, NoteUnavailable};
pub use submitted::{MutationIdError, SubmittedSource, SubmittedSourceError, validate_mutation_id};
