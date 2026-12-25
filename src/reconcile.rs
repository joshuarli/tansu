use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;

use crate::api_types::{ApiErrorKind, NoteEventKind, NoteEventSource, UnresolvedReason};
use crate::catalog::{Catalog, InsertNote, NoteRow, generate_note_id};
use crate::history;
use tansu_note_core::{FileHasher, NoteUnavailable, SourceDocument};
use tansu_search::MAX_INDEXED_NOTE_BYTES;
use crate::paths::{
    has_markdown_extension, normalize_note_path, open_visible_file, path_key, read_visible_bytes,
    read_whole_file, write_visible_note_bytes_atomic,
};

const HASH_CHUNK_BYTES: usize = 64 * 1024;
use crate::tags::parse_markdown;
use crate::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedEntry {
    pub path: String,
    pub error: String,
}

impl SkippedEntry {
    fn shields(&self, key: &str) -> bool {
        if self.path == "." {
            return true;
        }
        let skipped = path_key(&self.path);
        key == skipped || key.strip_prefix(&skipped).is_some_and(|rest| rest.starts_with('/'))
    }
}

#[derive(Debug, Default)]
pub struct ReconcileReport {
    pub skipped: Vec<SkippedEntry>,
}

/// Marks a vault root whose files `tansu vault restore-files` has not finished writing.
pub(crate) const RESTORE_MARKER: &str = ".tansu-restoring";

/// Refuses a vault root that has lost its files, which would otherwise read as every note deleted.
pub fn require_vault_files(root: &Path, catalog: &Catalog) -> Result<()> {
    require_vault_directory(root)?;
    if root.join(RESTORE_MARKER).exists() {
        return Err(Error::BadRequest(format!(
            "restoring the files of {} did not finish. Run `tansu vault restore-files` again",
            root.display()
        )));
    }
    let pending = catalog.pending_note_ids()?;
    let notes = catalog.live_rows()?.iter().filter(|row| !pending.contains(&row.meta.note_id)).count();
    if notes > 0 && !holds_markdown(root)? {
        return Err(Error::BadRequest(format!(
            "vault directory {} holds no Markdown files, but the vault has {notes} notes. \
             Mount or restore it, or run `tansu vault restore-files`",
            root.display()
        )));
    }
    Ok(())
}

pub fn require_vault_directory(root: &Path) -> Result<()> {
    if root.is_dir() {
        return Ok(());
    }
    Err(Error::BadRequest(format!(
        "vault directory {} is missing. Mount or restore it, or run `tansu vault restore-files`",
        root.display()
    )))
}

