use tansu_note_core::{NoteState, SubmittedSource};

use super::ingest::bad_request;
use super::{
    CreateIntent, SaveIntent, V2Result, V2VaultError, VaultRuntime, v2_existing_mutation,
    v2_live_note_row, v2_request_hash, v2_submitted_source_error,
};
use crate::api_types::{
    NoteEventSource, RecoverNoteRequest, RecoverNoteResponse, RecoveredState, V2ApiErrorKind,
    V2DeleteNoteRequest, V2MutationOutcome, V2MutationResponse, V2NotePrecondition,
    V2RenameNoteRequest,
};
use crate::catalog::epochs::{EpochBase, EpochHistory};
use crate::catalog::{NoteRow, generate_note_id};
use crate::history::validate_note_id;
use crate::paths::normalize_note_path;

struct LiveCopy {
    path: String,
    submitted: SubmittedSource,
}

impl VaultRuntime {
    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn recover_note(
        &self,
        note_id: &str,
        request: &RecoverNoteRequest,
    ) -> V2Result<RecoverNoteResponse> {
        if request.epoch == self.epoch {
            return Err(bad_request("the note already belongs to the current epoch"));
        }
        validate_note_id(note_id)?;
        let _op = self.lock_op();
        let history = self.lock_catalog().epoch_history(&request.epoch, note_id)?;
        let base = history.base();
        let (outcome, seen) = match &request.state {
            RecoveredState::Live {
                path,
                content,
                source_hash,
            } => {
                let submitted = SubmittedSource::from_editor(content, source_hash)
                    .map_err(v2_submitted_source_error)?;
                let path = normalize_note_path(path)
                    .map_err(|reason| V2VaultError::Api(V2ApiErrorKind::PathInvalid { reason }))?;
                if base.is_some_and(|base| base.revision >= request.revision) {
                    return self.repeated_recovery(note_id, request);
                }
                let copy = LiveCopy { path, submitted };
                let (outcome, path) = self.recover_live(note_id, request, &history, &copy)?;
                (
                    outcome,
                    Some((copy.submitted.source_hash().to_string(), path)),
                )
            }
            RecoveredState::Deleted => {
                if base.is_some_and(|base| base.revision > request.revision) {
                    return Ok(RecoverNoteResponse::Superseded);
                }
                let outcome = self.recover_deleted(note_id, base)?;
                let seen = base.filter(|_| matches!(outcome, RecoverNoteResponse::Deleted));
                (
                    outcome,
                    seen.map(|base| (base.source_hash.clone(), base.path.clone())),
                )
            }
        };
        if let (EpochHistory::Known(_), Some((source_hash, path))) = (&history, seen) {
            self.lock_catalog().advance_epoch_base(
                &request.epoch,
                note_id,
                &EpochBase {
                    revision: request.revision,
                    source_hash,
                    path,
                },
            )?;
        }
        Ok(outcome)
    }

    /// A client that lost the first answer still has to learn which draft holds its text.
    fn repeated_recovery(
        &self,
        note_id: &str,
        request: &RecoverNoteRequest,
    ) -> V2Result<RecoverNoteResponse> {
        let (mutation_id, payload_hash) = recovery_mutation(note_id, request)?;
        let mut catalog = self.lock_catalog();
        let earlier = v2_existing_mutation(self, &mut catalog, &mutation_id, &payload_hash)?;
        Ok(match earlier.map(|response| response.outcome) {
            Some(V2MutationOutcome::Conflict { current, draft }) => {
                RecoverNoteResponse::Conflict { current, draft }
            }
            _ => RecoverNoteResponse::Superseded,
        })
    }

