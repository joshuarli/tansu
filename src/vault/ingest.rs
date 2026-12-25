use std::collections::{HashMap, HashSet};

use tansu_note_core::SubmittedSource;

use super::{
    CreateIntent, SaveIntent, V2Result, V2VaultError, VaultRuntime, v2_live_note_row,
};
use crate::api_types::{
    CompleteImportRequest, FailImportRequest, ImportClaim, ImportRecord, IngestItem, IngestOutcome,
    KnownItemsRequest, NoteEventSource, TagSuggestions, V2ApiErrorKind, V2MutationOutcome, V2MutationResponse,
};
use crate::catalog::clients::ApiClient;
use crate::catalog::imports::{ImportUrl, InvalidLink, LeaseStatus};
use crate::catalog::{Catalog, ProvenanceRow, generate_note_id, now_ms};

const MAX_MARKDOWN_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILE_NAME_BYTES: usize = 120;
const MAX_ERROR_CHARS: usize = 500;
const MAX_CLAIM_HOSTS: usize = 64;
const MAX_KNOWN_ITEMS: usize = 100;
const RECENT_IMPORTS: u32 = 100;
const MAX_TAG_SUGGESTIONS: usize = 5;

impl VaultRuntime {
    pub fn authenticate_client(&self, client_id: &str, secret: &str) -> crate::Result<Option<ApiClient>> {
        self.lock_catalog().authenticate_client(client_id, secret)
    }

    pub fn ingest_item(&self, item: &IngestItem) -> V2Result<IngestOutcome> {
        if let Err(message) = validate_item(item) {
            return Ok(IngestOutcome::Rejected { message: message.to_string() });
        }
        let submitted = SubmittedSource::from_stored(&item.markdown);
        let provenance = ProvenanceRow {
            source: Some(item.source.clone()),
            external_id: Some(item.external_id.clone()),
            captured_at_ms: Some(item.captured_at_ms),
            original_url: item.url.clone(),
        };
        let _op = self.lock_op();
        let mut catalog = self.lock_catalog();
        let mutation_id = generate_note_id();
        let Some(known) = catalog.imported_note(&item.source, &item.external_id)? else {
            let note_id = generate_note_id();
            let path = match self.free_import_path(&catalog, item) {
                Err(V2VaultError::Api(V2ApiErrorKind::PathCollision { .. } | V2ApiErrorKind::PathInvalid { .. })) => {
                    return Ok(rejected("no file name can be used for this title"));
                }
                path => path?,
            };
            let response = self.create_locked(
                catalog,
                CreateIntent {
                    note_id: &note_id,
                    mutation_id: &mutation_id,
                    payload_hash: submitted.source_hash(),
                    path: path.clone(),
                    submitted: &submitted,
                    ingested_from: Some(&provenance),
                },
            )?;
            return Ok(match response.outcome {
                V2MutationOutcome::Accepted { .. } | V2MutationOutcome::PendingMaterialization { .. } => {
                    IngestOutcome::Created { note_id, path }
                }
                V2MutationOutcome::Conflict { .. } => IngestOutcome::KeptEdited { note_id, path },
            });
        };
        let note_id = known.note_id;
        if known.deleted {
            return Ok(IngestOutcome::Deleted { note_id });
        }
        match self.v2_reconcile_note_before_write(&mut catalog, &note_id) {
            Ok(_) => {}
            Err(V2VaultError::Api(V2ApiErrorKind::NoteNotFound { .. })) => {
                return Ok(IngestOutcome::Deleted { note_id });
            }
            Err(V2VaultError::Api(V2ApiErrorKind::UnresolvedNote { .. })) => {
                return Ok(rejected("the existing note cannot be read; repair it first"));
            }
            Err(V2VaultError::Api(V2ApiErrorKind::PendingMaterialization { .. })) => {
                return Ok(rejected("the existing note still has a write in progress"));
            }
            Err(error) => return Err(error),
        }
        let row = v2_live_note_row(&catalog, &note_id)?;
        let path = row.meta.path.clone();
        let incoming = submitted.source_hash();
        if incoming == row.meta.content_hash || Some(incoming) == known.imported_hash.as_deref() {
            return Ok(IngestOutcome::Unchanged { note_id, path });
        }
        if known.imported_hash.as_deref() != Some(row.meta.content_hash.as_str()) {
            return Ok(IngestOutcome::KeptEdited { note_id, path });
        }
        let V2MutationResponse { outcome, .. } = self.save_locked(
            catalog,
            SaveIntent {
                note_id: &note_id,
                mutation_id: &mutation_id,
                precondition: &row.precondition(),
                submitted: &submitted,
                merge: false,
                payload_hash: incoming,
                kind: "save",
                source: NoteEventSource::Import,
            },
        )?;
        Ok(match outcome {
            V2MutationOutcome::Accepted { .. } | V2MutationOutcome::PendingMaterialization { .. } => {
                IngestOutcome::Updated { note_id, path }
            }
            V2MutationOutcome::Conflict { .. } => IngestOutcome::KeptEdited { note_id, path },
        })
    }

