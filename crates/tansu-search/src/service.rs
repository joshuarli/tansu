use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::clues::{self, Clues, Rarities};
use crate::error::SearchError;
use crate::index::{IndexManager, IndexMutation};
use crate::overlay;
use crate::search;
use crate::types::{
    DirtyNoteSnapshot, DocumentInput, NoteIdentity, OverlaySearchResult, SearchLimit,
    SearchOptions, SearchResult, SearchStatus, UpdateOutcome,
};

/// Largest note source the index accepts. Larger notes are skipped, so one
/// oversize file cannot exhaust index memory for the whole vault.
pub const MAX_INDEXED_NOTE_BYTES: usize = 8 * 1024 * 1024;

type LatestRevisions = HashMap<String, (i64, bool)>;

/// Finds a live note's identity by its ID. A search returns only hits whose
/// indexed identity still matches.
pub type CurrentNote<'a> = &'a dyn Fn(&str) -> Result<Option<NoteIdentity>, SearchError>;

pub struct SearchService {
    index: IndexManager,
    path: PathBuf,
    latest: LatestRevisions,
    status: SearchStatus,
    needs_reconciliation: bool,
    rarities: Rarities,
}

impl SearchService {
    pub fn open(path: &Path) -> Result<Self, SearchError> {
        let had_metadata = match fs::symlink_metadata(path.join("meta.json")) {
            Ok(_) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        ensure_search_directory(path)?;
        let (index, recovered) = match IndexManager::open(path) {
            Ok(index) if index.metadata_initialized() => (index, false),
            Ok(mut index) => {
                index.commit()?;
                index.close_writer()?;
                (index, had_metadata)
            }
            Err(
                SearchError::SchemaMismatch
                | SearchError::CorruptIndex
                | SearchError::IndexOpen { .. },
            ) => (replace_index(path)?, true),
            Err(error) => return Err(error),
        };
        let latest = index
            .identities()?
            .into_iter()
            .map(|identity| (identity.note_id().to_owned(), (identity.revision(), false)))
            .collect();
        Ok(Self {
            index,
            path: path.to_path_buf(),
            latest,
            status: SearchStatus {
                dirty: recovered,
                degraded: recovered,
            },
            needs_reconciliation: recovered,
            rarities: Rarities::default(),
        })
    }

    pub fn status(&self) -> SearchStatus {
        self.status
    }

    pub fn needs_reconciliation(&self) -> bool {
        self.needs_reconciliation
    }

    pub fn upsert(&mut self, input: DocumentInput) -> Result<UpdateOutcome, SearchError> {
        self.change(IndexMutation::Upsert(input))
    }

    pub fn remove(&mut self, note_id: String, revision: i64) -> Result<UpdateOutcome, SearchError> {
        self.change(IndexMutation::Delete { note_id, revision })
    }

    fn change(&mut self, mutation: IndexMutation) -> Result<UpdateOutcome, SearchError> {
        self.status.dirty = true;
        let note_id = mutation.note_id().to_owned();
        let revision = mutation.revision();
        let is_delete = mutation.is_delete();
        let already_applied = self.latest.get(&note_id).is_some_and(|(current, deleted)| {
            *current > revision || (*current == revision && (!is_delete || *deleted))
        });
        if already_applied {
            if !self.needs_reconciliation {
                self.status.dirty = false;
            }
            return Ok(UpdateOutcome::Stale);
        }
        let applied = self.index.apply_batch(std::slice::from_ref(&mutation));
        let closed = self.index.close_writer();
        match applied.and_then(|applied| closed.map(|()| applied)) {
            Ok(applied) => {
                if applied[0] {
                    self.latest.insert(note_id, (revision, is_delete));
                }
                if !self.needs_reconciliation {
                    self.status.dirty = false;
                }
                Ok(if applied[0] {
                    UpdateOutcome::Applied
                } else {
                    UpdateOutcome::Stale
                })
            }
            Err(error) => {
                self.status.dirty = true;
                self.status.degraded = true;
                self.needs_reconciliation = true;
                Err(error)
            }
        }
    }

    pub fn search(
        &mut self,
        query: String,
        options: SearchOptions,
        current: Vec<NoteIdentity>,
    ) -> Result<Vec<SearchResult>, SearchError> {
        let current = by_note_id(current);
        let result = self.canonical_hits(&query, options, &current, &HashSet::new());
        if let Err(error) = &result {
            mark_search_failure(&mut self.status, &mut self.needs_reconciliation, error);
        }
        result
    }

    /// Offers a few notes that differ from each other. `fragments` is what the
    /// owner remembers, `close` names notes that resemble the wanted one, and
    /// `seen` names notes to leave out.
    pub fn clues(
        &mut self,
        fragments: &str,
        close: &[String],
        seen: &[String],
        options: SearchOptions,
        current: CurrentNote<'_>,
    ) -> Result<Clues, SearchError> {
        let limit = options.limit.get();
        let options = SearchOptions {
            limit: SearchLimit::try_from(clues::POOL)?,
            ..options
        };
        let suppressed = close.iter().chain(seen).cloned().collect::<HashSet<_>>();
        let result = self
            .canonical_hits(fragments, options, current, &suppressed)
            .and_then(|described| {
                let mut alike = Vec::with_capacity(close.len());
                for note_id in close {
                    let shared = clues::Reader::new(&self.index, &mut self.rarities).shared_words(note_id)?;
                    if let Some(shared) = shared {
                        alike.push(self.canonical_hits(&shared, options, current, &suppressed)?);
                    }
                }
                clues::Reader::new(&self.index, &mut self.rarities).choose(fragments, described, alike, limit)
            });
        if let Err(error) = &result {
            mark_search_failure(&mut self.status, &mut self.needs_reconciliation, error);
        }
        result
    }

    fn canonical_hits(
        &mut self,
        query: &str,
        options: SearchOptions,
        current: CurrentNote<'_>,
        suppressed: &HashSet<String>,
    ) -> Result<Vec<SearchResult>, SearchError> {
        let wanted = options.limit.get();
        if wanted == 0 {
            return Ok(Vec::new());
        }
        let indexed = self.index.document_count();
        let mut fetch = wanted;
        loop {
            let mut hits = search::execute_at_most(&self.index, query, options, fetch)?;
            let returned = hits.len();
            hits.retain(|hit| !suppressed.contains(&hit.note_id));
            let mut canonical = HashMap::with_capacity(hits.len());
            for hit in &hits {
                if let Some(identity) = current(&hit.note_id)? {
                    canonical.insert(hit.note_id.clone(), identity);
                }
            }
            hits.retain(|hit| {
                canonical.get(&hit.note_id).is_some_and(|identity| {
                        hit.revision == identity.revision()
                            && hit.source_hash == identity.source_hash()
                            && hit.path == identity.path()
                            && hit.title == identity.title()
                    })
            });
            search::rank_hits(
                &mut hits,
                |hit| {
                    canonical
                        .get(&hit.note_id)
                        .map_or(0, NoteIdentity::updated_at_ms)
                },
                &options,
            );
            if hits.len() >= wanted || returned < fetch || fetch >= indexed {
                hits.truncate(wanted);
                return Ok(hits);
            }
            fetch = fetch.saturating_mul(2).min(indexed);
        }
    }

    pub fn search_with_overlay(
        &mut self,
        query: String,
        options: SearchOptions,
        current: CurrentNote<'_>,
        snapshots: &[DirtyNoteSnapshot],
    ) -> Result<OverlaySearchResult, SearchError> {
        let overlay_result = overlay::search(&query, options, snapshots)?;
        let mut canonical = self
            .canonical_hits(&query, options, current, &overlay_result.covered_note_ids)
            .inspect_err(|error| {
                mark_search_failure(&mut self.status, &mut self.needs_reconciliation, error);
            })?;
        canonical.extend(overlay_result.result.hits);
        canonical.sort_by(|left, right| {
            right
                .score
                .partial_cmp(&left.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| left.path.cmp(&right.path))
                .then_with(|| left.note_id.cmp(&right.note_id))
        });
        canonical.truncate(options.limit.get());
        Ok(OverlaySearchResult { hits: canonical })
    }

    pub fn is_current(&self, identities: Vec<NoteIdentity>) -> Result<bool, SearchError> {
        self.index.is_current(&identities)
    }

    /// Replaces the index with `documents`, reading them one at a time. If a
    /// document or the index fails, the previous index stays in use.
    pub fn rebuild<E: From<SearchError>>(
        &mut self,
        documents: impl IntoIterator<Item = Result<DocumentInput, E>>,
    ) -> Result<(), E> {
        self.status.dirty = true;
        match rebuild_index(&self.path, documents) {
            Ok((index, latest)) => {
                self.index = index;
                self.latest = latest;
                self.status.dirty = false;
                self.status.degraded = false;
                self.needs_reconciliation = false;
                Ok(())
            }
            Err(error) => {
                self.status.degraded = true;
                self.needs_reconciliation = true;
                Err(error)
            }
        }
    }
}

fn by_note_id(
    identities: Vec<NoteIdentity>,
) -> impl Fn(&str) -> Result<Option<NoteIdentity>, SearchError> {
    let identities = identities
        .into_iter()
        .map(|identity| (identity.note_id().to_owned(), identity))
        .collect::<HashMap<_, _>>();
    move |note_id| Ok(identities.get(note_id).cloned())
}

fn mark_search_failure(
    status: &mut SearchStatus,
    needs_reconciliation: &mut bool,
    error: &SearchError,
) {
    if matches!(
        error,
        SearchError::InvalidInput { .. }
            | SearchError::LimitOutOfRange { .. }
            | SearchError::QueryTooLong { .. }
            | SearchError::InvalidRange { .. }
            | SearchError::DuplicateOverlayNote
            | SearchError::CurrentNote { .. }
    ) {
        return;
    }
    status.dirty = true;
    status.degraded = true;
    *needs_reconciliation = true;
}

fn rebuild_index<E: From<SearchError>>(
    path: &Path,
    documents: impl IntoIterator<Item = Result<DocumentInput, E>>,
) -> Result<(IndexManager, LatestRevisions), E> {
    let staging = path.with_extension("rebuild");
    let latest = match write_index(&staging, documents) {
        Ok(latest) => latest,
        Err(error) => {
            // The next rebuild clears whatever this leaves behind.
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
    };
    let index = install_index(&staging, path)?;
    Ok((index, latest))
}

fn write_index<E: From<SearchError>>(
    path: &Path,
    documents: impl IntoIterator<Item = Result<DocumentInput, E>>,
) -> Result<LatestRevisions, E> {
    reset_search_directory(path)?;
    let mut index = IndexManager::open(path)?;
    let mut latest = HashMap::new();
    for document in documents {
        let document = document?;
        index.add(&document)?;
        latest.insert(document.note_id().to_owned(), (document.revision(), false));
    }
    index.commit()?;
    index.close_writer()?;
    Ok(latest)
}

fn install_index(staging: &Path, path: &Path) -> Result<IndexManager, SearchError> {
    let previous = path.with_extension("previous");
    remove_search_directory(&previous)?;
    ensure_search_directory(path)?;
    fs::rename(path, &previous)?;
    let installed = fs::rename(staging, path)
        .map_err(SearchError::from)
        .and_then(|()| IndexManager::open(path));
    if installed.is_err() {
        remove_search_directory(path)?;
        fs::rename(&previous, path)?;
    } else {
        // The next rebuild clears whatever this leaves behind.
        let _ = fs::remove_dir_all(&previous);
    }
    installed
}

fn replace_index(path: &Path) -> Result<IndexManager, SearchError> {
    reset_search_directory(path)?;
    let mut index = IndexManager::open(path)?;
    index.commit()?;
    index.close_writer()?;
    Ok(index)
}

fn reset_search_directory(path: &Path) -> Result<(), SearchError> {
    remove_search_directory(path)?;
    fs::create_dir(path)?;
    Ok(())
}

fn remove_search_directory(path: &Path) -> Result<(), SearchError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(SearchError::InvalidInput {
                field: "search index directory",
            });
        }
        Ok(_) => fs::remove_dir_all(path)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn ensure_search_directory(path: &Path) -> Result<(), SearchError> {
    match fs::symlink_metadata(path) {
        Ok(_) => return ensure_real_directory(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::create_dir(path)?;
    Ok(())
}

fn ensure_real_directory(path: &Path) -> Result<(), SearchError> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(SearchError::InvalidInput {
            field: "search index directory",
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{DirtyNoteSnapshot, Fuzziness, NoteIdentity, SearchLimit, SearchMode};
    use std::sync::mpsc;
    use std::time::Duration;

    fn document(note_id: &str, revision: i64, content: &str) -> DocumentInput {
        let identity = NoteIdentity::new(
            note_id.into(),
            format!("{note_id}.md"),
            note_id.into(),
            vec![],
            revision,
            format!("blake3-v3:{revision}"),
        )
        .unwrap();
        DocumentInput::new(identity, content.into(), String::new()).unwrap()
    }

    fn rebuild(
        service: &mut SearchService,
        documents: Vec<DocumentInput>,
    ) -> Result<(), SearchError> {
        service.rebuild(documents.into_iter().map(Ok))
    }

    fn options() -> SearchOptions {
        SearchOptions {
            mode: SearchMode::ExactPrefix,
            fuzziness: Fuzziness::Disabled,
            ..SearchOptions::default()
        }
    }

    #[test]
    fn rejected_search_query_does_not_mark_the_index_degraded() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(temp.path()).unwrap();
        let error = service
            .search("x".repeat(1025), options(), Vec::new())
            .unwrap_err();

        assert!(matches!(error, SearchError::QueryTooLong { .. }));
        assert_eq!(
            service.status(),
            SearchStatus {
                dirty: false,
                degraded: false,
            }
        );
        assert!(!service.needs_reconciliation());
    }

    #[test]
    fn request_validation_errors_preserve_status_and_storage_errors_degrade() {
        let mut status = SearchStatus {
            dirty: false,
            degraded: false,
        };
        let mut needs_reconciliation = false;
        let validation_errors = [
            SearchError::InvalidInput { field: "query" },
            SearchError::LimitOutOfRange {
                value: 101,
                maximum: 100,
            },
            SearchError::QueryTooLong {
                bytes: 1025,
                maximum: 1024,
            },
            SearchError::InvalidRange { start: 2, end: 1 },
            SearchError::DuplicateOverlayNote,
        ];

        for error in &validation_errors {
            mark_search_failure(&mut status, &mut needs_reconciliation, error);
        }
        assert_eq!(
            status,
            SearchStatus { dirty: false, degraded: false }
        );
        assert!(!needs_reconciliation);

        mark_search_failure(
            &mut status,
            &mut needs_reconciliation,
            &SearchError::Io(std::io::Error::other("index")),
        );
        assert_eq!(
            status,
            SearchStatus { dirty: true, degraded: true }
        );
        assert!(needs_reconciliation);
    }

    fn snapshot(identity: NoteIdentity, source: &str, local_revision: u64) -> DirtyNoteSnapshot {
        DirtyNoteSnapshot::new(
            identity.clone(),
            identity.revision(),
            identity.source_hash().to_owned(),
            local_revision,
            source.to_owned(),
            String::new(),
        )
        .unwrap()
    }

    #[test]
    fn stale_updates_are_ignored_and_delete_wins_revision_ties() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();

        assert_eq!(
            service.upsert(document("a", 2, "new")).unwrap(),
            UpdateOutcome::Applied
        );
        assert_eq!(
            service.upsert(document("a", 1, "old")).unwrap(),
            UpdateOutcome::Stale
        );
        assert_eq!(
            service.remove("a".into(), 2).unwrap(),
            UpdateOutcome::Applied
        );
        assert_eq!(
            service.upsert(document("a", 2, "resurrected")).unwrap(),
            UpdateOutcome::Stale
        );
        assert_eq!(
            service.remove("a".into(), 2).unwrap(),
            UpdateOutcome::Stale
        );
        assert_eq!(
            service.upsert(document("a", 3, "later")).unwrap(),
            UpdateOutcome::Applied
        );
        assert_eq!(
            service.remove("missing".into(), 5).unwrap(),
            UpdateOutcome::Applied
        );
        assert_eq!(
            service.upsert(document("missing", 4, "older")).unwrap(),
            UpdateOutcome::Stale
        );
        assert_eq!(
            service.upsert(document("missing", 5, "same revision")).unwrap(),
            UpdateOutcome::Stale
        );

        assert!(service
            .search("resurrected".into(), options(), vec![])
            .unwrap()
            .is_empty());
        assert!(service
            .search("older".into(), options(), vec![])
            .unwrap()
            .is_empty());
        assert_eq!(
            service
                .search(
                    "later".into(),
                    options(),
                    vec![document("a", 3, "later").identity().clone()]
                )
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn a_fifth_live_service_can_write_without_waiting_for_idle_services_to_drop() {
        let temp = tempfile::tempdir().unwrap();
        let mut services = (0..4)
            .map(|index| SearchService::open(&temp.path().join(index.to_string())).unwrap())
            .collect::<Vec<_>>();
        for (index, service) in services.iter_mut().enumerate() {
            service
                .upsert(document(&format!("note-{index}"), 1, "first writer"))
                .unwrap();
        }
        let mut fifth = SearchService::open(&temp.path().join("fifth")).unwrap();
        let (finished, result) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            let result = fifth.upsert(document("fifth", 1, "fifth writer"));
            finished.send(result).unwrap();
        });

        let first_result = result.recv_timeout(Duration::from_secs(2));
        let progressed_with_owners_alive = first_result.is_ok();
        let write_result = match first_result {
            Ok(result) => result,
            Err(_) => {
                drop(services);
                result
                    .recv_timeout(Duration::from_secs(2))
                    .expect("the fifth writer should proceed after earlier services drop")
            }
        };
        assert_eq!(write_result.unwrap(), UpdateOutcome::Applied);
        writer.join().unwrap();
        assert!(
            progressed_with_owners_alive,
            "the fifth writer waited for idle service owners"
        );
    }

    #[test]
    fn clean_restart_does_not_rebuild_matching_index() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let mut service = SearchService::open(&path).unwrap();
        let identity = document("a", 1, "needle").identity().clone();
        rebuild(&mut service, vec![document("a", 1, "needle")]).unwrap();
        drop(service);
        let reopened = SearchService::open(&path).unwrap();
        assert!(reopened.is_current(vec![identity]).unwrap());
        assert_eq!(reopened.status(), SearchStatus { dirty: false, degraded: false });
    }

    #[test]
    fn legacy_revision_fast_field_requests_canonical_rebuild() {
        use tantivy::schema::{FAST, STORED, Schema};

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        fs::create_dir(&path).unwrap();
        let (current, _) = crate::schema::build_schema();
        let mut builder = Schema::builder();
        for (_, entry) in current.fields() {
            if entry.name() == "revision" {
                builder.add_u64_field("revision", STORED | FAST);
            } else {
                builder.add_field(entry.clone());
            }
        }
        let index = tantivy::Index::create_in_dir(&path, builder.build()).unwrap();
        let mut writer = index.writer_with_num_threads::<tantivy::TantivyDocument>(1, 15_000_000).unwrap();
        let mut commit = writer.prepare_commit().unwrap();
        commit.set_payload("tansu-search;schema=2;analyzer=2;watermark=0");
        commit.commit().unwrap();
        drop(writer);
        drop(index);

        let mut service = SearchService::open(&path).unwrap();
        assert!(service.needs_reconciliation());
        assert_eq!(service.status(), SearchStatus { dirty: true, degraded: true });
        let canonical = document("a", 1, "canonical needle");
        rebuild(&mut service, vec![canonical.clone()]).unwrap();
        assert!(!service.needs_reconciliation());
        drop(service);
        let mut reopened = SearchService::open(&path).unwrap();
        assert!(!reopened.needs_reconciliation());
        assert_eq!(reopened.search("needle".into(), options(), vec![canonical.identity().clone()]).unwrap().len(), 1);
    }

    #[test]
    fn new_empty_index_persists_schema_and_analyzer_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let service = SearchService::open(&path).unwrap();
        assert_eq!(service.status(), SearchStatus { dirty: false, degraded: false });
        drop(service);
        let index = IndexManager::open(&path).unwrap();
        assert!(index.metadata_initialized());
    }