    fn recover_live(
        &self,
        note_id: &str,
        request: &RecoverNoteRequest,
        history: &EpochHistory,
        copy: &LiveCopy,
    ) -> V2Result<(RecoverNoteResponse, String)> {
        let base = history.base();
        let source_hash = copy.submitted.source_hash();
        let (mutation_id, payload_hash) = recovery_mutation(note_id, request)?;
        let response = {
            let mut catalog = self.lock_catalog();
            if let Some(response) =
                v2_existing_mutation(self, &mut catalog, &mutation_id, &payload_hash)?
            {
                response
            } else {
                if matches!(history, EpochHistory::Unknown)
                    && catalog.note_ever_had(note_id, source_hash)?
                {
                    return Ok((RecoverNoteResponse::Superseded, copy.path.clone()));
                }
                let row = catalog.note_row_by_id(note_id)?;
                let fresh_id = generate_note_id();
                let new_note_id = match &row {
                    None => {
                        let twin = catalog.note_by_path_key(&crate::paths::path_key(&copy.path))?;
                        if twin.is_some_and(|twin| twin.content_hash == source_hash) {
                            return Ok((RecoverNoteResponse::Superseded, copy.path.clone()));
                        }
                        Some(note_id)
                    }
                    Some(NoteRow {
                        state: NoteState::Tombstoned,
                        ..
                    }) => Some(fresh_id.as_str()),
                    Some(_) => None,
                };
                if let Some(new_note_id) = new_note_id {
                    let path = self.free_path(&catalog, &copy.path)?;
                    self.create_locked(
                        catalog,
                        CreateIntent {
                            note_id: new_note_id,
                            mutation_id: &mutation_id,
                            payload_hash: &payload_hash,
                            path,
                            submitted: &copy.submitted,
                            ingested_from: None,
                        },
                    )?
                } else {
                    self.v2_reconcile_note_before_write(&mut catalog, note_id)?;
                    let row = v2_live_note_row(&catalog, note_id)?;
                    let precondition = V2NotePrecondition {
                        base_revision: base.map_or(0, |base| base.revision),
                        base_source_hash: base
                            .map_or(&row.meta.content_hash, |base| &base.source_hash)
                            .clone(),
                        base_disk_hash: row.visible_hash.clone(),
                    };
                    if row.meta.content_hash == source_hash {
                        V2MutationResponse {
                            mutation_id,
                            outcome: V2MutationOutcome::Accepted { result: None },
                        }
                    } else {
                        self.save_locked(
                            catalog,
                            SaveIntent {
                                note_id,
                                mutation_id: &mutation_id,
                                precondition: &precondition,
                                submitted: &copy.submitted,
                                merge: base.is_some(),
                                payload_hash: &payload_hash,
                                kind: "save",
                                source: NoteEventSource::User,
                            },
                        )?
                    }
                }
            }
        };
        let path = match (&response.outcome, base) {
            (V2MutationOutcome::PendingMaterialization { .. }, _) => copy.path.clone(),
            (_, Some(base)) => self.recover_rename(note_id, base, &copy.path)?,
            (V2MutationOutcome::Accepted { result: Some(created) }, None) => created.path.clone(),
            (_, None) => copy.path.clone(),
        };
        let outcome = match response.outcome {
            V2MutationOutcome::Accepted { .. } => RecoverNoteResponse::Recovered,
            V2MutationOutcome::Conflict { current, draft } => {
                RecoverNoteResponse::Conflict { current, draft }
            }
            V2MutationOutcome::PendingMaterialization { operation_id } => {
                return Err(V2VaultError::Api(V2ApiErrorKind::PendingMaterialization {
                    note_id: note_id.to_string(),
                    operation_id,
                }));
            }
        };
        Ok((outcome, path))
    }

    /// Returns the path that a later copy's path is compared with.
    fn recover_rename(&self, note_id: &str, base: &EpochBase, path: &str) -> V2Result<String> {
        if base.path == path {
            return Ok(path.to_string());
        }
        let catalog = self.lock_catalog();
        let Some(row) = catalog.note_row_by_id(note_id)? else {
            return Ok(path.to_string());
        };
        if row.state != NoteState::Live || row.meta.path != base.path {
            return Ok(path.to_string());
        }
        let renamed = self.rename_locked(
            catalog,
            note_id,
            V2RenameNoteRequest {
                mutation_id: generate_note_id(),
                path: path.to_string(),
                precondition: row.precondition(),
            },
        );
        match renamed {
            Ok(_) => Ok(path.to_string()),
            Err(V2VaultError::Api(V2ApiErrorKind::PathCollision { .. })) => Ok(base.path.clone()),
            Err(error) => Err(error),
        }
    }

