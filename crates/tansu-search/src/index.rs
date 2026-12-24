use std::path::Path;
use std::sync::{Condvar, Mutex};

#[cfg(test)]
use tantivy::collector::Count;
use tantivy::collector::TopDocs;
use tantivy::directory::MmapDirectory;
use tantivy::indexer::LogMergePolicy;
use tantivy::query::{AllQuery, TermQuery};
use tantivy::schema::{IndexRecordOption, Value};
use tantivy::tokenizer::TokenFilter;
use tantivy::{Index, IndexReader, IndexWriter, ReloadPolicy, TantivyDocument, Term};

use crate::error::SearchError;
use crate::schema::{FieldHandles, build_schema, doc_text};
use crate::tokenizer::{DiacriticFilter, FerrisearchTokenizer};
use crate::types::{DocumentInput, NoteIdentity};

const SCHEMA_VERSION: u32 = 4;
const ANALYZER_VERSION: u32 = 2;
const MAX_SHARED_WRITER_MEMORY_BUDGET: usize = 64 * 1024 * 1024;
const WRITER_MEMORY_BUDGET: usize = 15_000_000;
/// Segments holding more notes than this are not merged again, so a save never
/// rewrites a large part of the index while searches wait for it.
const MAX_MERGED_SEGMENT_NOTES: usize = 1_000;
/// Segments below this size count as equally small.
const SMALL_SEGMENT_NOTES: u32 = 64;
const WRITER_COUNT: usize = MAX_SHARED_WRITER_MEMORY_BUDGET / WRITER_MEMORY_BUDGET;

static WRITER_COUNT_IN_USE: Mutex<usize> = Mutex::new(0);
static WRITER_AVAILABLE: Condvar = Condvar::new();

pub(crate) enum IndexMutation {
    Upsert(DocumentInput),
    Delete { note_id: String, revision: i64 },
}

impl IndexMutation {
    pub fn note_id(&self) -> &str {
        match self {
            Self::Upsert(input) => input.note_id(),
            Self::Delete { note_id, .. } => note_id,
        }
    }

    pub fn revision(&self) -> i64 {
        match self {
            Self::Upsert(input) => input.revision(),
            Self::Delete { revision, .. } => *revision,
        }
    }

    pub fn is_delete(&self) -> bool {
        matches!(self, Self::Delete { .. })
    }
}

struct WriterPermit;

impl WriterPermit {
    fn acquire() -> Self {
        let mut active = WRITER_COUNT_IN_USE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while *active >= WRITER_COUNT {
            active = WRITER_AVAILABLE
                .wait(active)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        *active += 1;
        Self
    }
}

impl Drop for WriterPermit {
    fn drop(&mut self) {
        let mut active = WRITER_COUNT_IN_USE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *active -= 1;
        WRITER_AVAILABLE.notify_one();
    }
}

pub(crate) struct IndexManager {
    index: Index,
    writer: Option<(IndexWriter<TantivyDocument>, WriterPermit)>,
    reader: IndexReader,
    fields: FieldHandles,
    watermark: i64,
    metadata_initialized: bool,
}

impl IndexManager {
    pub fn open(path: &Path) -> Result<Self, SearchError> {
        std::fs::create_dir_all(path)?;
        let (schema, fields) = build_schema();
        let directory = MmapDirectory::open(path)?;
        let exists = Index::exists(&directory).map_err(|source| SearchError::IndexOpen {
            source: Box::new(source),
        })?;
        let index = if exists {
            let index = Index::open(directory).map_err(|source| SearchError::IndexOpen {
                source: Box::new(source),
            })?;
            if index.schema() != schema {
                return Err(SearchError::SchemaMismatch);
            }
            index
        } else {
            Index::create_in_dir(path, schema)?
        };
        Self::from_index(index, fields, !exists)
    }

    pub fn new_in_memory() -> Result<Self, SearchError> {
        let (schema, fields) = build_schema();
        Self::from_index(Index::create_in_ram(schema), fields, true)
    }

    fn from_index(
        index: Index,
        fields: FieldHandles,
        allow_missing_metadata: bool,
    ) -> Result<Self, SearchError> {
        index.tokenizers().register(
            "ferrisearch",
            DiacriticFilter.transform(FerrisearchTokenizer),
        );
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        let (watermark, metadata_initialized) = read_watermark(&index, allow_missing_metadata)?;
        Ok(Self {
            index,
            writer: None,
            reader,
            fields,
            watermark,
            metadata_initialized,
        })
    }

    pub(crate) fn metadata_initialized(&self) -> bool {
        self.metadata_initialized
    }