/// Counts an entry that cannot be read as Markdown, because it can be a note.
fn holds_markdown(dir: &Path) -> Result<bool> {
    for entry in fs::read_dir(dir)? {
        let Ok(entry) = entry else { return Ok(true) };
        let Ok(file_type) = entry.file_type() else { return Ok(true) };
        let found = if file_type.is_dir() {
            holds_markdown(&entry.path()).unwrap_or(true)
        } else {
            file_type.is_file() && entry.file_name().to_str().is_some_and(has_markdown_extension)
        };
        if found {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn reconcile_vault(
    root: &Path,
    state_root: &Path,
    catalog: &mut Catalog,
    excluded_folders: &[String],
) -> Result<ReconcileReport> {
    let (files, skipped) = walk_markdown(root, state_root, excluded_folders)?;
    let mut seen_keys: HashMap<String, Vec<FileRecord>> = HashMap::new();
    for file in files {
        seen_keys
            .entry(file.path_key.clone())
            .or_default()
            .push(file);
    }
    let live_paths = catalog
        .live_notes()?
        .into_iter()
        .map(|note| note.path)
        .collect::<HashSet<_>>();
    for records in seen_keys.values_mut() {
        records.sort_by(|left, right| left.path.cmp(&right.path));
        if records.len() > 1 {
            let live_path_index = primary_record_index(records, &live_paths);
            records.swap(0, live_path_index);
            for record in records.iter().skip(1) {
                insert_unresolved(root, state_root, catalog, record, UnresolvedReason::CaseFoldCollision)?;
            }
        }
    }

    let primary_files = seen_keys
        .into_values()
        .filter_map(|mut records| records.drain(..).next())
        .collect::<Vec<_>>();
    let rows = catalog.all_rows()?;
    let pending_note_ids = catalog.pending_note_ids()?;
    let mut consumed = HashSet::new();

    let live_rows = rows
        .iter()
        .filter(|row| row.state.is_live())
        .cloned()
        .collect::<Vec<_>>();
    let live_paths = live_rows
        .iter()
        .map(|row| path_key(&row.meta.path))
        .collect::<HashSet<_>>();
    let reconcile_rows = live_rows
        .iter()
        .filter(|row| !pending_note_ids.contains(&row.meta.note_id))
        .cloned()
        .collect::<Vec<_>>();
    for row in &live_rows {
        if pending_note_ids.contains(&row.meta.note_id) {
            consumed.insert(path_key(&row.meta.path));
        }
    }

    for row in &reconcile_rows {
        let key = path_key(&row.meta.path);
        let Some(file) = primary_files.iter().find(|file| file.path_key == key) else {
            continue;
        };
        consumed.insert(file.path_key.clone());
        let mut row = row.clone();
        if file.path != row.meta.path {
            row.meta = catalog.rename_note(
                &row.meta.note_id,
                &file.path,
                &file.path_key,
                NoteEventKind::ExternalRename,
                NoteEventSource::External,
            )?;
        }
        apply_visible_version(root, state_root, catalog, &row, file)?;
    }

    let unmatched_rows = reconcile_rows
        .iter()
        .filter(|row| {
            let key = path_key(&row.meta.path);
            !primary_files.iter().any(|file| file.path_key == key)
                && !skipped.iter().any(|entry| entry.shields(&key))
        })
        .cloned()
        .collect::<Vec<_>>();
    let unmatched_files = primary_files
        .iter()
        .filter(|file| !consumed.contains(&file.path_key) && file.unresolved.is_none())
        .collect::<Vec<_>>();
    let moved_pairs = unambiguous_move_pairs(&unmatched_rows, &unmatched_files);
    let moved_note_ids = moved_pairs
        .iter()
        .map(|(row_index, _)| unmatched_rows[*row_index].meta.note_id.clone())
        .collect::<HashSet<_>>();
    let moved_paths = moved_pairs
        .iter()
        .map(|(_, file_index)| unmatched_files[*file_index].path_key.clone())
        .collect::<HashSet<_>>();
    for (row_index, file_index) in moved_pairs {
        let row = &unmatched_rows[row_index];
        let file = unmatched_files[file_index];
        let file = file.resolved(root)?;
        let (_, disk_bytes) = file.loaded();
        if file.source_hash != unmatched_files[file_index].source_hash
            || file.disk_hash != unmatched_files[file_index].disk_hash
        {
            continue;
        }
        catalog.rename_note(
            &row.meta.note_id,
            &file.path,
            &file.path_key,
            NoteEventKind::Rename,
            NoteEventSource::User,
        )?;
        catalog.record_visible_hash(&row.meta.note_id, &file.disk_hash)?;
        history::write_snapshot_bytes(
            state_root,
            &row.meta.note_id,
            &file.source_hash,
            disk_bytes,
        )?;
        consumed.insert(file.path_key.clone());
    }

    for row in unmatched_rows {
        if moved_note_ids.contains(&row.meta.note_id) {
            continue;
        }
        match history::read_snapshot_bytes_for_reconciliation(
            state_root,
            &row.meta.note_id,
            &row.meta.content_hash,
        ) {
            Ok(_) => {
                catalog.tombstone_note(
                    &row.meta.note_id,
                    NoteEventKind::ExternalDelete,
                    NoteEventSource::External,
                )?;
            }
            Err(history::SnapshotReadError::Missing(_)) => {
                catalog.mark_unresolved(&row.meta.note_id, UnresolvedReason::MissingSnapshot)?;
            }
            Err(history::SnapshotReadError::Corrupt(_)) => {
                catalog.mark_unresolved(&row.meta.note_id, UnresolvedReason::CorruptSnapshot)?;
            }
            Err(history::SnapshotReadError::Other(error)) => return Err(error),
        }
    }

    for file in primary_files {
        if consumed.contains(&file.path_key) || moved_paths.contains(&file.path_key) {
            continue;
        }
        if let Some(reason) = file.unresolved.clone() {
            insert_unresolved(root, state_root, catalog, &file, reason)?;
            continue;
        }
        if catalog.note_by_path_key(&file.path_key)?.is_some() || live_paths.contains(&file.path_key) {
            continue;
        }
        let file = file.resolved(root)?;
        if let Some(reason) = file.unresolved.clone() {
            insert_unresolved(root, state_root, catalog, &file, reason)?;
            continue;
        }
        insert_live_discovered_file(state_root, catalog, &file)?;
    }
    Ok(ReconcileReport { skipped })
}

pub fn reconcile_note_before_write(
    root: &Path,
    state_root: &Path,
    catalog: &mut Catalog,
    note_id: &str,
) -> Result<bool> {
    let row = catalog
        .note_row_by_id(note_id)?
        .ok_or_else(|| Error::NotFound(note_id.to_string()))?;
    row.state.require_live().map_err(|unavailable| match unavailable {
        NoteUnavailable::NotFound => Error::NotFound(note_id.to_string()),
        NoteUnavailable::Unresolved(reason) => Error::api(ApiErrorKind::UnresolvedNote {
            note_id: note_id.to_string(),
            reason,
        }),
    })?;
    let bytes = match read_visible_bytes(root, &row.meta.path) {
        Ok(bytes) => bytes,
        Err(Error::Io(error)) if error.kind() == ErrorKind::NotFound => {
            catalog.tombstone_note(
                note_id,
                NoteEventKind::ExternalDelete,
                NoteEventSource::External,
            )?;
            return Err(Error::NotFound(note_id.to_string()));
        }
        Err(error) => return Err(error),
    };
    let document = match SourceDocument::from_disk(&bytes) {
        Ok(document) => document,
        Err(_) => {
            catalog.mark_unresolved(note_id, UnresolvedReason::InvalidUtf8)?;
            return Err(Error::api(ApiErrorKind::UnresolvedNote {
                note_id: note_id.to_string(),
                reason: UnresolvedReason::InvalidUtf8,
            }));
        }
    };
    let source_hash = tansu_note_core::source_hash(&document.source);
    let disk_hash = tansu_note_core::disk_hash(&bytes);
    if row.meta.content_hash == source_hash {
        if row.visible_hash != disk_hash {
            history::write_snapshot_bytes(state_root, note_id, &source_hash, &bytes)?;
            catalog.record_visible_hash(note_id, &disk_hash)?;
            return Ok(true);
        }
        return Ok(false);
    }
    if row.visible_hash == disk_hash {
        catalog.mark_unresolved(note_id, UnresolvedReason::FileCatalogMismatch)?;
        return Err(Error::api(ApiErrorKind::UnresolvedNote {
            note_id: note_id.to_string(),
            reason: UnresolvedReason::FileCatalogMismatch,
        }));
    }
    history::write_snapshot_bytes(state_root, note_id, &source_hash, &bytes)?;
    let parsed = parse_markdown(&row.meta.path, &document.source);
    catalog.update_note_content(
        note_id,
        &parsed.title,
        &parsed.tags,
        &source_hash,
        &disk_hash,
        NoteEventKind::ExternalEdit,
        NoteEventSource::External,
    )?;
    Ok(true)
}

#[derive(Debug, Clone)]
struct FileRecord {
    path: String,
    path_key: String,
    source_hash: String,
    disk_hash: String,
    content: FileContent,
    unresolved: Option<UnresolvedReason>,
}

#[derive(Debug, Clone)]
enum FileContent {
    Loaded { source: String, disk_bytes: Vec<u8> },
    Deferred,
}

impl FileRecord {
    fn resolved(&self, root: &Path) -> Result<Cow<'_, FileRecord>> {
        match &self.content {
            FileContent::Loaded { .. } => Ok(Cow::Borrowed(self)),
            FileContent::Deferred => {
                let disk_bytes = read_visible_bytes(root, &self.path)?;
                Ok(Cow::Owned(record_from_bytes(
                    self.path.clone(),
                    self.path_key.clone(),
                    disk_bytes,
                )))
            }
        }
    }

    fn loaded(&self) -> (&str, &[u8]) {
        match &self.content {
            FileContent::Loaded { source, disk_bytes } => (source, disk_bytes),
            FileContent::Deferred => unreachable!("deferred content is resolved before use"),
        }
    }
}

fn record_from_bytes(rel: String, key: String, disk_bytes: Vec<u8>) -> FileRecord {
    let disk_hash = tansu_note_core::disk_hash(&disk_bytes);
    match SourceDocument::from_disk(&disk_bytes) {
        Ok(document) => FileRecord {
            path: rel,
            path_key: key,
            source_hash: tansu_note_core::source_hash(&document.source),
            disk_hash,
            content: FileContent::Loaded { source: document.source, disk_bytes },
            unresolved: None,
        },
        Err(_) => {
            let invalid_utf8_key = path_key(&rel);
            FileRecord {
                source_hash: format!("invalid-utf8:{invalid_utf8_key}"),
                path_key: invalid_utf8_key,
                path: rel,
                disk_hash,
                content: FileContent::Loaded { source: String::new(), disk_bytes },
                unresolved: Some(UnresolvedReason::InvalidUtf8),
            }
        }
    }
}

fn read_record(root: &Path, rel: String, path: &Path) -> Result<FileRecord> {
    let mut file = open_visible_file(root, &rel)?;
    let len = file.metadata()?.len();
    let key = path_key(&entry_path_to_string(path, root)?);
    let invalid_utf8_key = path_key(&rel);
    if len > MAX_INDEXED_NOTE_BYTES as u64 {
        let mut hasher = FileHasher::new();
        let mut chunk = vec![0; HASH_CHUNK_BYTES];
        loop {
            match file.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => hasher.update(&chunk[..read]),
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) => return Err(error.into()),
            }
        }
        let digest = hasher.finish();
        return Ok(match digest.source_hash {
            Some(source_hash) => FileRecord {
                path: rel,
                path_key: key,
                source_hash,
                disk_hash: digest.disk_hash,
                content: FileContent::Deferred,
                unresolved: None,
            },
            None => FileRecord {
                source_hash: format!("invalid-utf8:{invalid_utf8_key}"),
                path_key: invalid_utf8_key,
                path: rel,
                disk_hash: digest.disk_hash,
                content: FileContent::Deferred,
                unresolved: Some(UnresolvedReason::InvalidUtf8),
            },
        });
    }
    let disk_bytes = read_whole_file(file)?;
    Ok(record_from_bytes(rel, key, disk_bytes))
}