    fn free_import_path(&self, catalog: &Catalog, item: &IngestItem) -> V2Result<String> {
        let name = file_name(&item.title);
        match self.free_path(catalog, &format!("imports/{name}.md")) {
            Err(V2VaultError::Api(V2ApiErrorKind::PathCollision { .. })) => {
                let id = blake3::hash(format!("{}\n{}", item.source, item.external_id).as_bytes()).to_hex();
                self.free_path(catalog, &format!("imports/{name} {}.md", &id[..12]))
            }
            path => path,
        }
    }

    pub fn known_items(&self, request: &KnownItemsRequest) -> V2Result<Vec<String>> {
        if !(1..=MAX_KNOWN_ITEMS).contains(&request.external_ids.len()) {
            return Err(bad_request("ask about 1 to 100 external ids"));
        }
        let catalog = self.lock_catalog();
        let mut known = Vec::new();
        for external_id in &request.external_ids {
            if catalog.imported_note(&request.source, external_id)?.is_some() {
                known.push(external_id.clone());
            }
        }
        Ok(known)
    }

    pub fn save_link(&self, url: &str) -> V2Result<ImportRecord> {
        let link = ImportUrl::parse(url).map_err(|InvalidLink(message)| bad_request(message))?;
        Ok(self.lock_catalog().save_import(&link)?)
    }

    pub fn recent_imports(&self) -> V2Result<Vec<ImportRecord>> {
        Ok(self.lock_catalog().recent_imports(RECENT_IMPORTS)?)
    }

    pub fn import_record(&self, import_id: &str) -> V2Result<Option<ImportRecord>> {
        Ok(self.lock_catalog().import_record(import_id)?)
    }

    pub fn claim_import(&self, hosts: &[String]) -> V2Result<Option<ImportClaim>> {
        if hosts.is_empty() || hosts.len() > MAX_CLAIM_HOSTS {
            return Err(bad_request("a claim must name 1 to 64 hosts"));
        }
        Ok(self.lock_catalog().claim_import(hosts, now_ms())?)
    }

    pub fn complete_import(&self, import_id: &str, request: &CompleteImportRequest) -> V2Result<IngestOutcome> {
        let status = self.lock_catalog().import_lease(import_id, &request.lease_id)?;
        match status {
            LeaseStatus::Held => {}
            LeaseStatus::Finished(outcome) => return Ok(outcome),
            LeaseStatus::Lost => return Err(lease_lost(import_id)),
        }
        let outcome = self.ingest_item(&request.item)?;
        let mut catalog = self.lock_catalog();
        let recorded = match &outcome {
            IngestOutcome::Rejected { message } => {
                let retryable = validate_item(&request.item).is_ok();
                catalog.fail_import(import_id, &request.lease_id, message, retryable)?
            }
            _ => catalog.finish_import(import_id, &request.lease_id, &outcome)?,
        };
        if recorded { Ok(outcome) } else { Err(lease_lost(import_id)) }
    }