    fn writer(&mut self) -> Result<&mut IndexWriter<TantivyDocument>, SearchError> {
        if self.writer.is_none() {
            let permit = WriterPermit::acquire();
            let writer = self
                .index
                .writer_with_num_threads(1, WRITER_MEMORY_BUDGET)?;
            writer.set_merge_policy(Box::new(merge_policy()));
            self.writer = Some((writer, permit));
        }
        Ok(&mut self.writer.as_mut().unwrap().0)
    }

    #[cfg(test)]
    pub fn upsert(&mut self, input: &DocumentInput) -> Result<bool, SearchError> {
        Ok(self.apply_batch(&[IndexMutation::Upsert(input.clone())])?[0])
    }

    /// Adds a note the index does not hold yet, without committing.
    pub fn add(&mut self, input: &DocumentInput) -> Result<(), SearchError> {
        let document = build_tantivy_doc(&self.fields, input);
        self.writer()?.add_document(document)?;
        self.watermark = self.watermark.max(input.revision());
        Ok(())
    }

    #[cfg(test)]
    pub fn remove(&mut self, note_id: &str, revision: i64) -> Result<bool, SearchError> {
        let mutation = IndexMutation::Delete {
            note_id: note_id.to_owned(),
            revision,
        };
        Ok(self.apply_batch(&[mutation])?[0])
    }

    #[cfg(test)]
    pub fn remove_batch(&mut self, removals: &[(String, i64)]) -> Result<(), SearchError> {
        let mutations = removals
            .iter()
            .map(|(note_id, revision)| IndexMutation::Delete {
                note_id: note_id.clone(),
                revision: *revision,
            })
            .collect::<Vec<_>>();
        self.apply_batch(&mutations).map(|_| ())
    }

    pub fn apply_batch(&mut self, mutations: &[IndexMutation]) -> Result<Vec<bool>, SearchError> {
        let fields = self.fields.clone();
        let mut accepted = vec![false; mutations.len()];
        let mut changes = Vec::new();
        for (index, mutation) in mutations.iter().enumerate() {
            let current = self.current_revision(mutation.note_id())?;
            let is_current = match mutation {
                IndexMutation::Upsert(input) => {
                    current.is_none_or(|revision| revision < input.revision())
                }
                IndexMutation::Delete { revision, .. } => {
                    current.is_none_or(|current| current <= *revision)
                }
            };
            if is_current {
                changes.push((index, mutation));
            }
        }
        if changes.is_empty() {
            return Ok(accepted);
        }
        for (index, mutation) in changes {
            match mutation {
                IndexMutation::Upsert(input) => {
                    let document = build_tantivy_doc(&fields, input);
                    let writer = self.writer()?;
                    writer.delete_term(Term::from_field_text(fields.note_id, input.note_id()));
                    writer.add_document(document)?;
                    self.watermark = self.watermark.max(input.revision());
                }
                IndexMutation::Delete { note_id, revision } => {
                    self.writer()?
                        .delete_term(Term::from_field_text(fields.note_id, note_id));
                    self.watermark = self.watermark.max(*revision);
                }
            }
            accepted[index] = true;
        }
        self.commit_pending()?;
        Ok(accepted)
    }

    pub fn commit_pending(&mut self) -> Result<(), SearchError> {
        if let Some((writer, _)) = self.writer.as_mut() {
            let mut commit = writer.prepare_commit()?;
            commit.set_payload(&watermark_payload(self.watermark));
            commit.commit()?;
            self.reader.reload()?;
            self.metadata_initialized = true;
        }
        Ok(())
    }

    /// Lets the merges that the commits started finish. Dropping the writer
    /// instead would discard them, and the next commit would start them again.
    pub fn close_writer(&mut self) -> Result<(), SearchError> {
        if let Some((writer, _permit)) = self.writer.take() {
            writer.wait_merging_threads()?;
            self.reader.reload()?;
        }
        Ok(())
    }

    pub fn commit(&mut self) -> Result<(), SearchError> {
        self.writer()?;
        self.commit_pending()
    }

    pub fn reader(&self) -> &IndexReader {
        &self.reader
    }

    pub fn fields(&self) -> &FieldHandles {
        &self.fields
    }

    #[cfg(test)]
    pub fn watermark(&self) -> i64 {
        self.watermark
    }

    pub fn is_current(&self, identities: &[NoteIdentity]) -> Result<bool, SearchError> {
        if self.watermark < identities.iter().map(NoteIdentity::revision).max().unwrap_or(0) {
            return Ok(false);
        }
        let indexed = self.read_identities()?;
        if indexed.len() != identities.len() {
            return Ok(false);
        }
        let current = identities
            .iter()
            .map(|identity| (identity.note_id(), identity))
            .collect::<std::collections::HashMap<_, _>>();
        Ok(indexed.iter().all(|indexed| {
            current
                .get(indexed.note_id())
                .is_some_and(|identity| identity.same_indexed_state(indexed))
        }))
    }