#[derive(Default)]
struct Walk {
    files: Vec<FileRecord>,
    skipped: Vec<SkippedEntry>,
}

impl Walk {
    fn skip(&mut self, root: &Path, path: &Path, error: impl std::fmt::Display) {
        let relative = match path.strip_prefix(root) {
            Ok(relative) if relative.as_os_str().is_empty() => ".".to_string(),
            Ok(relative) => relative.to_string_lossy().replace('\\', "/"),
            Err(_) => path.to_string_lossy().into_owned(),
        };
        self.skipped.push(SkippedEntry { path: relative, error: error.to_string() });
    }
}

fn walk_markdown(
    root: &Path,
    state_root: &Path,
    excluded_folders: &[String],
) -> Result<(Vec<FileRecord>, Vec<SkippedEntry>)> {
    let mut walk = Walk::default();
    walk_dir(root, state_root, root, excluded_folders, &mut walk)?;
    Ok((walk.files, walk.skipped))
}

fn walk_dir(
    root: &Path,
    state_root: &Path,
    dir: &Path,
    excluded_folders: &[String],
    walk: &mut Walk,
) -> Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if dir != root => {
            walk.skip(root, dir, error);
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                walk.skip(root, dir, error);
                break;
            }
        };
        let path = entry.path();
        if path.starts_with(state_root) {
            continue;
        }
        let file_name = match entry.file_name().to_str() {
            Some(file_name) => file_name.to_string(),
            None => continue,
        };
        if excluded_folders.iter().any(|folder| folder == &file_name) {
            continue;
        }
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) => {
                walk.skip(root, &path, error);
                continue;
            }
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            walk_dir(root, state_root, &path, excluded_folders, walk)?;
            continue;
        }
        if !file_type.is_file() || !has_markdown_extension(&file_name) {
            continue;
        }
        let rel = path
            .strip_prefix(root)
            .map_err(|_| Error::Internal("walked path outside vault".to_string()))?
            .to_str()
            .ok_or_else(|| Error::BadRequest("Markdown path is not valid UTF-8".to_string()))?
            .replace('\\', "/");
        let rel = match normalize_note_path(&rel) {
            Ok(rel) => rel,
            Err(_) => continue,
        };
        match read_record(root, rel, &path) {
            Ok(record) => walk.files.push(record),
            Err(error) => walk.skip(root, &path, error),
        }
    }
    Ok(())
}

fn entry_path_to_string(path: &Path, root: &Path) -> Result<String> {
    path.strip_prefix(root)
        .map_err(|_| Error::Internal("walked path outside vault".to_string()))?
        .to_str()
        .map(|value| value.replace('\\', "/"))
        .ok_or_else(|| Error::BadRequest("Markdown path is not valid UTF-8".to_string()))
}

fn unambiguous_move_pairs(rows: &[NoteRow], files: &[&FileRecord]) -> Vec<(usize, usize)> {
    let mut rows_by_hash = HashMap::<&str, Vec<usize>>::new();
    for (index, row) in rows.iter().enumerate() {
        rows_by_hash
            .entry(row.meta.content_hash.as_str())
            .or_default()
            .push(index);
    }
    let mut files_by_hash = HashMap::<&str, Vec<usize>>::new();
    for (index, file) in files.iter().enumerate() {
        files_by_hash
            .entry(file.source_hash.as_str())
            .or_default()
            .push(index);
    }
    let mut pairs = Vec::new();
    let mut claimed_files = HashSet::new();
    for (hash, row_indices) in rows_by_hash {
        if row_indices.len() != 1 {
            continue;
        }
        let Some(file_indices) = files_by_hash.get(hash) else {
            continue;
        };
        let unique_files = file_indices
            .iter()
            .copied()
            .filter(|index| !claimed_files.contains(index))
            .collect::<HashSet<_>>();
        if unique_files.len() == 1 {
            let file_index = *unique_files.iter().next().expect("one move candidate");
            if claimed_files.insert(file_index) {
                pairs.push((row_indices[0], file_index));
            }
        }
    }
    pairs
}