    pub fn fail_import(&self, import_id: &str, request: &FailImportRequest) -> V2Result<()> {
        let error = request.error.trim().chars().take(MAX_ERROR_CHARS).collect::<String>();
        if error.is_empty() {
            return Err(bad_request("a failed import needs an error"));
        }
        if self.lock_catalog().fail_import(import_id, &request.lease_id, &error, request.retryable)? {
            Ok(())
        } else {
            Err(lease_lost(import_id))
        }
    }

    pub fn suggest_tags(&self, note_id: &str) -> V2Result<TagSuggestions> {
        let document = self.v2_open_note(note_id)?;
        let mut used: HashMap<String, usize> = HashMap::new();
        for tag in self.v2_notes()?.into_iter().flat_map(|note| note.tags) {
            *used.entry(tag).or_default() += 1;
        }
        used.retain(|tag, _| !document.meta.tags.contains(tag));
        Ok(TagSuggestions { tags: rank_tags(&used, &document.meta.title, &document.content) })
    }
}

fn rank_tags(used: &HashMap<String, usize>, title: &str, body: &str) -> Vec<String> {
    let mut by_first_word: HashMap<String, Vec<(Vec<String>, &str)>> = HashMap::new();
    for tag in used.keys() {
        let phrase = words(tag);
        if let Some(first) = phrase.first() {
            by_first_word.entry(first.clone()).or_default().push((phrase, tag));
        }
    }
    let mentions = |text: &str| {
        let text = words(text);
        let mut found: HashMap<&str, usize> = HashMap::new();
        for (index, word) in text.iter().enumerate() {
            for (phrase, tag) in by_first_word.get(word).into_iter().flatten() {
                if text[index..].starts_with(phrase) {
                    *found.entry(tag).or_default() += 1;
                }
            }
        }
        found
    };
    let in_title = mentions(title);
    let in_body = mentions(body);
    let mut ranked = in_title.keys().chain(in_body.keys()).copied().collect::<HashSet<_>>()
        .into_iter().collect::<Vec<_>>();
    ranked.sort_by_key(|tag| {
        (
            !in_title.contains_key(tag),
            std::cmp::Reverse(in_body.get(tag).copied().unwrap_or(0)),
            std::cmp::Reverse(used[*tag]),
            *tag,
        )
    });
    ranked.into_iter().take(MAX_TAG_SUGGESTIONS).map(str::to_string).collect()
}

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(|word| {
            let word = word.to_lowercase();
            match word.strip_suffix('s') {
                Some(stem) if stem.len() > 2 && !stem.ends_with('s') => stem.to_string(),
                _ => word,
            }
        })
        .collect()
}

fn validate_item(item: &IngestItem) -> Result<(), &'static str> {
    if !is_source_name(&item.source) {
        return Err("source must be 1 to 64 lowercase letters, digits or hyphens");
    }
    if !(1..=512).contains(&item.external_id.len()) || item.external_id.chars().any(char::is_control) {
        return Err("externalId must be 1 to 512 printable bytes");
    }
    if item.title.trim().is_empty() || item.title.len() > 500 {
        return Err("title must be 1 to 500 bytes");
    }
    if let Some(url) = &item.url {
        ImportUrl::parse(url).map_err(|InvalidLink(message)| message)?;
    }
    if item.captured_at_ms < 0 {
        return Err("capturedAtMs must not be negative");
    }
    if item.markdown.trim().is_empty() {
        return Err("markdown must not be empty");
    }
    if item.markdown.len() > MAX_MARKDOWN_BYTES {
        return Err("markdown must be at most 8 MiB");
    }
    Ok(())
}