    #[test]
    fn existing_index_without_version_metadata_requests_reconciliation() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        drop(IndexManager::open(&path).unwrap());
        let mut service = SearchService::open(&path).unwrap();
        assert!(service.needs_reconciliation());
        rebuild(&mut service, Vec::new()).unwrap();
        assert_eq!(service.status(), SearchStatus { dirty: false, degraded: false });
    }

    #[test]
    fn accepted_write_is_visible_to_search() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        assert_eq!(service.upsert(document("a", 1, "accepted content")).unwrap(), UpdateOutcome::Applied);
        let result = service.search(
            "accepted".into(),
            options(),
            vec![document("a", 1, "accepted content").identity().clone()],
        );
        assert_eq!(result.unwrap().len(), 1);
    }

    #[test]
    fn recency_boost_reorders_equal_matches_at_query_time() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        let day_ms = 24 * 3_600_000;
        let now_ms = 365 * day_ms;
        let old = document("a", 1, "needle").identity().clone().with_updated_at_ms(now_ms - 200 * day_ms);
        let fresh = document("b", 1, "needle").identity().clone().with_updated_at_ms(now_ms);
        service.upsert(document("a", 1, "needle")).unwrap();
        service.upsert(document("b", 1, "needle")).unwrap();
        let mut order = |boost: f32| {
            let weights = crate::types::SearchWeights::new(10.0, 5.0, 2.0, 1.0, boost).unwrap();
            service
                .search(
                    "needle".into(),
                    options().with_weights(weights).with_now_ms(now_ms),
                    vec![old.clone(), fresh.clone()],
                )
                .unwrap()
                .into_iter()
                .map(|hit| hit.note_id)
                .collect::<Vec<_>>()
        };
        assert_eq!(order(0.0), ["a", "b"]);
        assert_eq!(order(5.0), ["b", "a"]);
    }

    #[test]
    fn a_failed_note_lookup_fails_the_search_without_blaming_the_index() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        service.upsert(document("a", 1, "needle")).unwrap();
        let result = service.search_with_overlay(
            "needle".into(),
            options(),
            &|_| Err(SearchError::CurrentNote { source: "catalog is locked".into() }),
            &[],
        );
        assert!(matches!(result, Err(SearchError::CurrentNote { .. })));
        assert!(!service.needs_reconciliation());
        assert!(!service.status().degraded);
    }

    #[test]
    fn current_identity_filter_suppresses_stale_index_hits() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        service.upsert(document("a", 1, "needle")).unwrap();
        let stale = document("a", 2, "new source").identity().clone();
        assert!(service.search("needle".into(), options(), vec![stale]).unwrap().is_empty());
    }

    fn titled(note_id: &str, title: &str, content: &str) -> DocumentInput {
        let identity = NoteIdentity::new(
            note_id.into(),
            format!("{note_id}.md"),
            title.into(),
            vec![],
            1,
            format!("blake3-v3:{note_id}"),
        )
        .unwrap();
        DocumentInput::new(identity, content.into(), String::new()).unwrap()
    }

    fn limit_of(limit: usize) -> SearchOptions {
        SearchOptions {
            limit: SearchLimit::try_from(limit).unwrap(),
            ..options()
        }
    }

    #[test]
    fn ineligible_top_hit_leaves_the_next_matching_note() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        let top = titled("top", "needle", "other");
        let lower = titled("lower", "lower", "needle");
        service.upsert(top.clone()).unwrap();
        service.upsert(lower.clone()).unwrap();
        let limited = limit_of(1);
        let ranked = service
            .search(
                "needle".into(),
                limited,
                vec![top.identity().clone(), lower.identity().clone()],
            )
            .unwrap();
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].note_id, "top");

        let stale = service
            .search("needle".into(), limited, vec![lower.identity().clone()])
            .unwrap();
        assert_eq!(stale.into_iter().map(|hit| hit.note_id).collect::<Vec<_>>(), ["lower"]);

        let draft = NoteIdentity::new(
            "top".into(),
            "top.md".into(),
            "draft".into(),
            vec![],
            1,
            "blake3-v3:top".into(),
        )
        .unwrap();
        let overlaid = service
            .search_with_overlay(
                "needle".into(),
                limited,
                &by_note_id(vec![top.identity().clone(), lower.identity().clone()]),
                &[snapshot(draft, "unrelated draft", 4)],
            )
            .unwrap();
        assert_eq!(
            overlaid.hits.into_iter().map(|hit| hit.note_id).collect::<Vec<_>>(),
            ["lower"]
        );
    }

    #[test]
    fn many_stale_higher_hits_still_surface_a_later_match() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        for index in 0..6 {
            service
                .upsert(titled(&format!("stale-{index}"), "needle", "body"))
                .unwrap();
        }
        let kept = titled("kept", "kept", "needle");
        service.upsert(kept.clone()).unwrap();

        let hits = service
            .search("needle".into(), limit_of(1), vec![kept.identity().clone()])
            .unwrap();

        assert_eq!(hits.into_iter().map(|hit| hit.note_id).collect::<Vec<_>>(), ["kept"]);
    }

    #[test]
    fn overlay_suppresses_canonical_hits_without_changing_the_index() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        let canonical = document("a", 1, "canonical needle");
        service.upsert(canonical.clone()).unwrap();
        let dirty = snapshot(canonical.identity().clone(), "private draft", 3);
        let overlaid = service
            .search_with_overlay(
                "needle".into(),
                options(),
                &by_note_id(vec![canonical.identity().clone()]),
                &[dirty],
            )
            .unwrap();
        assert!(overlaid.hits.is_empty());
        let indexed = service
            .search(
                "needle".into(),
                options(),
                vec![canonical.identity().clone()],
            )
            .unwrap();
        assert_eq!(indexed.len(), 1);
    }

    #[test]
    fn rebuild_replaces_the_derived_index_from_canonical_documents() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let mut service = SearchService::open(&path).unwrap();
        service.upsert(document("old", 1, "old content")).unwrap();
        rebuild(&mut service, vec![document("new", 1, "new content")]).unwrap();
        assert_eq!(service.search("old".into(), options(), vec![]).unwrap().len(), 0);
        let current = document("new", 1, "new content").identity().clone();
        assert_eq!(service.search("new".into(), options(), vec![current]).unwrap().len(), 1);
    }

    #[test]
    fn failed_rebuild_keeps_the_previous_index_and_the_next_one_replaces_it() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let mut service = SearchService::open(&path).unwrap();
        rebuild(&mut service, vec![document("old", 1, "needle")]).unwrap();

        let unreadable = SearchError::Io(std::io::Error::other("unreadable note"));
        let error = service
            .rebuild([Ok(document("new", 2, "needle")), Err(unreadable)])
            .unwrap_err();
        assert!(matches!(error, SearchError::Io(_)));
        assert_eq!(service.status(), SearchStatus { dirty: true, degraded: true });
        assert!(service.needs_reconciliation());
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
        let old = document("old", 1, "needle").identity().clone();
        let new = document("new", 2, "needle").identity().clone();
        let hits = service
            .search("needle".into(), options(), vec![old, new.clone()])
            .unwrap();
        assert_eq!(hits.iter().map(|hit| hit.note_id.as_str()).collect::<Vec<_>>(), ["old"]);

        rebuild(&mut service, vec![document("new", 2, "needle")]).unwrap();
        assert_eq!(service.status(), SearchStatus { dirty: false, degraded: false });
        let hits = service.search("needle".into(), options(), vec![new]).unwrap();
        assert_eq!(hits.iter().map(|hit| hit.note_id.as_str()).collect::<Vec<_>>(), ["new"]);
    }

    #[test]
    fn an_index_that_cannot_be_installed_leaves_the_previous_one_in_place() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let mut service = SearchService::open(&path).unwrap();
        rebuild(&mut service, vec![document("old", 1, "needle")]).unwrap();

        let missing = temp.path().join("search.rebuild");
        assert!(matches!(install_index(&missing, &path), Err(SearchError::Io(_))));

        drop(service);
        let mut service = SearchService::open(&path).unwrap();
        let old = document("old", 1, "needle").identity().clone();
        assert_eq!(service.search("needle".into(), options(), vec![old]).unwrap().len(), 1);
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_rebuild_interrupted_before_it_finished_is_started_over() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let staging = temp.path().join("search.rebuild");
        fs::create_dir(&staging).unwrap();
        fs::write(staging.join("meta.json"), "half written").unwrap();
        let mut service = SearchService::open(&path).unwrap();
        rebuild(&mut service, vec![document("a", 1, "needle")]).unwrap();
        assert!(!staging.exists());
        let current = document("a", 1, "needle").identity().clone();
        assert_eq!(service.search("needle".into(), options(), vec![current]).unwrap().len(), 1);
    }

    #[test]
    fn many_small_saves_leave_few_segments_and_no_stray_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        let mut service = SearchService::open(&path).unwrap();
        let documents = (0..2_000)
            .map(|index| document(&format!("old{index}"), index + 1, "needle"))
            .collect::<Vec<_>>();
        rebuild(&mut service, documents).unwrap();
        let large = service.index.reader().searcher().segment_reader(0).segment_id();

        for index in 0..100 {
            let saved = document(&format!("new{index}"), 3_000 + index, "needle");
            service.upsert(saved).unwrap();
        }

        let searcher = service.index.reader().searcher();
        assert_eq!(searcher.num_docs(), 2_100);
        assert!(searcher.segment_readers().iter().any(|segment| segment.segment_id() == large));
        assert!(searcher.segment_readers().len() < 20);
        let live = searcher
            .segment_readers()
            .iter()
            .map(|segment| segment.segment_id().uuid_string())
            .collect::<HashSet<_>>();
        for entry in fs::read_dir(&path).unwrap() {
            let name = entry.unwrap().file_name().into_string().unwrap();
            let owner = name.split('.').next().unwrap();
            if owner.len() == 32 {
                assert!(live.contains(owner), "{name} belongs to no segment");
            }
        }
    }

    #[test]
    fn a_vault_of_more_than_ten_thousand_notes_is_searchable() {
        let temp = tempfile::tempdir().unwrap();
        let mut service = SearchService::open(&temp.path().join("search")).unwrap();
        let documents = (0..10_500)
            .map(|index| document(&format!("note{index}"), index + 1, "needle"))
            .collect::<Vec<_>>();
        let last = documents.last().unwrap().identity().clone();
        rebuild(&mut service, documents).unwrap();
        let hits = service.search("needle".into(), options(), vec![last]).unwrap();
        assert_eq!(hits.iter().map(|hit| hit.note_id.as_str()).collect::<Vec<_>>(), ["note10499"]);
    }

    #[test]
    fn corrupt_index_is_discarded_before_canonical_rebuild() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("search");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("meta.json"), "damaged metadata").unwrap();

        let mut service = SearchService::open(&path).unwrap();
        assert!(service.needs_reconciliation());
        assert_eq!(service.status(), SearchStatus { dirty: true, degraded: true });
        rebuild(&mut service, vec![document("canonical", 1, "canonical source")]).unwrap();
        assert_eq!(service.status(), SearchStatus { dirty: false, degraded: false });
        assert!(!service.needs_reconciliation());
        let current = document("canonical", 1, "canonical source").identity().clone();
        assert_eq!(
            service
                .search("canonical".into(), options(), vec![current])
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn symlinked_index_directory_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("target");
        fs::create_dir(&target).unwrap();
        let link = temp.path().join("search");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(matches!(
            SearchService::open(&link),
            Err(SearchError::InvalidInput {
                field: "search index directory"
            })
        ));
    }
}