fn insert_unresolved(
    root: &Path,
    state_root: &Path,
    catalog: &mut Catalog,
    record: &FileRecord,
    reason: UnresolvedReason,
) -> Result<()> {
    if catalog.live_path_exists(&record.path)?
        || catalog.unresolved_path_exists(&record.path, reason.clone())?
    {
        return Ok(());
    }
    let (record, reread) = match (&record.content, &reason) {
        (FileContent::Deferred, UnresolvedReason::InvalidUtf8) => match record.resolved(root) {
            Ok(fresh) => (fresh, true),
            Err(Error::Io(error)) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        },
        _ => (Cow::Borrowed(record), false),
    };
    let effective = match reason {
        UnresolvedReason::InvalidUtf8 if reread => record.unresolved.clone(),
        _ => Some(reason),
    };
    let Some(effective) = effective else {
        insert_live_discovered_file(state_root, catalog, &record)?;
        return Ok(());
    };
    let content = match effective {
        UnresolvedReason::InvalidUtf8 => None,
        _ => Some(record.loaded()),
    };
    let parsed = parse_markdown(&record.path, content.map_or("", |(source, _)| source));
    let note_id = catalog.insert_note(InsertNote {
        path: &record.path,
        path_key: &record.path_key,
        title: &parsed.title,
        tags: &parsed.tags,
        content_hash: &record.source_hash,
        visible_hash: &record.disk_hash,
        kind: NoteEventKind::Baseline,
        source: NoteEventSource::External,
        unresolved: Some(effective),
        ingested_from: None,
    })?;
    if let Some((source, disk_bytes)) = content.filter(|(source, _)| !source.is_empty()) {
        history::write_snapshot_bytes(
            state_root,
            &note_id,
            &tansu_note_core::source_hash(source),
            disk_bytes,
        )?;
    }
    Ok(())
}

fn insert_live_discovered_file(
    state_root: &Path,
    catalog: &mut Catalog,
    file: &FileRecord,
) -> Result<()> {
    let (source, disk_bytes) = file.loaded();
    let parsed = parse_markdown(&file.path, source);
    if let Some(stale) =
        catalog.unresolved_note_by_path_key(&file.path_key, UnresolvedReason::InvalidUtf8)?
    {
        history::write_snapshot_bytes(
            state_root,
            &stale.note_id,
            &file.source_hash,
            disk_bytes,
        )?;
        catalog.update_note_content(
            &stale.note_id,
            &parsed.title,
            &parsed.tags,
            &file.source_hash,
            &file.disk_hash,
            NoteEventKind::ExternalEdit,
            NoteEventSource::External,
        )?;
        return Ok(());
    }
    let note_id = generate_note_id();
    history::write_snapshot_bytes(state_root, &note_id, &file.source_hash, disk_bytes)?;
    catalog.insert_note_with_id(
        &note_id,
        InsertNote {
            path: &file.path,
            path_key: &file.path_key,
            title: &parsed.title,
            tags: &parsed.tags,
            content_hash: &file.source_hash,
            visible_hash: &file.disk_hash,
            kind: NoteEventKind::Baseline,
            source: NoteEventSource::External,
            unresolved: None,
            ingested_from: None,
        },
    )?;
    Ok(())
}

fn primary_record_index(records: &[FileRecord], live_paths: &HashSet<String>) -> usize {
    records
        .iter()
        .position(|record| live_paths.contains(&record.path))
        .unwrap_or(0)
}

fn apply_visible_version(
    root: &Path,
    state_root: &Path,
    catalog: &mut Catalog,
    row: &NoteRow,
    file: &FileRecord,
) -> Result<()> {
    if let Some(reason) = file.unresolved.clone() {
        catalog.mark_unresolved(&row.meta.note_id, reason)?;
        return Ok(());
    }
    if row.visible_hash != file.disk_hash && matches!(file.content, FileContent::Deferred) {
        let fresh = file.resolved(root)?;
        return apply_visible_version(root, state_root, catalog, row, &fresh);
    }
    if row.meta.content_hash == file.source_hash {
        if matches!(file.content, FileContent::Deferred) {
            match history::snapshot_exists(
                state_root,
                &row.meta.note_id,
                &row.meta.content_hash,
            ) {
                Ok(true) => {}
                Ok(false) => {
                    catalog.mark_unresolved(
                        &row.meta.note_id,
                        UnresolvedReason::MissingSnapshot,
                    )?;
                    return Ok(());
                }
                Err(error) => {
                    if mark_snapshot_unresolved(catalog, &row.meta.note_id, &error)? {
                        return Ok(());
                    }
                    return Err(error.into_error());
                }
            }
        } else if let Err(error) = history::read_snapshot_bytes_for_reconciliation(
            state_root,
            &row.meta.note_id,
            &row.meta.content_hash,
        ) {
            if mark_snapshot_unresolved(catalog, &row.meta.note_id, &error)? {
                return Ok(());
            }
            return Err(error.into_error());
        }
        if row.visible_hash != file.disk_hash {
            history::write_snapshot_bytes(
                state_root,
                &row.meta.note_id,
                &file.source_hash,
                file.loaded().1,
            )?;
            catalog.record_visible_hash(&row.meta.note_id, &file.disk_hash)?;
        }
        return Ok(());
    }
    if row.visible_hash == file.disk_hash {
        let bytes = match history::read_snapshot_bytes_for_reconciliation(
            state_root,
            &row.meta.note_id,
            &row.meta.content_hash,
        ) {
            Ok(bytes) => bytes,
            Err(error) if mark_snapshot_unresolved(catalog, &row.meta.note_id, &error)? => {
                return Ok(());
            }
            Err(error) => return Err(error.into_error()),
        };
        write_visible_note_bytes_atomic(root, &row.meta.path, &bytes)?;
        catalog.record_visible_hash(&row.meta.note_id, &tansu_note_core::disk_hash(&bytes))?;
        return Ok(());
    }
    let (source, disk_bytes) = file.loaded();
    let parsed = parse_markdown(&file.path, source);
    history::write_snapshot_bytes(
        state_root,
        &row.meta.note_id,
        &file.source_hash,
        disk_bytes,
    )?;
    catalog.update_note_content(
        &row.meta.note_id,
        &parsed.title,
        &parsed.tags,
        &file.source_hash,
        &file.disk_hash,
        NoteEventKind::ExternalEdit,
        NoteEventSource::External,
    )?;
    Ok(())
}