    fn read_identities(&self) -> Result<Vec<NoteIdentity>, SearchError> {
        let searcher = self.reader.searcher();
        if searcher.num_docs() == 0 {
            return Ok(Vec::new());
        }
        let docs = searcher.search(
            &AllQuery,
            &TopDocs::with_limit(searcher.num_docs() as usize).order_by_score(),
        )?;
        docs.into_iter()
            .map(|(_, address)| {
                let document = searcher.doc::<TantivyDocument>(address)?;
                let tags = document
                    .get_all(self.fields.tags)
                    .filter_map(|value| value.as_str().map(ToOwned::to_owned))
                    .collect();
                let revision = document
                    .get_first(self.fields.revision)
                    .and_then(|value| value.as_u64())
                    .and_then(|value| i64::try_from(value).ok())
                    .ok_or(SearchError::CorruptIndex)?;
                NoteIdentity::new(
                    doc_text(&document, self.fields.note_id),
                    doc_text(&document, self.fields.path),
                    doc_text(&document, self.fields.title),
                    tags,
                    revision,
                    doc_text(&document, self.fields.source_hash),
                )
            })
            .collect()
    }

    pub fn identities(&self) -> Result<Vec<NoteIdentity>, SearchError> {
        self.read_identities()
    }

    pub fn current_revision(&self, note_id: &str) -> Result<Option<i64>, SearchError> {
        let searcher = self.reader.searcher();
        let term = Term::from_field_text(self.fields.note_id, note_id);
        let matches = searcher.search(
            &TermQuery::new(term, IndexRecordOption::Basic),
            &TopDocs::with_limit(1).order_by_score(),
        )?;
        let Some((_, address)) = matches.first() else {
            return Ok(None);
        };
        let document = searcher.doc::<TantivyDocument>(*address)?;
        document
            .get_first(self.fields.revision)
            .and_then(|value| value.as_u64())
            .and_then(|value| i64::try_from(value).ok())
            .map(Some)
            .ok_or(SearchError::CorruptIndex)
    }

    #[cfg(test)]
    pub fn has_document(&self, note_id: &str) -> Result<bool, SearchError> {
        let searcher = self.reader.searcher();
        let term = Term::from_field_text(self.fields.note_id, note_id);
        let count = searcher.search(&TermQuery::new(term, IndexRecordOption::Basic), &Count)?;
        Ok(count > 0)
    }