    fn recover_deleted(&self, note_id: &str, base: Option<&EpochBase>) -> V2Result<RecoverNoteResponse> {
        let catalog = self.lock_catalog();
        let Some(row) = catalog.note_row_by_id(note_id)? else {
            return Ok(RecoverNoteResponse::Deleted);
        };
        if row.state == NoteState::Tombstoned {
            return Ok(RecoverNoteResponse::Deleted);
        }
        if base.is_none_or(|base| base.source_hash != row.meta.content_hash) {
            return Ok(RecoverNoteResponse::Superseded);
        }
        let response = self.delete_locked(
            catalog,
            note_id,
            V2DeleteNoteRequest {
                mutation_id: generate_note_id(),
                precondition: row.precondition(),
            },
        )?;
        match response.outcome {
            V2MutationOutcome::PendingMaterialization { operation_id } => {
                Err(V2VaultError::Api(V2ApiErrorKind::PendingMaterialization {
                    note_id: note_id.to_string(),
                    operation_id,
                }))
            }
            _ => Ok(RecoverNoteResponse::Deleted),
        }
    }
}

fn recovery_mutation(note_id: &str, request: &RecoverNoteRequest) -> V2Result<(String, String)> {
    let payload_hash = v2_request_hash("recover", Some(note_id), request)?;
    let mutation_id = format!("recover-{}", blake3::hash(payload_hash.as_bytes()).to_hex());
    Ok((mutation_id, payload_hash))
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};
    use std::fs;
    use std::path::{Path, PathBuf};

    use deser::Deserialize;

    use super::*;
    use crate::api_types::{V2CreateNoteRequest, V2NoteMeta, V2SaveNoteRequest};
    use crate::config::ResolvedVault;
    use crate::failure_point::{self, FailurePoint};
    use crate::vault::tests::{reopen, reopenable_vault, v2_create, v2_save};

    const FIRST: &str = "One line.\n\nMiddle line.\n\nLast line.\n";

    struct Device {
        epoch: String,
        meta: V2NoteMeta,
        content: String,
    }

    impl Device {
        fn holding(vault: &VaultRuntime, note_id: &str) -> Self {
            let document = vault.v2_open_note(note_id).unwrap();
            Self {
                epoch: vault.epoch().to_string(),
                meta: document.meta,
                content: document.content,
            }
        }

        fn live(&self) -> RecoverNoteRequest {
            RecoverNoteRequest {
                epoch: self.epoch.clone(),
                revision: self.meta.revision,
                state: RecoveredState::Live {
                    path: self.meta.path.clone(),
                    content: self.content.clone(),
                    source_hash: self.meta.source_hash.clone(),
                },
            }
        }

        fn deleted(&self) -> RecoverNoteRequest {
            RecoverNoteRequest {
                state: RecoveredState::Deleted,
                ..self.live()
            }
        }

        fn recover(&self, vault: &VaultRuntime) -> &'static str {
            recover(vault, &self.meta.note_id, &self.live())
        }
    }

    fn recover(vault: &VaultRuntime, note_id: &str, request: &RecoverNoteRequest) -> &'static str {
        match vault.recover_note(note_id, request).unwrap() {
            RecoverNoteResponse::Superseded => "superseded",
            RecoverNoteResponse::Recovered => "recovered",
            RecoverNoteResponse::Conflict { .. } => "conflict",
            RecoverNoteResponse::Deleted => "deleted",
        }
    }

    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    fn back_up(config: &ResolvedVault, vault: VaultRuntime) -> (PathBuf, VaultRuntime) {
        drop(vault);
        let backup = tempfile::tempdir().unwrap().keep();
        copy_tree(&config.path, &backup);
        (backup, reopen(config))
    }

    fn restore(config: &ResolvedVault, vault: VaultRuntime, backup: &Path) -> VaultRuntime {
        drop(vault);
        fs::remove_dir_all(&config.path).unwrap();
        copy_tree(backup, &config.path);
        reopen(config)
    }

    fn edit(vault: &VaultRuntime, note_id: &str, from: &str, to: &str) {
        let document = vault.v2_open_note(note_id).unwrap();
        let content = document.content.replace(from, to);
        assert_ne!(content, document.content);
        let saved = v2_save(vault, &document.meta, &generate_note_id(), &content).unwrap();
        assert!(matches!(saved.outcome, V2MutationOutcome::Accepted { .. }));
    }

    fn rename(vault: &VaultRuntime, note_id: &str, path: &str) {
        let precondition = vault
            .lock_catalog()
            .note_row_by_id(note_id)
            .unwrap()
            .unwrap()
            .precondition();
        let request = V2RenameNoteRequest {
            mutation_id: generate_note_id(),
            path: path.to_string(),
            precondition,
        };
        vault.v2_rename_note(note_id, request).unwrap();
    }

    fn delete(vault: &VaultRuntime, note_id: &str) {
        let precondition = vault
            .lock_catalog()
            .note_row_by_id(note_id)
            .unwrap()
            .unwrap()
            .precondition();
        vault
            .v2_delete_note(
                note_id,
                V2DeleteNoteRequest {
                    mutation_id: generate_note_id(),
                    precondition,
                },
            )
            .unwrap();
    }

    fn content(vault: &VaultRuntime, note_id: &str) -> String {
        vault.v2_open_note(note_id).unwrap().content
    }

    fn paths(vault: &VaultRuntime) -> Vec<String> {
        let mut paths: Vec<String> = vault
            .v2_notes()
            .unwrap()
            .into_iter()
            .map(|note| note.path)
            .collect();
        paths.sort();
        paths
    }

    #[derive(Debug, Deserialize)]
    struct Rules {
        cases: Vec<RuleCase>,
    }

    #[derive(Debug, Deserialize)]
    struct RuleCase {
        name: String,
        steps: Vec<RuleStep>,
        notes: BTreeMap<String, String>,
        drafts: Vec<String>,
    }

    #[derive(Debug, Default, Deserialize)]
    #[deser(default)]
    struct RuleStep {
        #[deser(rename = "do")]
        action: String,
        note: String,
        path: String,
        text: String,
        base: String,
        held: String,
        #[deser(rename = "as")]
        name: String,
        answer: Option<String>,
    }

    /// The model separates the regions of a text with `|`.
    fn markdown(regions: &str) -> String {
        format!("{}\n", regions.replace('|', "\n\nMiddle line.\n\n"))
    }

    fn answer_of(written: V2Result<V2MutationResponse>) -> &'static str {
        match written.map(|response| response.outcome) {
            Ok(V2MutationOutcome::Accepted { .. }) => "accepted",
            Ok(V2MutationOutcome::Conflict { .. }) => "conflicted",
            Err(V2VaultError::Api(V2ApiErrorKind::PathCollision { .. })) => "pathTaken",
            Err(V2VaultError::Api(V2ApiErrorKind::NoteNotFound { .. })) => "notFound",
            Err(V2VaultError::Api(
                V2ApiErrorKind::SourceHashMismatch { .. }
                | V2ApiErrorKind::DiskHashMismatch { .. }
                | V2ApiErrorKind::RevisionMismatch { .. },
            )) => "stale",
            other => panic!("unexpected {other:?}"),
        }
    }

    fn write(
        vault: &VaultRuntime,
        step: &RuleStep,
        ids: &mut HashMap<String, String>,
        held: &HashMap<String, Device>,
    ) -> &'static str {
        let mutation_id = generate_note_id();
        let content = markdown(&step.text);
        let source_hash = tansu_note_core::source_hash(&content);
        if step.action == "create" {
            let note_id = generate_note_id();
            ids.insert(step.note.clone(), note_id.clone());
            return answer_of(vault.v2_create_note(V2CreateNoteRequest {
                note_id: Some(note_id),
                mutation_id,
                path: step.path.clone(),
                content,
                source_hash,
            }));
        }
        let note_id = &ids[&step.note];
        let base = &held[&step.base].meta;
        let precondition = V2NotePrecondition {
            base_revision: base.revision,
            base_source_hash: base.source_hash.clone(),
            base_disk_hash: base.disk_hash.clone(),
        };
        answer_of(match step.action.as_str() {
            "save" => vault.v2_save_note(
                note_id,
                V2SaveNoteRequest {
                    mutation_id,
                    precondition,
                    content,
                    source_hash,
                    merge: true,
                },
            ),
            "rename" => vault.v2_rename_note(
                note_id,
                V2RenameNoteRequest {
                    mutation_id,
                    path: step.path.clone(),
                    precondition,
                },
            ),
            "delete" => vault.v2_delete_note(
                note_id,
                V2DeleteNoteRequest {
                    mutation_id,
                    precondition,
                },
            ),
            action => panic!("there is no step {action}"),
        })
    }

    #[test]
    fn the_server_answers_as_the_model_in_the_browser_tests_does() {
        let rules: Rules =
            deser_json::from_str(include_str!("../../web/ts/sync/save-rules.json")).unwrap();
        for RuleCase {
            name,
            steps,
            notes,
            drafts,
        } in rules.cases
        {
            let (config, mut vault) = reopenable_vault(&[]);
            let mut ids: HashMap<String, String> = HashMap::new();
            let mut held: HashMap<String, Device> = HashMap::new();
            let mut backup = PathBuf::new();
            for step in steps {
                let answer = match step.action.as_str() {
                    "hold" => {
                        held.insert(step.name, Device::holding(&vault, &ids[&step.note]));
                        continue;
                    }
                    "backUp" => {
                        (backup, vault) = back_up(&config, vault);
                        continue;
                    }
                    "restore" => {
                        vault = restore(&config, vault, &backup);
                        continue;
                    }
                    "recover" => held[&step.held].recover(&vault),
                    "recoverDeleted" => {
                        let device = &held[&step.held];
                        recover(&vault, &device.meta.note_id, &device.deleted())
                    }
                    _ => write(&vault, &step, &mut ids, &held),
                };
                let answer = if answer == "conflict" {
                    "conflicted"
                } else {
                    answer
                };
                assert_eq!(Some(answer), step.answer.as_deref(), "{name}: {step:?}");
            }
            let kept: BTreeMap<String, String> = vault
                .v2_notes()
                .unwrap()
                .into_iter()
                .map(|note| (note.path, content(&vault, &note.note_id)))
                .collect();
            let expected: BTreeMap<String, String> = notes
                .into_iter()
                .map(|(path, text)| (path, markdown(&text)))
                .collect();
            assert_eq!(kept, expected, "{name}");
            let mut stored: Vec<String> = ids
                .values()
                .flat_map(|note_id| {
                    (1..).map_while(|draft_id| {
                        vault
                            .v2_open_conflict_draft(note_id, draft_id)
                            .ok()
                            .map(|draft| draft.content)
                    })
                })
                .collect();
            stored.sort();
            let expected: Vec<String> = drafts.iter().map(|text| markdown(text)).collect();
            assert_eq!(stored, expected, "{name}");
        }
    }

    #[test]
    fn a_restart_keeps_the_epoch_and_a_replaced_database_begins_another() {
        let (config, vault) = reopenable_vault(&[]);
        let first = vault.epoch().to_string();
        assert_eq!(vault.v2_vault_bootstrap().unwrap().epoch, first);
        let (backup, vault) = back_up(&config, vault);
        assert_eq!(vault.epoch(), first);
        let vault = restore(&config, vault, &backup);
        let second = vault.epoch().to_string();
        assert_ne!(second, first);
        vault.lock_catalog().request_new_epoch().unwrap();
        assert_eq!(vault.epoch(), second);
        drop(vault);
        let vault = reopen(&config);
        let third = vault.epoch().to_string();
        assert!(third != second && third != first);
        drop(vault);
        assert_eq!(reopen(&config).epoch(), third);
    }

    #[test]
    fn every_client_order_returns_the_newest_lost_write() {
        for newest_first in [false, true] {
            let (config, vault) = reopenable_vault(&[]);
            let note_id = v2_create(&vault, "a.md", FIRST).note_id;
            let stale = Device::holding(&vault, &note_id);
            let (backup, vault) = back_up(&config, vault);
            edit(&vault, &note_id, "One line.", "One lost edit.");
            let older = Device::holding(&vault, &note_id);
            edit(&vault, &note_id, "Last line.", "Last lost edit.");
            let newest = Device::holding(&vault, &note_id);
            let vault = restore(&config, vault, &backup);
            assert_eq!(content(&vault, &note_id), FIRST);

            assert_eq!(stale.recover(&vault), "superseded");
            if newest_first {
                assert_eq!(newest.recover(&vault), "recovered");
                assert_eq!(older.recover(&vault), "superseded");
            } else {
                assert_eq!(older.recover(&vault), "recovered");
                assert_eq!(newest.recover(&vault), "recovered");
            }
            assert_eq!(content(&vault, &note_id), newest.content);
            assert_eq!(newest.recover(&vault), "superseded");
        }
    }

    #[test]
    fn a_lost_write_merges_with_an_edit_made_after_the_restore() {
        let (config, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let (backup, vault) = back_up(&config, vault);
        edit(&vault, &note_id, "One line.", "One lost edit.");
        let device = Device::holding(&vault, &note_id);
        let vault = restore(&config, vault, &backup);
        edit(&vault, &note_id, "Last line.", "Last new edit.");
        assert_eq!(device.recover(&vault), "recovered");
        assert_eq!(
            content(&vault, &note_id),
            "One lost edit.\n\nMiddle line.\n\nLast new edit.\n"
        );
    }

    #[test]
    fn a_lost_write_over_the_same_text_becomes_a_conflict_draft() {
        let (config, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let (backup, vault) = back_up(&config, vault);
        edit(&vault, &note_id, "One line.", "One lost edit.");
        let device = Device::holding(&vault, &note_id);
        let vault = restore(&config, vault, &backup);
        edit(&vault, &note_id, "One line.", "One new edit.");
        assert_eq!(device.recover(&vault), "conflict");
        assert_eq!(
            content(&vault, &note_id),
            FIRST.replace("One line.", "One new edit.")
        );
        assert_eq!(
            vault.v2_open_conflict_draft(&note_id, 1).unwrap().content,
            device.content
        );
        let repeated = vault.recover_note(&note_id, &device.live()).unwrap();
        let RecoverNoteResponse::Conflict { draft, .. } = repeated else {
            panic!("the repeated request names the draft");
        };
        assert_eq!(draft.draft_id, 1);
        assert!(vault.v2_open_conflict_draft(&note_id, 2).is_err());
    }

    #[test]
    fn a_note_created_after_the_backup_returns_with_its_id() {
        let (config, vault) = reopenable_vault(&[]);
        let (backup, vault) = back_up(&config, vault);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let device = Device::holding(&vault, &note_id);
        let vault = restore(&config, vault, &backup);
        v2_create(&vault, "a.md", "Another note took the path.\n");
        assert_eq!(device.recover(&vault), "recovered");
        assert_eq!(content(&vault, &note_id), FIRST);
        assert_eq!(paths(&vault), ["a 2.md", "a.md"]);
        assert_eq!(device.recover(&vault), "superseded");
    }

    #[test]
    fn a_note_whose_file_outlived_the_catalog_is_not_duplicated() {
        let (config, vault) = reopenable_vault(&[]);
        let (backup, vault) = back_up(&config, vault);
        let device = Device::holding(&vault, &v2_create(&vault, "a.md", FIRST).note_id);
        fs::write(backup.join("a.md"), FIRST).unwrap();
        let vault = restore(&config, vault, &backup);
        assert_eq!(device.recover(&vault), "superseded");
        assert_eq!(paths(&vault), ["a.md"]);
    }

    #[test]
    fn a_lost_write_to_a_note_deleted_after_the_restore_becomes_a_new_note() {
        let (config, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let (backup, vault) = back_up(&config, vault);
        edit(&vault, &note_id, "One line.", "One lost edit.");
        let device = Device::holding(&vault, &note_id);
        let vault = restore(&config, vault, &backup);
        delete(&vault, &note_id);
        assert_eq!(device.recover(&vault), "recovered");
        let notes = vault.v2_notes().unwrap();
        assert_eq!(notes.len(), 1);
        assert_ne!(notes[0].note_id, note_id);
        assert_eq!(content(&vault, &notes[0].note_id), device.content);
    }

    #[test]
    fn lost_renames_and_deletes_replay_unless_the_note_changed() {
        let (config, vault) = reopenable_vault(&[]);
        let ids: Vec<String> = ["moved.md", "gone.md", "kept.md"]
            .iter()
            .map(|path| v2_create(&vault, path, &format!("{FIRST}{path}\n")).note_id)
            .collect();
        let gone = Device::holding(&vault, &ids[1]);
        let kept = Device::holding(&vault, &ids[2]);
        let (backup, vault) = back_up(&config, vault);
        rename(&vault, &ids[0], "new.md");
        let moved = Device::holding(&vault, &ids[0]);
        let vault = restore(&config, vault, &backup);
        edit(&vault, &ids[2], "One line.", "One new edit.");

        assert_eq!(moved.recover(&vault), "recovered");
        assert_eq!(
            recover(&vault, &ids[1], &gone.deleted()),
            "deleted"
        );
        assert_eq!(
            recover(&vault, &ids[1], &gone.deleted()),
            "deleted"
        );
        assert_eq!(
            recover(&vault, &ids[2], &kept.deleted()),
            "superseded"
        );
        assert_eq!(paths(&vault), ["kept.md", "new.md"]);
    }

    #[test]
    fn a_rename_follows_a_recovery_that_could_not_use_the_wanted_path() {
        let (config, vault) = reopenable_vault(&[]);
        let old_id = v2_create(&vault, "old.md", FIRST).note_id;
        let (backup, vault) = back_up(&config, vault);
        let new_id = v2_create(&vault, "new.md", "A lost note.\n").note_id;
        rename(&vault, &old_id, "wanted.md");
        let first = [&old_id, &new_id].map(|id| Device::holding(&vault, id));
        rename(&vault, &old_id, "old moved.md");
        rename(&vault, &new_id, "new moved.md");
        let last = [&old_id, &new_id].map(|id| Device::holding(&vault, id));
        let vault = restore(&config, vault, &backup);
        v2_create(&vault, "wanted.md", "Takes one path.\n");
        v2_create(&vault, "new.md", "Takes the other path.\n");
        for device in &first {
            assert_eq!(device.recover(&vault), "recovered");
        }
        assert_eq!(
            paths(&vault),
            ["new 2.md", "new.md", "old.md", "wanted.md"]
        );
        for device in &last {
            assert_eq!(device.recover(&vault), "recovered");
        }
        assert_eq!(
            paths(&vault),
            ["new moved.md", "new.md", "old moved.md", "wanted.md"]
        );
    }

    #[test]
    fn a_refused_delete_does_not_hide_a_lost_write_of_the_same_revision() {
        let (config, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let (backup, vault) = back_up(&config, vault);
        edit(&vault, &note_id, "One line.", "One lost edit.");
        let device = Device::holding(&vault, &note_id);
        let vault = restore(&config, vault, &backup);
        edit(&vault, &note_id, "Last line.", "Last new edit.");
        assert_eq!(
            recover(&vault, &note_id, &device.deleted()),
            "superseded"
        );
        assert_eq!(device.recover(&vault), "recovered");
        assert!(content(&vault, &note_id).starts_with("One lost edit."));
    }

    #[test]
    fn a_copy_from_an_unrelated_history_never_replaces_text() {
        let (config, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let (backup, vault) = back_up(&config, vault);
        let vault = restore(&config, vault, &backup);
        let unchanged = Device::holding(&vault, &note_id);
        edit(&vault, &note_id, "One line.", "One edit between restores.");
        let device = Device::holding(&vault, &note_id);
        let vault = restore(&config, vault, &backup);
        assert_eq!(unchanged.recover(&vault), "superseded");
        assert_eq!(
            recover(&vault, &note_id, &device.deleted()),
            "superseded"
        );
        assert_eq!(device.recover(&vault), "conflict");
        assert_eq!(device.recover(&vault), "conflict");
        assert_eq!(content(&vault, &note_id), FIRST);
        assert_eq!(
            vault.v2_open_conflict_draft(&note_id, 1).unwrap().content,
            device.content
        );
        assert!(vault.v2_open_conflict_draft(&note_id, 2).is_err());
    }

    #[test]
    fn a_recovery_interrupted_at_any_step_applies_once() {
        for point in [
            FailurePoint::IntentCommitted,
            FailurePoint::SnapshotWritten,
            FailurePoint::CatalogTransitionCommitted,
            FailurePoint::VisibleFileReplaced,
            FailurePoint::CompletionCommitted,
            FailurePoint::ResponseReady,
        ] {
            let (config, vault) = reopenable_vault(&[]);
            let note_id = v2_create(&vault, "a.md", FIRST).note_id;
            let (backup, vault) = back_up(&config, vault);
            edit(&vault, &note_id, "One line.", "One lost edit.");
            let device = Device::holding(&vault, &note_id);
            let vault = restore(&config, vault, &backup);
            let before = vault.v2_open_note(&note_id).unwrap().meta.revision;
            failure_point::inject(point);
            let interrupted = vault.recover_note(&note_id, &device.live());
            assert!(!failure_point::is_armed(), "{point:?}");
            assert!(interrupted.is_err(), "{point:?}");
            drop(vault);
            let vault = reopen(&config);
            assert_eq!(
                device.recover(&vault),
                "recovered",
                "{point:?}"
            );
            let after = vault.v2_open_note(&note_id).unwrap();
            assert_eq!(
                (after.content, after.meta.revision),
                (device.content, before + 1),
                "{point:?}"
            );
        }
    }

    #[test]
    fn only_recent_epochs_are_kept() {
        let (config, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let first = vault.epoch().to_string();
        let mut vault = vault;
        for _ in 0..10 {
            vault.lock_catalog().request_new_epoch().unwrap();
            drop(vault);
            vault = reopen(&config);
        }
        let previous = vault.epoch().to_string();
        vault.lock_catalog().request_new_epoch().unwrap();
        drop(vault);
        let vault = reopen(&config);
        let catalog = vault.lock_catalog();
        assert_eq!(
            catalog.epoch_history(&first, &note_id).unwrap(),
            EpochHistory::Unknown
        );
        assert!(matches!(
            catalog.epoch_history(&previous, &note_id).unwrap(),
            EpochHistory::Known(Some(_))
        ));
    }

    #[test]
    fn a_copy_from_the_current_epoch_is_refused() {
        let (_, vault) = reopenable_vault(&[]);
        let note_id = v2_create(&vault, "a.md", FIRST).note_id;
        let device = Device::holding(&vault, &note_id);
        assert!(vault.recover_note(&note_id, &device.live()).is_err());
    }
}