fn mark_snapshot_unresolved(
    catalog: &mut Catalog,
    note_id: &str,
    error: &history::SnapshotReadError,
) -> Result<bool> {
    let reason = match error {
        history::SnapshotReadError::Missing(_) => UnresolvedReason::MissingSnapshot,
        history::SnapshotReadError::Corrupt(_) => UnresolvedReason::CorruptSnapshot,
        history::SnapshotReadError::Other(_) => return Ok(false),
    };
    catalog.mark_unresolved(note_id, reason)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use crate::api_types::{NoteEventKind, NoteEventSource};
    use tansu_note_core::NoteState;

    use super::*;

    #[test]
    fn interrupted_baseline_import_recovers_snapshot_on_retry() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = b"# Imported\n\ncontent\n";
        fs::write(dir.path().join("Imported.md"), bytes).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();

        crate::failure_point::inject(
            crate::failure_point::FailurePoint::SnapshotWritePermissionDenied,
        );
        assert!(reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).is_err());

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        let note = catalog.live_notes().unwrap().remove(0);
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &note.note_id, &note.content_hash).unwrap(),
            bytes
        );
    }

    #[test]
    fn case_fold_collision_preserves_exact_live_path_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let original_bytes = b"# Original\n\ncanonical\n";
        fs::write(dir.path().join("a.md"), original_bytes).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let original = catalog.live_notes().unwrap().remove(0);
        let collision_source = "# Collision\n\nother\n";
        let collision_bytes = collision_source.as_bytes();
        let collision = FileRecord {
            path: "A.md".to_string(),
            path_key: path_key("A.md"),
            source_hash: tansu_note_core::source_hash(collision_source),
            disk_hash: tansu_note_core::disk_hash(collision_bytes),
            content: FileContent::Loaded {
                source: collision_source.to_string(),
                disk_bytes: collision_bytes.to_vec(),
            },
            unresolved: Some(UnresolvedReason::CaseFoldCollision),
        };
        let canonical = walk_markdown(dir.path(), &state_root, &[]).unwrap().0.remove(0);
        let candidates = [collision.clone(), canonical];
        assert_eq!(
            primary_record_index(&candidates, &HashSet::from([original.path.clone()])),
            1
        );
        insert_unresolved(
            dir.path(),
            &state_root,
            &mut catalog,
            &collision,
            UnresolvedReason::CaseFoldCollision,
        )
        .unwrap();
        insert_unresolved(
            dir.path(),
            &state_root,
            &mut catalog,
            &collision,
            UnresolvedReason::CaseFoldCollision,
        )
        .unwrap();

        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].note_id, original.note_id);
        assert_eq!(live[0].path, "a.md");
        assert_eq!(live[0].content_hash, original.content_hash);
        assert_eq!(fs::read(dir.path().join("a.md")).unwrap(), original_bytes);
        let rows = catalog.all_rows().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|row| {
            row.meta.path == "A.md"
                && row.state == NoteState::Unresolved(UnresolvedReason::CaseFoldCollision)
        }));

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        assert_eq!(catalog.all_rows().unwrap().len(), 2);
    }

    #[test]
    fn missing_or_corrupt_current_snapshots_mark_notes_unresolved() {
        for (damage, remove_visible, expected_reason) in [
            ("missing", false, UnresolvedReason::MissingSnapshot),
            ("corrupt", false, UnresolvedReason::CorruptSnapshot),
            ("missing", true, UnresolvedReason::MissingSnapshot),
            ("corrupt", true, UnresolvedReason::CorruptSnapshot),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let visible = dir.path().join("A.md");
            let bytes = b"# A\ncurrent\n";
            fs::write(&visible, bytes).unwrap();
            let state_root = dir.path().join("state");
            let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
            reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
            let note = catalog.live_notes().unwrap().remove(0);
            let snapshot = state_root
                .join("history/snapshots")
                .join(&note.note_id)
                .join(format!("{}.lz4", note.content_hash.replace(':', "_")));
            match damage {
                "missing" => fs::remove_file(snapshot).unwrap(),
                "corrupt" => fs::write(snapshot, b"not a snapshot").unwrap(),
                _ => unreachable!(),
            }
            if remove_visible {
                fs::remove_file(&visible).unwrap();
            }

            reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

            let rows = catalog.all_rows().unwrap();
            assert_eq!(rows[0].state, NoteState::Unresolved(expected_reason));
            if !remove_visible {
                assert_eq!(fs::read(&visible).unwrap(), bytes);
            }
        }
    }

    #[test]
    fn accepted_markdown_extension_case_stays_live_across_reconciliation() {
        for file_name in ["Note.md", "Note.Md", "Note.MD"] {
            let dir = tempfile::tempdir().unwrap();
            let bytes = b"# Note\n\nbody\n";
            fs::write(dir.path().join(file_name), bytes).unwrap();
            let state_root = dir.path().join("state");
            let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();

            reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
            let first = catalog.live_notes().unwrap();
            assert_eq!(first.len(), 1, "{file_name}");
            assert_eq!(first[0].path, file_name);
            let note_id = first[0].note_id.clone();
            let content_hash = first[0].content_hash.clone();

            reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
            drop(catalog);
            let mut reopened = Catalog::open(&state_root.join("vault.db")).unwrap();
            reconcile_vault(dir.path(), &state_root, &mut reopened, &[]).unwrap();
            let live = reopened.live_notes().unwrap();
            assert_eq!(live.len(), 1, "{file_name}");
            assert_eq!(live[0].note_id, note_id);
            assert_eq!(live[0].path, file_name);
            assert_eq!(live[0].content_hash, content_hash);
            assert_eq!(fs::read(dir.path().join(file_name)).unwrap(), bytes);
        }
    }

    #[test]
    fn case_only_external_rename_keeps_the_note_id_and_observed_path() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = b"# Note\n\nsame\n";
        fs::write(dir.path().join("old.md"), bytes).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let before = catalog.live_notes().unwrap().remove(0);
        let revision_hashes = catalog
            .revisions(&before.note_id)
            .unwrap()
            .into_iter()
            .map(|revision| revision.content_hash)
            .collect::<Vec<_>>();

        fs::rename(dir.path().join("old.md"), dir.path().join("Old.md")).unwrap();
        let listed = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        assert!(
            listed.iter().any(|name| name == "Old.md"),
            "filesystem did not record the case-only rename: {listed:?}"
        );

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let after = catalog.live_notes().unwrap().remove(0);
        assert_eq!(after.note_id, before.note_id);
        assert_eq!(after.path, "Old.md");
        assert_eq!(after.content_hash, before.content_hash);
        assert_eq!(
            catalog.latest_event(&after.note_id).unwrap(),
            Some(("external_rename".to_string(), "external".to_string()))
        );
        assert_eq!(
            catalog
                .revisions(&after.note_id)
                .unwrap()
                .into_iter()
                .map(|revision| revision.content_hash)
                .collect::<Vec<_>>(),
            revision_hashes
        );
        assert!(!reconcile_note_before_write(dir.path(), &state_root, &mut catalog, &before.note_id).unwrap());

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        drop(catalog);
        let mut reopened = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut reopened, &[]).unwrap();
        let live = reopened.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].note_id, before.note_id);
        assert_eq!(live[0].path, "Old.md");
        assert_eq!(
            reopened
                .revisions(&before.note_id)
                .unwrap()
                .into_iter()
                .map(|revision| revision.content_hash)
                .collect::<Vec<_>>(),
            revision_hashes
        );
    }

    #[test]
    fn exact_hash_external_rename_preserves_note_id() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("A.md"), "# A\n\nsame\n").unwrap();
        let mut catalog = Catalog::open(&dir.path().join("state").join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let before = catalog.live_notes().unwrap().remove(0);

        fs::rename(dir.path().join("A.md"), dir.path().join("Renamed.md")).unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let after = catalog.live_notes().unwrap().remove(0);

        assert_eq!(after.note_id, before.note_id);
        assert_eq!(after.path, "Renamed.md");
    }

    #[test]
    fn moved_and_edited_file_becomes_delete_plus_new_note() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("A.md"), "# A\n\nsame\n").unwrap();
        let mut catalog = Catalog::open(&dir.path().join("state").join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let original = catalog.live_notes().unwrap().remove(0);

        fs::remove_file(dir.path().join("A.md")).unwrap();
        fs::write(dir.path().join("Moved.md"), "# A\n\nchanged\n").unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let live = catalog.live_notes().unwrap();
        let rows = catalog.all_rows().unwrap();

        assert_eq!(live.len(), 1);
        assert_ne!(live[0].note_id, original.note_id);
        assert!(rows.iter().any(|row| row.meta.note_id == original.note_id && row.state == NoteState::Tombstoned));
    }

    #[test]
    fn identical_content_never_pairs_external_moves_ambiguously() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("A.md"), "same\n").unwrap();
        fs::write(dir.path().join("B.md"), "same\n").unwrap();
        let mut catalog = Catalog::open(&dir.path().join("state").join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let original = catalog.live_notes().unwrap();

        fs::remove_file(dir.path().join("A.md")).unwrap();
        fs::remove_file(dir.path().join("B.md")).unwrap();
        fs::write(dir.path().join("C.md"), "same\n").unwrap();
        fs::write(dir.path().join("D.md"), "same\n").unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();

        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 2);
        assert!(live.iter().all(|note| !original.iter().any(|old| old.note_id == note.note_id)));
    }

    #[test]
    fn invalid_utf8_file_is_unresolved_and_excluded_from_live_notes() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Bad.md"), [0xff, 0xfe]).unwrap();
        let mut catalog = Catalog::open(&dir.path().join("state").join("vault.db")).unwrap();

        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();

        assert!(catalog.live_notes().unwrap().is_empty());
        let rows = catalog.all_rows().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, NoteState::Unresolved(UnresolvedReason::InvalidUtf8));
    }

    fn deny_access(path: &Path) -> bool {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = if path.is_dir() {
            fs::read_dir(path).is_err()
        } else {
            fs::File::open(path).is_err()
        };
        if !denied {
            restore_access(path);
        }
        denied
    }

    fn restore_access(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mode = if path.is_dir() { 0o755 } else { 0o644 };
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn unreadable_file_does_not_make_the_vault_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Good.md"), "# Good\n").unwrap();
        let locked = dir.path().join("Locked.md");
        fs::write(&locked, "# Locked\n").unwrap();
        if !deny_access(&locked) {
            return;
        }
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();

        let result = reconcile_vault(dir.path(), &state_root, &mut catalog, &[]);
        restore_access(&locked);

        let report = result.unwrap();
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0].path, "Locked.md");
        assert!(report.skipped[0].error.contains("Permission denied"), "{:?}", report.skipped[0]);
        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].path, "Good.md");
    }

    #[test]
    fn unreadable_folder_does_not_make_the_vault_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Good.md"), "# Good\n").unwrap();
        let folder = dir.path().join("Private");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("Inside.md"), "# Inside\n").unwrap();
        if !deny_access(&folder) {
            return;
        }
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();

        let result = reconcile_vault(dir.path(), &state_root, &mut catalog, &[]);
        restore_access(&folder);

        let report = result.unwrap();
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0].path, "Private");
        assert!(report.skipped[0].error.contains("Permission denied"), "{:?}", report.skipped[0]);
        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].path, "Good.md");
    }

    #[test]
    fn notes_that_become_unreadable_are_kept_not_tombstoned() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Kept.md");
        fs::write(&file, "# Kept\n").unwrap();
        let folder = dir.path().join("Folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("Nested.md"), "# Nested\n").unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let before = catalog.live_notes().unwrap();
        assert_eq!(before.len(), 2);
        if !deny_access(&file) {
            return;
        }
        assert!(deny_access(&folder));

        let result = reconcile_vault(dir.path(), &state_root, &mut catalog, &[]);
        restore_access(&file);
        restore_access(&folder);

        result.unwrap();
        assert_eq!(catalog.live_notes().unwrap(), before);
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        assert_eq!(catalog.live_notes().unwrap(), before);
    }

    fn oversized_note(tail: &str) -> String {
        format!("# Oversized\n\n{}\n{tail}", "x".repeat(tansu_search::MAX_INDEXED_NOTE_BYTES))
    }

    #[test]
    fn unchanged_oversized_note_is_not_read_whole_to_reconcile() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Big.md"), oversized_note("")).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let imported = catalog.live_notes().unwrap();
        assert_eq!(imported.len(), 1);
        crate::paths::whole_reads::take_largest();

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        assert_eq!(crate::paths::whole_reads::take_largest(), 0);
        assert_eq!(catalog.live_notes().unwrap(), imported);
    }

    #[test]
    fn externally_edited_oversized_note_is_recorded_with_a_recoverable_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("Big.md");
        fs::write(&big, oversized_note("")).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let original = catalog.live_notes().unwrap().remove(0);
        let edited = oversized_note("tail\r\nline\r\n");
        fs::write(&big, &edited).unwrap();

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].note_id, original.note_id);
        assert_ne!(live[0].content_hash, original.content_hash);
        assert_eq!(
            live[0].content_hash,
            tansu_note_core::source_hash(&edited.replace("\r\n", "\n"))
        );
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &live[0].note_id, &live[0].content_hash).unwrap(),
            edited.as_bytes()
        );
    }

    #[test]
    fn oversized_note_changing_before_its_snapshot_read_is_imported_as_read() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("Big.md");
        fs::write(&big, oversized_note("first\n")).unwrap();
        let replacement = oversized_note("second\r\n");
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        let racing = big.clone();
        let bytes = replacement.clone();
        crate::paths::whole_reads::set_before_read(move || fs::write(&racing, &bytes).unwrap());

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(
            live[0].content_hash,
            tansu_note_core::source_hash(&replacement.replace("\r\n", "\n"))
        );
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &live[0].note_id, &live[0].content_hash).unwrap(),
            replacement.as_bytes()
        );
    }

    #[test]
    fn oversized_note_changing_again_before_its_edit_read_is_recorded_as_read() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("Big.md");
        fs::write(&big, oversized_note("")).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let original = catalog.live_notes().unwrap().remove(0);
        fs::write(&big, oversized_note("second\n")).unwrap();
        let replacement = oversized_note("third\r\n");
        let racing = big.clone();
        let bytes = replacement.clone();
        crate::paths::whole_reads::set_before_read(move || fs::write(&racing, &bytes).unwrap());

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        let live = catalog.live_notes().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].note_id, original.note_id);
        assert_eq!(
            live[0].content_hash,
            tansu_note_core::source_hash(&replacement.replace("\r\n", "\n"))
        );
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &live[0].note_id, &live[0].content_hash).unwrap(),
            replacement.as_bytes()
        );
    }

    #[test]
    fn invalid_file_fixed_between_passes_revives_the_same_note() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("A.md");
        std::fs::write(&path, [0xff, 0xfe]).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let stale = catalog.all_rows().unwrap().remove(0);
        assert_eq!(stale.state, NoteState::Unresolved(UnresolvedReason::InvalidUtf8));

        std::fs::write(&path, b"# A\n\nfixed\n").unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        let rows = catalog.all_rows().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].meta.note_id, stale.meta.note_id);
        assert_eq!(rows[0].state, NoteState::Live);
        assert_eq!(
            rows[0].meta.content_hash,
            tansu_note_core::source_hash("# A\n\nfixed\n")
        );
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &rows[0].meta.note_id, &rows[0].meta.content_hash).unwrap(),
            b"# A\n\nfixed\n"
        );
    }

    #[test]
    fn oversized_invalid_file_fixed_during_a_pass_heals_in_the_same_pass() {
        let dir = tempfile::tempdir().unwrap();
        let bad = dir.path().join("Bad.md");
        let mut bytes = oversized_note("").into_bytes();
        bytes.push(0xff);
        std::fs::write(&bad, bytes).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();

        let fixed = oversized_note("healed\n");
        let racing = bad.clone();
        let replacement = fixed.clone();
        crate::paths::whole_reads::set_before_read(move || std::fs::write(&racing, &replacement).unwrap());
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        let rows = catalog.all_rows().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, NoteState::Live);
        assert_eq!(
            rows[0].meta.content_hash,
            tansu_note_core::source_hash(&fixed.replace("\r\n", "\n"))
        );
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &rows[0].meta.note_id, &rows[0].meta.content_hash).unwrap(),
            fixed.as_bytes()
        );
    }

    #[test]
    fn oversized_invalid_utf8_file_is_unresolved() {
        let dir = tempfile::tempdir().unwrap();
        let mut bytes = oversized_note("").into_bytes();
        bytes.push(0xff);
        fs::write(dir.path().join("Bad.md"), bytes).unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        assert!(catalog.live_notes().unwrap().is_empty());
        let rows = catalog.all_rows().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, NoteState::Unresolved(UnresolvedReason::InvalidUtf8));
    }

    #[test]
    fn interrupted_user_save_repairs_visible_file_from_latest_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("A.md"), "# A\n\nold\n").unwrap();
        let mut catalog = Catalog::open(&dir.path().join("state").join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let note = catalog.live_notes().unwrap().remove(0);
        let accepted = "# A\n\nnew\n";
        let accepted_source_hash = history::write_snapshot(&dir.path().join("state"), &note.note_id, accepted).unwrap();
        let base_disk_hash = tansu_note_core::disk_hash(b"# A\n\nold\n");
        let parsed = parse_markdown(&note.path, accepted);
        catalog
            .update_note_content(
                &note.note_id,
                &parsed.title,
                &parsed.tags,
                &accepted_source_hash,
                &base_disk_hash,
                NoteEventKind::Save,
                NoteEventSource::User,
            )
            .unwrap();

        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();

        let visible = fs::read_to_string(dir.path().join("A.md")).unwrap();
        assert_eq!(visible, accepted);
        let row = catalog.note_row_by_id(&note.note_id).unwrap().unwrap();
        assert_eq!(row.meta.content_hash, accepted_source_hash);
        assert_eq!(row.visible_hash, tansu_note_core::disk_hash(accepted.as_bytes()));
    }

    fn accept_visible_save(catalog: &mut Catalog, state_root: &Path, note_id: &str, path: &str, accepted: &str) -> String {
        let accepted_source_hash = history::write_snapshot(state_root, note_id, accepted).unwrap();
        let parsed = parse_markdown(path, accepted);
        catalog
            .update_note_content(
                note_id,
                &parsed.title,
                &parsed.tags,
                &accepted_source_hash,
                &tansu_note_core::disk_hash(accepted.as_bytes()),
                NoteEventKind::Save,
                NoteEventSource::User,
            )
            .unwrap();
        accepted_source_hash
    }

    #[test]
    fn accepted_save_deleted_externally_becomes_a_tombstone() {
        let dir = tempfile::tempdir().unwrap();
        let visible = dir.path().join("A.md");
        fs::write(&visible, "# A\n\nold\n").unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let note = catalog.live_notes().unwrap().remove(0);
        let accepted = "# A\n\nnew\n";
        fs::write(&visible, accepted).unwrap();
        let accepted_source_hash = accept_visible_save(&mut catalog, &state_root, &note.note_id, &note.path, accepted);
        fs::remove_file(&visible).unwrap();

        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();

        assert!(!visible.exists());
        let row = catalog.note_row_by_id(&note.note_id).unwrap().unwrap();
        assert_eq!(row.state, NoteState::Tombstoned);
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &note.note_id, &accepted_source_hash).unwrap(),
            accepted.as_bytes()
        );
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        assert!(!visible.exists());
        assert!(catalog.live_notes().unwrap().is_empty());
    }

    #[test]
    fn excluding_an_accepted_note_does_not_recreate_its_file() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("Archive")).unwrap();
        let visible = dir.path().join("Archive/A.md");
        fs::write(&visible, "# A\n\nold\n").unwrap();
        let state_root = dir.path().join("state");
        let mut catalog = Catalog::open(&state_root.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state_root, &mut catalog, &[]).unwrap();
        let note = catalog.live_notes().unwrap().remove(0);
        let accepted = "# A\n\nnew\n";
        fs::write(&visible, accepted).unwrap();
        let accepted_source_hash = accept_visible_save(&mut catalog, &state_root, &note.note_id, &note.path, accepted);

        reconcile_vault(dir.path(), &state_root, &mut catalog, &["Archive".to_string()]).unwrap();

        assert_eq!(fs::read(&visible).unwrap(), accepted.as_bytes());
        let row = catalog.note_row_by_id(&note.note_id).unwrap().unwrap();
        assert_eq!(row.state, NoteState::Tombstoned);
        assert_eq!(
            history::read_snapshot_bytes(&state_root, &note.note_id, &accepted_source_hash).unwrap(),
            accepted.as_bytes()
        );
        reconcile_vault(dir.path(), &state_root, &mut catalog, &["Archive".to_string()]).unwrap();
        assert_eq!(fs::read(&visible).unwrap(), accepted.as_bytes());
        assert!(catalog.live_notes().unwrap().is_empty());
    }

    #[test]
    fn external_edit_after_accepted_save_is_preserved_when_visible_hash_changed() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("A.md"), "# A\n\nold\n").unwrap();
        let mut catalog = Catalog::open(&dir.path().join("state").join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();
        let note = catalog.live_notes().unwrap().remove(0);
        let accepted = "# A\n\nnew\n";
        let accepted_source_hash = history::write_snapshot(&dir.path().join("state"), &note.note_id, accepted).unwrap();
        let base_disk_hash = tansu_note_core::disk_hash(b"# A\n\nold\n");
        let parsed = parse_markdown(&note.path, accepted);
        catalog
            .update_note_content(
                &note.note_id,
                &parsed.title,
                &parsed.tags,
                &accepted_source_hash,
                &base_disk_hash,
                NoteEventKind::Save,
                NoteEventSource::User,
            )
            .unwrap();
        fs::write(dir.path().join("A.md"), "# A\n\nexternal\n").unwrap();

        reconcile_vault(dir.path(), &dir.path().join("state"), &mut catalog, &[]).unwrap();

        let live = catalog.live_notes().unwrap().remove(0);
        assert_eq!(live.note_id, note.note_id);
        assert_eq!(live.content_hash, tansu_note_core::source_hash("# A\n\nexternal\n"));
        assert_eq!(fs::read_to_string(dir.path().join("A.md")).unwrap(), "# A\n\nexternal\n");
    }

    #[test]
    fn import_delay_preflight_adopts_external_content_before_save() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("A.md"), "base\r\n").unwrap();
        let state = dir.path().join("state");
        let mut catalog = Catalog::open(&state.join("vault.db")).unwrap();
        reconcile_vault(dir.path(), &state, &mut catalog, &[]).unwrap();
        let note = catalog.live_notes().unwrap().remove(0);
        fs::write(dir.path().join("A.md"), "external\r").unwrap();

        assert!(reconcile_note_before_write(dir.path(), &state, &mut catalog, &note.note_id).unwrap());
        let updated = catalog.note_by_id(&note.note_id).unwrap().unwrap();
        let row = catalog.note_row_by_id(&note.note_id).unwrap().unwrap();
        assert_ne!(updated.content_hash, note.content_hash);
        assert_eq!(row.visible_hash, tansu_note_core::disk_hash(b"external\r"));
        assert_eq!(history::read_snapshot_bytes(&state, &note.note_id, &updated.content_hash).unwrap(), b"external\r");
    }
}