    pub fn document_count(&self) -> usize {
        self.reader.searcher().num_docs() as usize
    }
}

fn merge_policy() -> LogMergePolicy {
    let mut policy = LogMergePolicy::default();
    policy.set_min_layer_size(SMALL_SEGMENT_NOTES);
    policy.set_max_docs_before_merge(MAX_MERGED_SEGMENT_NOTES);
    policy
}

fn build_tantivy_doc(fields: &FieldHandles, input: &DocumentInput) -> TantivyDocument {
    let identity = input.identity();
    let mut document = TantivyDocument::default();
    document.add_text(fields.note_id, identity.note_id());
    document.add_text(fields.path, identity.path());
    document.add_text(fields.title, identity.title());
    document.add_text(fields.headings, input.headings());
    for tag in identity.tags() {
        document.add_text(fields.tags, tag);
    }
    document.add_text(fields.content, input.content());
    document.add_u64(fields.revision, identity.revision() as u64);
    document.add_text(fields.source_hash, identity.source_hash());
    document
}

fn read_watermark(index: &Index, allow_missing: bool) -> Result<(i64, bool), SearchError> {
    let Some(payload) = index.load_metas()?.payload else {
        return if allow_missing {
            Ok((0, false))
        } else {
            Err(SearchError::SchemaMismatch)
        };
    };
    let Some(value) = payload
        .strip_prefix(&format!("tansu-search;schema={SCHEMA_VERSION};analyzer={ANALYZER_VERSION};watermark="))
    else {
        return Err(SearchError::SchemaMismatch);
    };
    value
        .parse()
        .map(|watermark| (watermark, true))
        .map_err(|_| SearchError::CorruptIndex)
}

fn watermark_payload(watermark: i64) -> String {
    format!("tansu-search;schema={SCHEMA_VERSION};analyzer={ANALYZER_VERSION};watermark={watermark}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const _: () = assert!(WRITER_MEMORY_BUDGET * WRITER_COUNT <= MAX_SHARED_WRITER_MEMORY_BUDGET);

    fn identity(path: &str, revision: i64) -> NoteIdentity {
        NoteIdentity::new(
            path.trim_end_matches(".md").to_owned(),
            path.to_owned(),
            path.rsplit('/').next().unwrap_or(path).trim_end_matches(".md").to_owned(),
            vec!["tag".to_owned()],
            revision,
            format!("blake3-v3:{revision}"),
        )
        .unwrap()
    }

    fn make_doc(path: &str, content: &str, revision: i64) -> DocumentInput {
        DocumentInput::new(identity(path, revision), content.to_owned(), String::new()).unwrap()
    }

    fn setup_index(docs: &[DocumentInput]) -> IndexManager {
        let mut manager = IndexManager::new_in_memory().unwrap();
        for doc in docs {
            manager.add(doc).unwrap();
        }
        manager.commit().unwrap();
        manager
    }

    #[test]
    fn manages_the_document_lifecycle() {
        let mut manager = IndexManager::new_in_memory().unwrap();
        assert_eq!(manager.document_count(), 0);
        manager.upsert(&make_doc("a.md", "one", 1)).unwrap();
        manager.upsert(&make_doc("b.md", "two", 1)).unwrap();
        manager.upsert(&make_doc("folder/note.md", "body", 1)).unwrap();
        manager.upsert(&make_doc("note.md", "café", 1)).unwrap();
        assert_eq!(manager.document_count(), 4);
        for id in ["a", "b", "folder/note", "note"] {
            assert!(manager.has_document(id).unwrap(), "id: {id}");
        }
        assert!(!manager.has_document("missing").unwrap());

        manager.upsert(&make_doc("c.md", "one", 1)).unwrap();
        manager.upsert(&make_doc("c.md", "two", 2)).unwrap();
        assert_eq!(manager.document_count(), 5);
        let stored = manager.read_identities().unwrap();
        assert_eq!(
            stored
                .iter()
                .find(|stored| stored.note_id() == "c")
                .unwrap()
                .revision(),
            2
        );

        manager.remove("a", 2).unwrap();
        assert!(!manager.has_document("a").unwrap());
        manager.remove("missing", 1).unwrap();
        assert_eq!(manager.document_count(), 4);
        manager
            .remove_batch(&[("b".into(), 2), ("folder/note".into(), 2), ("note".into(), 2), ("c".into(), 3)])
            .unwrap();
        assert_eq!(manager.document_count(), 0);
    }

    #[test]
    fn tracks_identity_and_currency() {
        let manager = setup_index(&[make_doc("a.md", "body", 1)]);
        assert_eq!(manager.read_identities().unwrap(), vec![identity("a.md", 1)]);
        assert!(manager.is_current(&[identity("a.md", 1)]).unwrap());
    }

    #[test]
    fn persists_the_index_to_disk() {
        let empty = IndexManager::new_in_memory().unwrap();
        assert_eq!(empty.document_count(), 0);
        assert_eq!(empty.watermark(), 0);

        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("search");
        {
            let mut manager = IndexManager::open(&path).unwrap();
            manager.upsert(&make_doc("a.md", "body", 1)).unwrap();
        }
        let mut manager = IndexManager::open(&path).unwrap();
        assert!(manager.has_document("a").unwrap());
        assert_eq!(manager.watermark(), 1);
        manager.upsert(&make_doc("b.md", "two", 1)).unwrap();
        assert_eq!(manager.document_count(), 2);
    }

    #[test]
    fn merged_segments_preserve_updates_deletes_and_phrase_matches_after_reopen() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("search");
        let mut manager = IndexManager::open(&path).unwrap();
        manager.upsert(&make_doc("a.md", "quick brown fox", 1)).unwrap();
        manager.upsert(&make_doc("b.md", "quick brown hare", 1)).unwrap();
        manager.upsert(&make_doc("c.md", "quick brown bear", 1)).unwrap();
        manager.upsert(&make_doc("a.md", "quick brown cat", 2)).unwrap();
        manager.remove("c", 2).unwrap();
        let segments = manager.index.searchable_segment_ids().unwrap();
        assert!(segments.len() > 1);
        manager.writer().unwrap().merge(&segments).wait().unwrap();
        manager.reader.reload().unwrap();
        assert_eq!(manager.index.searchable_segment_ids().unwrap().len(), 1);
        drop(manager);

        let manager = IndexManager::open(&path).unwrap();
        let mut hits = crate::search::execute(&manager, "\"quick brown\"", crate::types::SearchOptions::default())
            .unwrap()
            .into_iter()
            .map(|hit| (hit.note_id, hit.revision, hit.excerpt))
            .collect::<Vec<_>>();
        hits.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(hits, [("a".into(), 2, "quick brown cat".into()), ("b".into(), 1, "quick brown hare".into())]);
        assert!(!manager.has_document("c").unwrap());
    }
}