pub(super) fn is_source_name(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

fn file_name(title: &str) -> String {
    let cleaned = title
        .chars()
        .map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { ' ' } else { c })
        .collect::<String>();
    let joined = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut end = joined.len().min(MAX_FILE_NAME_BYTES);
    while !joined.is_char_boundary(end) {
        end -= 1;
    }
    let name = joined[..end].trim_matches(|c: char| c == '.' || c.is_whitespace());
    if name.is_empty() { "Untitled".to_string() } else { name.to_string() }
}

fn rejected(message: &str) -> IngestOutcome {
    IngestOutcome::Rejected { message: message.to_string() }
}

pub(super) fn bad_request(message: &str) -> V2VaultError {
    V2VaultError::Api(V2ApiErrorKind::BadRequest { message: message.to_string() })
}

fn lease_lost(import_id: &str) -> V2VaultError {
    V2VaultError::Api(V2ApiErrorKind::ImportLeaseLost { import_id: import_id.to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_types::{V2DeleteNoteRequest, V2NotePrecondition, V2SaveNoteRequest};
    use crate::vault::tests::test_vault_with_notes;

    fn item(external_id: &str, title: &str, markdown: &str) -> IngestItem {
        IngestItem {
            source: "youtube".to_string(),
            external_id: external_id.to_string(),
            title: title.to_string(),
            url: Some("https://www.youtube.com/watch?v=abc".to_string()),
            captured_at_ms: 1_700_000_000_000,
            markdown: markdown.to_string(),
        }
    }

    fn precondition(vault: &VaultRuntime, note_id: &str) -> V2NotePrecondition {
        let meta = vault.v2_open_note(note_id).unwrap().meta;
        V2NotePrecondition {
            base_revision: meta.revision,
            base_source_hash: meta.source_hash,
            base_disk_hash: meta.disk_hash,
        }
    }

    fn save(vault: &VaultRuntime, note_id: &str, content: &str) {
        vault
            .v2_save_note(
                note_id,
                V2SaveNoteRequest {
                    mutation_id: generate_note_id(),
                    precondition: precondition(vault, note_id),
                    content: content.to_string(),
                    source_hash: tansu_note_core::source_hash(content),
                    merge: false,
                },
            )
            .unwrap();
    }

    fn created(outcome: IngestOutcome) -> (String, String) {
        match outcome {
            IngestOutcome::Created { note_id, path } => (note_id, path),
            other => panic!("expected a new note, got {other:?}"),
        }
    }

    #[test]
    fn an_import_still_gets_a_name_when_the_numbered_ones_are_taken() {
        let vault = test_vault_with_notes(&[]);
        let imports = vault.root().join("imports");
        std::fs::create_dir_all(&imports).unwrap();
        std::fs::write(imports.join("New chat.md"), "taken").unwrap();
        for number in 2..=1000 {
            std::fs::write(imports.join(format!("New chat {number}.md")), "taken").unwrap();
        }
        let first = item("chat-a", "New chat", "# A\n");
        let (note_id, path) = created(vault.ingest_item(&first).unwrap());
        let (_, other) = created(vault.ingest_item(&item("chat-b", "New chat", "# B\n")).unwrap());
        assert_ne!(path, other);
        assert!(path.starts_with("imports/New chat ") && other.starts_with("imports/New chat "), "{path} {other}");
        assert_eq!(vault.ingest_item(&first).unwrap(), IngestOutcome::Unchanged { note_id, path });
    }

    #[test]
    fn repeating_an_import_changes_nothing_and_a_new_version_updates_it() {
        let vault = test_vault_with_notes(&[]);
        let first = item("abc", "Salmon", "# Salmon\n\none\n");
        let (note_id, path) = created(vault.ingest_item(&first).unwrap());
        assert_eq!(path, "imports/Salmon.md");
        let revision = vault.v2_open_note(&note_id).unwrap().meta.revision;
        let same = IngestOutcome::Unchanged { note_id: note_id.clone(), path: path.clone() };
        assert_eq!(vault.ingest_item(&first).unwrap(), same);
        assert_eq!(vault.v2_open_note(&note_id).unwrap().meta.revision, revision);
        assert_eq!(vault.v2_notes().unwrap().len(), 1);

        let second = item("abc", "Salmon", "# Salmon\n\ntwo\n");
        assert_eq!(
            vault.ingest_item(&second).unwrap(),
            IngestOutcome::Updated { note_id: note_id.clone(), path: path.clone() },
        );
        assert_eq!(vault.v2_open_note(&note_id).unwrap().content, second.markdown);
        assert_eq!(vault.ingest_item(&second).unwrap(), same);
        assert_eq!(vault.v2_list_revisions(&note_id).unwrap().len(), 2);
    }

    #[test]
    fn a_source_counts_the_notes_it_still_has() {
        let vault = test_vault_with_notes(&[("own.md", "# Mine\n")]);
        assert_eq!(vault.sources().unwrap().collections, []);
        created(vault.ingest_item(&item("a", "A", "one\n")).unwrap());
        let (note_id, _) = created(vault.ingest_item(&item("b", "B", "two\n")).unwrap());
        vault.ingest_item(&item("a", "A", "one, updated\n")).unwrap();
        let count = || {
            let collections = vault.sources().unwrap().collections;
            collections.into_iter().map(|from| (from.source, from.note_count)).collect::<Vec<_>>()
        };
        assert_eq!(count(), [("youtube".to_string(), 2)]);

        let request = V2DeleteNoteRequest {
            mutation_id: generate_note_id(),
            precondition: precondition(&vault, &note_id),
        };
        vault.v2_delete_note(&note_id, request).unwrap();
        assert_eq!(count(), [("youtube".to_string(), 1)]);
    }

    #[test]
    fn an_edited_note_is_never_overwritten() {
        let vault = test_vault_with_notes(&[]);
        let (note_id, path) = created(vault.ingest_item(&item("a", "A", "original\n")).unwrap());
        save(&vault, &note_id, "my edit\n");
        let kept = IngestOutcome::KeptEdited { note_id: note_id.clone(), path };
        assert_eq!(vault.ingest_item(&item("a", "A", "upstream\n")).unwrap(), kept);
        assert_eq!(vault.v2_open_note(&note_id).unwrap().content, "my edit\n");

        let (outside, path) = created(vault.ingest_item(&item("b", "B", "original\n")).unwrap());
        std::fs::write(vault.root.join(&path), "edited in another app\n").unwrap();
        let outcome = vault.ingest_item(&item("b", "B", "upstream\n")).unwrap();
        assert_eq!(outcome, IngestOutcome::KeptEdited { note_id: outside, path: path.clone() });
        assert_eq!(std::fs::read_to_string(vault.root.join(&path)).unwrap(), "edited in another app\n");
    }

    #[test]
    fn a_deleted_note_stays_deleted() {
        let vault = test_vault_with_notes(&[]);
        let (note_id, _) = created(vault.ingest_item(&item("a", "A", "text\n")).unwrap());
        vault
            .v2_delete_note(
                &note_id,
                V2DeleteNoteRequest {
                    mutation_id: generate_note_id(),
                    precondition: precondition(&vault, &note_id),
                },
            )
            .unwrap();
        let (removed, path) = created(vault.ingest_item(&item("b", "B", "text\n")).unwrap());
        std::fs::remove_file(vault.root.join(path)).unwrap();
        for (external_id, note_id) in [("a", note_id), ("b", removed)] {
            let expected = IngestOutcome::Deleted { note_id };
            assert_eq!(vault.ingest_item(&item(external_id, "X", "text\n")).unwrap(), expected);
            assert_eq!(vault.ingest_item(&item(external_id, "X", "newer\n")).unwrap(), expected);
        }
        assert!(vault.v2_notes().unwrap().is_empty());
    }

    #[test]
    fn items_with_the_same_title_become_separate_notes() {
        let vault = test_vault_with_notes(&[]);
        let paths = ["a", "b", "c"].map(|id| created(vault.ingest_item(&item(id, "Same: title?", id)).unwrap()).1);
        assert_eq!(paths, ["imports/Same title.md", "imports/Same title 2.md", "imports/Same title 3.md"]);
    }

    #[test]
    fn hostile_titles_stay_inside_the_imports_folder() {
        let vault = test_vault_with_notes(&[]);
        for (id, title) in ["../../etc/passwd", "..", "/", ".hidden", "a\0b", &"é".repeat(200)].into_iter().enumerate() {
            let (_, path) = created(vault.ingest_item(&item(&id.to_string(), title, "x")).unwrap());
            assert_eq!(path.matches('/').count(), 1, "{path}");
            assert!(path.starts_with("imports/") && !path.starts_with("imports/."), "{path}");
        }
    }

    #[test]
    fn invalid_items_are_rejected_without_a_note() {
        let vault = test_vault_with_notes(&[]);
        let good = item("a", "A", "text");
        for bad in [
            IngestItem { source: "You Tube".into(), ..good.clone() },
            IngestItem { external_id: String::new(), ..good.clone() },
            IngestItem { title: " ".into(), ..good.clone() },
            IngestItem { url: Some("javascript:alert(1)".into()), ..good.clone() },
            IngestItem { captured_at_ms: -1, ..good.clone() },
            IngestItem { markdown: " \n".into(), ..good.clone() },
        ] {
            assert!(matches!(vault.ingest_item(&bad).unwrap(), IngestOutcome::Rejected { .. }), "{bad:?}");
        }
        assert!(vault.v2_notes().unwrap().is_empty());
    }

    #[test]
    fn a_completed_import_can_be_reported_twice_but_a_lost_lease_cannot() {
        let vault = test_vault_with_notes(&[]);
        let saved = vault.save_link("https://www.youtube.com/watch?v=abc").unwrap();
        let claim = vault.claim_import(&["www.youtube.com".to_string()]).unwrap().unwrap();
        assert_eq!(claim.import_id, saved.import_id);
        let request = CompleteImportRequest { lease_id: claim.lease_id, item: item("abc", "A", "text") };
        let outcome = vault.complete_import(&saved.import_id, &request).unwrap();
        assert_eq!(vault.complete_import(&saved.import_id, &request).unwrap(), outcome);
        let stale = CompleteImportRequest { lease_id: "other".into(), item: item("zzz", "Z", "text") };
        assert!(matches!(
            vault.complete_import(&saved.import_id, &stale),
            Err(V2VaultError::Api(V2ApiErrorKind::ImportLeaseLost { .. })),
        ));
        assert_eq!(vault.v2_notes().unwrap().len(), 1);
    }

    #[test]
    fn an_invalid_item_fails_its_import_without_retries() {
        let vault = test_vault_with_notes(&[]);
        let saved = vault.save_link("https://www.youtube.com/watch?v=abc").unwrap();
        let claim = vault.claim_import(&["www.youtube.com".to_string()]).unwrap().unwrap();
        let request = CompleteImportRequest { lease_id: claim.lease_id, item: item("abc", "", "text") };
        let outcome = vault.complete_import(&saved.import_id, &request).unwrap();
        assert!(matches!(outcome, IngestOutcome::Rejected { .. }));
        let record = vault.import_record(&saved.import_id).unwrap().unwrap();
        assert!(matches!(record.state, crate::api_types::ImportState::Failed { .. }));
    }

    #[test]
    fn tag_suggestions_use_only_existing_tags_the_note_mentions() {
        let vault = test_vault_with_notes(&[
            ("one.md", "---\ntags: [recipe, fish, olive-oil, art]\n---\n# One\n"),
            ("two.md", "---\ntags: [travel]\n---\n# Two\n"),
        ]);
        let text = "---\ntags: [fish]\n---\n# Salmon recipes\n\nFish with olive oil, olive oil. Start here.\n";
        let (note_id, _) = created(vault.ingest_item(&item("a", "Salmon recipes", text)).unwrap());
        assert_eq!(vault.suggest_tags(&note_id).unwrap().tags, ["recipe", "olive-oil"]);
    }
}
