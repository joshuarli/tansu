use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

use deser::{Deserialize, Serialize};

use crate::api_types::{
    ConflictDraftMeta, NoteEventKind, NoteEventSource, Settings, ValidatedSettings,
};
use crate::catalog::{
    AssetRow, Catalog, ExportItemRow, InsertNote, NoteEventRow, ProvenanceRow,
};
use crate::config::{
    ResolvedVault, VaultConfig, ensure_tenant_layout, initialize_state_layout, valid_opaque_id,
};
use crate::history;
use crate::{Error, Result};

const CANONICAL_FORMAT: &str = "tansu-canonical-export";
const MARKDOWN_FORMAT: &str = "tansu-markdown-export";
const FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct Provenance {
    pub source: Option<String>,
    pub external_id: Option<String>,
    pub captured_at_ms: Option<i64>,
    pub original_url: Option<String>,
}

impl From<&ProvenanceRow> for Provenance {
    fn from(row: &ProvenanceRow) -> Self {
        Self {
            source: row.source.clone(),
            external_id: row.external_id.clone(),
            captured_at_ms: row.captured_at_ms,
            original_url: row.original_url.clone(),
        }
    }
}

impl Provenance {
    fn is_absent(&self) -> bool {
        self.source.is_none()
            && self.external_id.is_none()
            && self.captured_at_ms.is_none()
            && self.original_url.is_none()
    }

    fn to_row(&self) -> ProvenanceRow {
        ProvenanceRow {
            source: self.source.clone(),
            external_id: self.external_id.clone(),
            captured_at_ms: self.captured_at_ms,
            original_url: self.original_url.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct CanonicalRevision {
    pub event_id: i64,
    pub seq: i64,
    pub kind: String,
    pub source: String,
    pub path: String,
    pub content_hash: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct CanonicalDraft {
    pub draft_id: i64,
    pub base_seq: i64,
    pub base_hash: String,
    pub content_hash: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct CanonicalItem {
    pub note_id: String,
    pub kind: String,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub seq: i64,
    pub content_hash: String,
    pub visible_hash: String,
    pub updated_at_ms: i64,
    pub tombstoned: bool,
    pub unresolved_reason: Option<String>,
    pub provenance: Option<Provenance>,
    pub distilled_hash: Option<String>,
    pub distilled_media_type: Option<String>,
    pub visible_blob: Option<String>,
    pub revisions: Vec<CanonicalRevision>,
    pub conflict_drafts: Vec<CanonicalDraft>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct CanonicalAsset {
    pub name: String,
    pub blob_hash: String,
    pub media_type: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct CanonicalVault {
    pub vault_id: String,
    pub name: String,
    pub settings: Settings,
    pub items: Vec<CanonicalItem>,
    pub assets: Vec<CanonicalAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct CanonicalExport {
    pub format: String,
    pub version: u32,
    pub vaults: Vec<CanonicalVault>,
}

fn blob_root_of(vault: &ResolvedVault) -> PathBuf {
    if vault.blob_root.as_os_str().is_empty() {
        vault.state_path.join("blobs")
    } else {
        vault.blob_root.clone()
    }
}

fn source_hash_hex(content_hash: &str) -> Result<String> {
    content_hash
        .strip_prefix("blake3-v3:")
        .map(str::to_string)
        .ok_or_else(|| Error::BadRequest(format!("unsupported source hash {content_hash:?}")))
}

fn catalog_of(vault: &ResolvedVault) -> Result<Catalog> {
    Catalog::open(&vault.state_path.join("vault.db"))
}

fn write_manifest<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let mut bytes = crate::json_bytes(value)?;
    bytes.push(b'\n');
    history::write_bytes_atomic(path, &bytes)
}

fn read_export_blob(dir: &Path, hash: &str) -> Result<Vec<u8>> {
    let file = crate::paths::open_vault_file(&dir.join("blobs"), Path::new(hash))?;
    let bytes = crate::paths::read_whole_file(file)?;
    if crate::blobs::hash_of(&bytes) != hash {
        return Err(Error::Internal(format!("export blob {hash} failed integrity check")));
    }
    Ok(bytes)
}

struct ExportedBlobs {
    directory: PathBuf,
    written: HashSet<String>,
}

impl ExportedBlobs {
    fn create(out: &Path) -> Result<Self> {
        let directory = out.join("blobs");
        fs::create_dir_all(&directory)?;
        Ok(Self { directory, written: HashSet::new() })
    }

    fn add(&mut self, bytes: &[u8]) -> Result<String> {
        let hash = crate::blobs::hash_of(bytes);
        if !self.written.contains(&hash) {
            history::write_bytes_atomic(&self.directory.join(&hash), bytes)?;
            self.written.insert(hash.clone());
        }
        Ok(hash)
    }
}

const INVALID_UTF8_PREFIX: &str = "invalid-utf8:";

/// Returns `None` for content that an unresolved note has no usable snapshot of.
fn exported_content(vault: &ResolvedVault, item: &ExportItemRow, hash: &str) -> Result<Option<String>> {
    if hash.starts_with(INVALID_UTF8_PREFIX) {
        return Ok(None);
    }
    match history::read_snapshot_bytes_for_reconciliation(&vault.state_path, &item.note_id, hash) {
        Ok(bytes) => history::validate_and_canonicalize(&bytes).map(Some),
        Err(history::SnapshotReadError::Missing(_) | history::SnapshotReadError::Corrupt(_))
            if item.unresolved_reason.is_some() =>
        {
            Ok(None)
        }
        Err(error) => Err(error.into_error()),
    }
}

pub fn export_canonical(vaults: &[ResolvedVault], out: &Path) -> Result<()> {
    let mut blobs = ExportedBlobs::create(out)?;
    let mut exported_vaults = Vec::new();
    for vault in vaults {
        let catalog = catalog_of(vault)?;
        let blob_root = blob_root_of(vault);
        let mut items = Vec::new();
        for item in catalog.export_items()? {
            let mut revisions = Vec::new();
            for event in catalog.all_note_events(&item.note_id)? {
                if let Some(content_hash) = &event.content_hash
                    && let Some(content) = exported_content(vault, &item, content_hash)?
                {
                    blobs.add(content.as_bytes())?;
                }
                revisions.push(CanonicalRevision {
                    event_id: event.event_id,
                    seq: event.seq,
                    kind: event.kind,
                    source: event.source,
                    path: event.path,
                    content_hash: event.content_hash,
                    created_at_ms: event.created_at_ms,
                });
            }
            if let Some(content) = exported_content(vault, &item, &item.content_hash)? {
                blobs.add(content.as_bytes())?;
            }
            let mut drafts = Vec::new();
            for draft in catalog.conflict_drafts_for(&item.note_id)? {
                let content = history::read_conflict_draft(
                    &vault.state_path,
                    &item.note_id,
                    draft.draft_id,
                    &draft.content_hash,
                )?;
                blobs.add(content.as_bytes())?;
                drafts.push(CanonicalDraft {
                    draft_id: draft.draft_id,
                    base_seq: draft.base_seq,
                    base_hash: draft.base_hash,
                    content_hash: draft.content_hash,
                    created_at_ms: draft.created_at_ms,
                });
            }
            let visible_blob = match fs::read(crate::paths::visible_path(&vault.path, &item.path)) {
                Ok(bytes) if tansu_note_core::disk_hash(&bytes) == item.visible_hash => {
                    Some(blobs.add(&bytes)?)
                }
                _ => None,
            };
            let provenance = Provenance::from(&item.provenance);
            items.push(CanonicalItem {
                note_id: item.note_id,
                kind: item.item_kind,
                path: item.path,
                title: item.title,
                tags: item.tags,
                seq: item.seq,
                content_hash: item.content_hash,
                visible_hash: item.visible_hash,
                updated_at_ms: item.updated_at_ms,
                tombstoned: item.tombstoned,
                unresolved_reason: item.unresolved_reason,
                provenance: if provenance.is_absent() { None } else { Some(provenance) },
                distilled_hash: item.distilled_hash,
                distilled_media_type: item.distilled_media_type,
                visible_blob,
                revisions,
                conflict_drafts: drafts,
            });
        }
        let mut assets = Vec::new();
        for asset in catalog.all_assets()? {
            let bytes = crate::blobs::get(&blob_root, &asset.blob_hash)
                .or_else(|_| fs::read(crate::paths::visible_path(&vault.path, &asset.name)))?;
            blobs.add(&bytes)?;
            assets.push(CanonicalAsset {
                name: asset.name,
                blob_hash: asset.blob_hash,
                media_type: asset.media_type,
                created_at_ms: asset.created_at_ms,
            });
        }
        exported_vaults.push(CanonicalVault {
            vault_id: vault.vault_id.clone(),
            name: vault.name.clone(),
            settings: catalog.settings()?,
            items,
            assets,
        });
    }
    write_manifest(
        &out.join("manifest.json"),
        &CanonicalExport {
            format: CANONICAL_FORMAT.to_string(),
            version: FORMAT_VERSION,
            vaults: exported_vaults,
        },
    )
}

/// Refuses a vault that the import could not finish. Every name that becomes a file path must stay
/// inside its directory.
fn require_importable(vault: &CanonicalVault) -> Result<()> {
    if !valid_opaque_id(&vault.vault_id) {
        return Err(Error::BadRequest(format!("invalid vault ID in export: {:?}", vault.vault_id)));
    }
    ValidatedSettings::try_from(vault.settings.clone())
        .map_err(|error| Error::BadRequest(error.to_string()))?;
    let require_hash = |hash: &str| match crate::blobs::is_hash(hash) {
        true => Ok(()),
        false => Err(Error::BadRequest(format!("invalid content hash in export: {hash:?}"))),
    };
    for item in &vault.items {
        history::validate_note_id(&item.note_id)?;
        crate::paths::normalize_note_path(&item.path)
            .map_err(|_| Error::BadRequest(format!("invalid note path in export: {:?}", item.path)))?;
        let revisions = item.revisions.iter().filter_map(|revision| revision.content_hash.as_ref());
        for content_hash in revisions.chain([&item.content_hash]) {
            if !content_hash.starts_with(INVALID_UTF8_PREFIX) {
                require_hash(&source_hash_hex(content_hash)?)?;
            }
        }
        for draft in &item.conflict_drafts {
            require_hash(&source_hash_hex(&draft.content_hash)?)?;
        }
        item.visible_blob.as_deref().map_or(Ok(()), require_hash)?;
    }
    for asset in &vault.assets {
        require_hash(&asset.blob_hash)?;
        crate::paths::normalize_asset_path(&asset.name)
            .map_err(|_| Error::BadRequest(format!("invalid asset name in export: {:?}", asset.name)))?;
    }
    Ok(())
}

pub fn import_canonical(
    data_root: &Path,
    src: &Path,
    vaults_dir: &Path,
) -> Result<Vec<ResolvedVault>> {
    let manifest: CanonicalExport =
        deser_json::from_slice(&fs::read(src.join("manifest.json"))?)?;
    if manifest.format != CANONICAL_FORMAT || manifest.version != FORMAT_VERSION {
        return Err(Error::BadRequest("unsupported canonical export format".to_string()));
    }
    manifest.vaults.iter().try_for_each(require_importable)?;
    let tenant = ensure_tenant_layout(data_root)?;
    let mut mappings: HashMap<String, String> = HashMap::new();
    let mut configs = Vec::new();
    for vault in &manifest.vaults {
        let root = vaults_dir.join(&vault.vault_id);
        fs::create_dir_all(&root)?;
        let canonical_root = root.canonicalize()?;
        let key = canonical_root
            .to_str()
            .ok_or_else(|| Error::BadRequest("vault root path must be valid UTF-8".to_string()))?
            .to_string();
        mappings.insert(key, vault.vault_id.clone());
        configs.push(VaultConfig {
            name: vault.name.clone(),
            path: canonical_root,
        });
    }
    let mapping_path = tenant.tenant_root.join("vault-roots.json");
    let mut merged: HashMap<String, String> = match fs::read(&mapping_path) {
        Ok(bytes) => deser_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(error) => return Err(Error::Io(error)),
    };
    for (key, vault_id) in mappings {
        merged.insert(key, vault_id);
    }
    history::write_bytes_atomic(&mapping_path, &crate::json_bytes(&merged)?)?;
    let (_, resolved) = initialize_state_layout(data_root, &configs)?;
    for (vault_state, vault) in manifest.vaults.iter().zip(resolved.iter()) {
        import_canonical_vault(src, vault, vault_state)?;
    }
    Ok(resolved)
}

fn import_canonical_vault(src: &Path, vault: &ResolvedVault, state: &CanonicalVault) -> Result<()> {
    let blob_root = blob_root_of(vault);
    let mut catalog = catalog_of(vault)?;
    let validated = ValidatedSettings::try_from(state.settings.clone())
        .map_err(|error| Error::BadRequest(error.to_string()))?;
    catalog.save_settings(&validated)?;
    for asset in &state.assets {
        let bytes = read_export_blob(src, &asset.blob_hash)?;
        crate::blobs::put(&blob_root, &bytes)?;
        catalog.import_asset(&AssetRow {
            name: asset.name.clone(),
            blob_hash: asset.blob_hash.clone(),
            media_type: asset.media_type.clone(),
            created_at_ms: asset.created_at_ms,
        })?;
        let target = crate::paths::visible_path(&vault.path, &asset.name);
        history::write_bytes_atomic(&target, &bytes)?;
    }
    for item in &state.items {
        let mut written: HashSet<String> = HashSet::new();
        let mut hashes = vec![item.content_hash.clone()];
        for revision in &item.revisions {
            if let Some(content_hash) = &revision.content_hash {
                hashes.push(content_hash.clone());
            }
        }
        for content_hash in hashes {
            if !written.insert(content_hash.clone()) {
                continue;
            }
            if content_hash.starts_with(INVALID_UTF8_PREFIX) {
                continue;
            }
            let hex = source_hash_hex(&content_hash)?;
            let bytes = match read_export_blob(src, &hex) {
                Err(Error::Io(error))
                    if error.kind() == std::io::ErrorKind::NotFound && item.unresolved_reason.is_some() =>
                {
                    continue;
                }
                read => read?,
            };
            history::write_snapshot_bytes(&vault.state_path, &item.note_id, &content_hash, &bytes)?;
        }
        for draft in &item.conflict_drafts {
            let hex = source_hash_hex(&draft.content_hash)?;
            let bytes = read_export_blob(src, &hex)?;
            let content =
                String::from_utf8(bytes).map_err(|error| Error::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, error)))?;
            let written_hash = history::write_conflict_draft(
                &vault.state_path,
                &item.note_id,
                draft.draft_id,
                &content,
            )?;
            if written_hash != draft.content_hash {
                return Err(Error::Internal("conflict draft hash mismatch on import".to_string()));
            }
        }
        let provenance = item
            .provenance
            .as_ref()
            .map(Provenance::to_row)
            .unwrap_or(ProvenanceRow {
                source: None,
                external_id: None,
                captured_at_ms: None,
                original_url: None,
            });
        catalog.import_note(
            &ExportItemRow {
                note_id: item.note_id.clone(),
                path: item.path.clone(),
                title: item.title.clone(),
                tags: item.tags.clone(),
                seq: item.seq,
                content_hash: item.content_hash.clone(),
                visible_hash: item.visible_hash.clone(),
                updated_at_ms: item.updated_at_ms,
                tombstoned: item.tombstoned,
                unresolved_reason: item.unresolved_reason.clone(),
                item_kind: item.kind.clone(),
                provenance,
                distilled_hash: item.distilled_hash.clone(),
                distilled_media_type: item.distilled_media_type.clone(),
            },
            &item
                .revisions
                .iter()
                .map(|revision| NoteEventRow {
                    event_id: revision.event_id,
                    seq: revision.seq,
                    kind: revision.kind.clone(),
                    source: revision.source.clone(),
                    path: revision.path.clone(),
                    content_hash: revision.content_hash.clone(),
                    created_at_ms: revision.created_at_ms,
                })
                .collect::<Vec<_>>(),
            &item
                .conflict_drafts
                .iter()
                .map(|draft| ConflictDraftMeta {
                    draft_id: draft.draft_id,
                    note_id: item.note_id.clone(),
                    base_seq: draft.base_seq,
                    base_hash: draft.base_hash.clone(),
                    content_hash: draft.content_hash.clone(),
                    created_at_ms: draft.created_at_ms,
                })
                .collect::<Vec<_>>(),
        )?;
        if let Some(visible_blob) = &item.visible_blob {
            let bytes = read_export_blob(src, visible_blob)?;
            let target = crate::paths::checked_visible_path(&vault.path, &item.path)?;
            history::write_bytes_atomic(&target, &bytes)?;
        } else if !item.tombstoned && item.unresolved_reason.is_none() {
            let content = history::read_snapshot(
                &vault.state_path,
                &item.note_id,
                &item.content_hash,
            )?;
            let target = crate::paths::checked_visible_path(&vault.path, &item.path)?;
            history::write_bytes_atomic(&target, content.as_bytes())?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct MarkdownItem {
    pub note_id: String,
    pub kind: String,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub provenance: Option<Provenance>,
    pub source_hash: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct MarkdownAsset {
    pub name: String,
    pub blob_hash: String,
    pub media_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[deser(rename_all = "camelCase")]
pub struct MarkdownManifest {
    pub format: String,
    pub version: u32,
    pub vault_id: String,
    pub name: String,
    pub items: Vec<MarkdownItem>,
    pub assets: Vec<MarkdownAsset>,
}

fn is_live(item: &ExportItemRow) -> bool {
    !item.tombstoned && item.unresolved_reason.is_none()
}

fn walk_files(dir: &Path, skip_top_z_images: bool) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    walk_into(dir, dir, skip_top_z_images, &mut files)?;
    files.sort();
    Ok(files)
}

fn walk_into(base: &Path, dir: &Path, skip_top_z_images: bool, files: &mut Vec<PathBuf>) -> Result<()> {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)?.map(|entry| Ok(entry?.path())).collect::<Result<Vec<_>>>()?;
    entries.sort();
    for path in entries {
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
        if metadata.is_dir() {
            if name == ".tansu" {
                continue;
            }
            if skip_top_z_images && dir == base && name == "z-images" {
                continue;
            }
            walk_into(base, &path, skip_top_z_images, files)?;
        } else if metadata.is_file() {
            files.push(path);
        }
    }
    Ok(())
}

fn relative_posix(base: &Path, path: &Path) -> Result<String> {
    let relative = path.strip_prefix(base).map_err(|_| Error::Internal("walked path outside export root".to_string()))?;
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_string_lossy().to_string()),
            _ => return Err(Error::BadRequest("invalid relative path in transfer".to_string())),
        }
    }
    Ok(parts.join("/"))
}

pub fn export_markdown(vault: &ResolvedVault, out: &Path) -> Result<()> {
    let catalog = catalog_of(vault)?;
    let blob_root = blob_root_of(vault);
    fs::create_dir_all(out)?;
    let mut items = Vec::new();
    for item in catalog.export_items()? {
        if !is_live(&item) {
            continue;
        }
        let content = history::read_snapshot(&vault.state_path, &item.note_id, &item.content_hash)?;
        let target = crate::paths::visible_path(out, &item.path);
        history::write_bytes_atomic(&target, content.as_bytes())?;
        let provenance = Provenance::from(&item.provenance);
        items.push(MarkdownItem {
            note_id: item.note_id,
            kind: item.item_kind,
            path: item.path,
            title: item.title,
            tags: item.tags,
            provenance: if provenance.is_absent() { None } else { Some(provenance) },
            source_hash: item.content_hash,
        });
    }
    let mut assets: Vec<MarkdownAsset> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for asset in catalog.all_assets()? {
        let bytes = crate::blobs::get(&blob_root, &asset.blob_hash)
            .or_else(|_| fs::read(crate::paths::visible_path(&vault.path, &asset.name)))?;
        let target = crate::paths::visible_path(out, &asset.name);
        history::write_bytes_atomic(&target, &bytes)?;
        seen.insert(asset.name.clone());
        assets.push(MarkdownAsset {
            name: asset.name,
            blob_hash: asset.blob_hash,
            media_type: asset.media_type,
        });
    }
    let images_root = vault.path.join("z-images");
    if images_root.is_dir() {
        for file in walk_files(&images_root, false)? {
            let name = format!("z-images/{}", relative_posix(&images_root, &file)?);
            if seen.contains(&name) {
                continue;
            }
            let bytes = fs::read(&file)?;
            let target = crate::paths::visible_path(out, &name);
            history::write_bytes_atomic(&target, &bytes)?;
            seen.insert(name.clone());
            assets.push(MarkdownAsset {
                blob_hash: crate::blobs::hash_of(&bytes),
                media_type: crate::vault::asset_media_type(&name).to_string(),
                name,
            });
        }
    }
    assets.sort_by(|left, right| left.name.cmp(&right.name));
    write_manifest(
        &out.join("manifest.json"),
        &MarkdownManifest {
            format: MARKDOWN_FORMAT.to_string(),
            version: FORMAT_VERSION,
            vault_id: vault.vault_id.clone(),
            name: vault.name.clone(),
            items,
            assets,
        },
    )
}

pub fn import_markdown(vault: &ResolvedVault, src: &Path) -> Result<usize> {
    let blob_root = blob_root_of(vault);
    let mut catalog = catalog_of(vault)?;
    if !catalog.all_rows()?.is_empty() {
        return Err(Error::BadRequest(
            "markdown import requires an empty vault catalog".to_string(),
        ));
    }
    let manifest: Option<MarkdownManifest> = match fs::read(src.join("manifest.json")) {
        Ok(bytes) => {
            let parsed: MarkdownManifest = deser_json::from_slice(&bytes)?;
            if parsed.format != MARKDOWN_FORMAT || parsed.version != FORMAT_VERSION {
                return Err(Error::BadRequest("unsupported markdown export format".to_string()));
            }
            Some(parsed)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(Error::Io(error)),
    };
    let manifest_items: HashMap<String, MarkdownItem> = manifest
        .as_ref()
        .map(|manifest| {
            manifest
                .items
                .iter()
                .map(|item| (item.path.clone(), item.clone()))
                .collect()
        })
        .unwrap_or_default();
    let images_root = src.join("z-images");
    let mut imported_assets: HashSet<String> = HashSet::new();
    if images_root.is_dir() {
        for file in walk_files(&images_root, false)? {
            let name = format!("z-images/{}", relative_posix(&images_root, &file)?);
            let bytes = fs::read(&file)?;
            let blob_hash = crate::blobs::put(&blob_root, &bytes)?;
            catalog.put_asset(&name, &blob_hash, crate::vault::asset_media_type(&name))?;
            imported_assets.insert(name);
        }
    }
    if let Some(manifest) = &manifest {
        for asset in &manifest.assets {
            if !imported_assets.contains(&asset.name) {
                return Err(Error::BadRequest(format!(
                    "markdown export manifest lists missing asset {}",
                    asset.name
                )));
            }
        }
    }
    let mut imported = 0;
    for file in walk_files(src, true)? {
        let relative = relative_posix(src, &file)?;
        if relative == "manifest.json" || !crate::paths::has_markdown_extension(&relative) {
            continue;
        }
        let bytes = fs::read(&file)?;
        let document = tansu_note_core::SourceDocument::from_disk(&bytes)
            .map_err(|_| Error::BadRequest(format!("invalid UTF-8 markdown file {relative}")))?;
        let source = document.source.clone();
        let content_hash = tansu_note_core::source_hash(&source);
        let (note_id, title, tags, kind, provenance) =
            if let Some(entry) = manifest_items.get(&relative) {
                if entry.source_hash != content_hash {
                    return Err(Error::BadRequest(format!(
                        "markdown file {relative} does not match its manifest hash"
                    )));
                }
                (
                    entry.note_id.clone(),
                    entry.title.clone(),
                    entry.tags.clone(),
                    entry.kind.clone(),
                    entry.provenance.clone().map(|p| p.to_row()),
                )
            } else {
                let parsed = crate::tags::parse_markdown(&relative, &source);
                (
                    crate::catalog::generate_note_id(),
                    parsed.title,
                    parsed.tags,
                    "note".to_string(),
                    None,
                )
            };
        history::write_snapshot_bytes(&vault.state_path, &note_id, &content_hash, &bytes)?;
        catalog.insert_note_with_id(
            &note_id,
            InsertNote {
                path: &relative,
                path_key: &crate::paths::path_key(&relative),
                title: &title,
                tags: &tags,
                content_hash: &content_hash,
                visible_hash: &tansu_note_core::disk_hash(&bytes),
                kind: NoteEventKind::Import,
                source: NoteEventSource::Import,
                unresolved: None,
                ingested_from: None,
            },
        )?;
        catalog.set_item_provenance(
            &note_id,
            &kind,
            &provenance.unwrap_or(ProvenanceRow {
                source: None,
                external_id: None,
                captured_at_ms: None,
                original_url: None,
            }),
        )?;
        let target = crate::paths::visible_path(&vault.path, &relative);
        history::write_bytes_atomic(&target, &bytes)?;
        imported += 1;
    }
    Ok(imported)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_types::Settings;
    use std::collections::BTreeSet;

    fn resolved_vault(data: &Path, root: &Path, name: &str) -> ResolvedVault {
        fs::create_dir_all(root).unwrap();
        let (_, resolved) = initialize_state_layout(
            data,
            &[VaultConfig {
                name: name.to_string(),
                path: root.to_path_buf(),
            }],
        )
        .unwrap();
        resolved.into_iter().next().unwrap()
    }

    fn blob_names(dir: &Path) -> BTreeSet<String> {
        fs::read_dir(dir.join("blobs"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect()
    }

    #[test]
    fn canonical_export_import_export_is_byte_identical() {
        let dir1 = tempfile::tempdir().unwrap();
        let data1 = dir1.path().join("data");
        let root1 = dir1.path().join("vault");
        let vault1 = resolved_vault(&data1, &root1, "Main");

        let note_id = crate::catalog::generate_note_id();
        let first = "---\ntags: [a]\n---\n\n# First\n\nbody\n";
        let second = "# First\n\nbody\n\n![pic](z-images/pic.webp)\n";
        let draft = "# First\n\nconflicting draft\n";
        let first_hash = history::write_snapshot_bytes(
            &vault1.state_path,
            &note_id,
            &tansu_note_core::source_hash(first),
            first.as_bytes(),
        )
        .unwrap();
        let second_hash = history::write_snapshot_bytes(
            &vault1.state_path,
            &note_id,
            &tansu_note_core::source_hash(second),
            second.as_bytes(),
        )
        .unwrap();
        let draft_hash =
            history::write_conflict_draft(&vault1.state_path, &note_id, 7, draft).unwrap();
        fs::write(root1.join("A.md"), second).unwrap();

        let blob_root = blob_root_of(&vault1);
        let asset_hash = crate::blobs::put(&blob_root, b"webp-bytes").unwrap();
        let mut catalog = catalog_of(&vault1).unwrap();
        let settings = Settings {
            excluded_folders: vec!["Archive".to_string()],
            autosave_delay_ms: 5000,
            ..Default::default()
        };
        catalog
            .save_settings(&ValidatedSettings::try_from(settings).unwrap())
            .unwrap();
        catalog.put_asset("z-images/pic.webp", &asset_hash, "image/webp").unwrap();
        catalog
            .import_note(
                &ExportItemRow {
                    note_id: note_id.clone(),
                    path: "A.md".to_string(),
                    title: "First".to_string(),
                    tags: vec!["a".to_string()],
                    seq: 2,
                    content_hash: second_hash.clone(),
                    visible_hash: tansu_note_core::disk_hash(second.as_bytes()),
                    updated_at_ms: 2000,
                    tombstoned: false,
                    unresolved_reason: None,
                    item_kind: "clipped_article".to_string(),
                    provenance: ProvenanceRow {
                        source: Some("web".to_string()),
                        external_id: Some("ext-1".to_string()),
                        captured_at_ms: Some(123),
                        original_url: Some("https://example.com/a".to_string()),
                    },
                    distilled_hash: None,
                    distilled_media_type: None,
                },
                &[
                    NoteEventRow {
                        event_id: 11,
                        seq: 1,
                        kind: "create".to_string(),
                        source: "import".to_string(),
                        path: "A.md".to_string(),
                        content_hash: Some(first_hash),
                        created_at_ms: 1000,
                    },
                    NoteEventRow {
                        event_id: 12,
                        seq: 2,
                        kind: "save".to_string(),
                        source: "user".to_string(),
                        path: "A.md".to_string(),
                        content_hash: Some(second_hash.clone()),
                        created_at_ms: 2000,
                    },
                ],
                &[ConflictDraftMeta {
                    draft_id: 7,
                    note_id: note_id.clone(),
                    base_seq: 1,
                    base_hash: "blake3-v3:00".to_string(),
                    content_hash: draft_hash,
                    created_at_ms: 3000,
                }],
            )
            .unwrap();
        drop(catalog);

        let out1 = dir1.path().join("export1");
        export_canonical(std::slice::from_ref(&vault1), &out1).unwrap();

        let dir2 = tempfile::tempdir().unwrap();
        let data2 = dir2.path().join("data");
        let vaults2 = dir2.path().join("vaults");
        let restored = import_canonical(&data2, &out1, &vaults2).unwrap();
        assert_eq!(restored[0].vault_id, vault1.vault_id);
        assert_eq!(restored[0].name, "Main");

        let out2 = dir2.path().join("export2");
        export_canonical(&restored, &out2).unwrap();
        assert_eq!(
            fs::read(out1.join("manifest.json")).unwrap(),
            fs::read(out2.join("manifest.json")).unwrap()
        );
        assert_eq!(blob_names(&out1), blob_names(&out2));
        assert_eq!(
            fs::read(restored[0].path.join("A.md")).unwrap(),
            second.as_bytes()
        );
        assert_eq!(
            fs::read(restored[0].path.join("z-images/pic.webp")).unwrap(),
            b"webp-bytes"
        );
    }

    fn snapshot_file(vault: &ResolvedVault, note_id: &str) -> PathBuf {
        let mut files = fs::read_dir(vault.state_path.join("history/snapshots").join(note_id)).unwrap();
        let file = files.next().unwrap().unwrap().path();
        assert!(files.next().is_none());
        file
    }

    #[test]
    fn unresolved_notes_do_not_stop_a_canonical_export_and_survive_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("vault");
        let vault = resolved_vault(&dir.path().join("data"), &root, "Main");
        for name in ["good", "missing", "corrupt"] {
            fs::write(root.join(format!("{name}.md")), format!("# {name}\n")).unwrap();
        }
        fs::write(root.join("latin.md"), b"caf\xe9\n").unwrap();
        fs::write(root.join("removed.md"), b"caf\xe9 au lait\n").unwrap();
        let reconcile = |vault: &ResolvedVault| {
            let mut catalog = catalog_of(vault).unwrap();
            crate::reconcile::reconcile_vault(&vault.path, &vault.state_path, &mut catalog, &[]).unwrap();
            catalog.export_items().unwrap()
        };
        let items = reconcile(&vault);
        let id = |name: &str| items.iter().find(|item| item.path == name).unwrap().note_id.clone();
        fs::remove_file(snapshot_file(&vault, &id("missing.md"))).unwrap();
        fs::write(snapshot_file(&vault, &id("corrupt.md")), b"damaged").unwrap();
        fs::remove_file(root.join("removed.md")).unwrap();
        let unresolved = reconcile(&vault)
            .into_iter()
            .filter(|item| item.unresolved_reason.is_some())
            .map(|item| item.path)
            .collect::<BTreeSet<_>>();
        for name in ["corrupt.md", "latin.md", "missing.md"] {
            assert!(unresolved.contains(name), "{unresolved:?}");
        }

        let first = dir.path().join("first");
        export_canonical(std::slice::from_ref(&vault), &first).unwrap();
        let restored = import_canonical(&dir.path().join("data2"), &first, &dir.path().join("vaults2")).unwrap();
        let second = dir.path().join("second");
        export_canonical(&restored, &second).unwrap();
        assert_eq!(
            fs::read(first.join("manifest.json")).unwrap(),
            fs::read(second.join("manifest.json")).unwrap()
        );
        assert_eq!(blob_names(&first), blob_names(&second));
        assert_eq!(fs::read(restored[0].path.join("latin.md")).unwrap(), b"caf\xe9\n");
    }

    #[test]
    fn an_import_refuses_names_that_leave_the_vault_and_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("vault");
        let vault = resolved_vault(&dir.path().join("data"), &root, "Main");
        fs::create_dir_all(root.join("z-images")).unwrap();
        fs::write(root.join("note.md"), "# Note\n").unwrap();
        fs::write(root.join("z-images/pic.webp"), "image").unwrap();
        let mut catalog = catalog_of(&vault).unwrap();
        crate::reconcile::reconcile_vault(&root, &vault.state_path, &mut catalog, &[]).unwrap();
        let blob = crate::blobs::put(&blob_root_of(&vault), b"image").unwrap();
        catalog.put_asset("z-images/pic.webp", &blob, "image/webp").unwrap();
        drop(catalog);
        let export = dir.path().join("export");
        export_canonical(&[vault], &export).unwrap();
        let manifest: CanonicalExport =
            deser_json::from_slice(&fs::read(export.join("manifest.json")).unwrap()).unwrap();
        let edits: [fn(&mut CanonicalVault); 9] = [
            |vault| vault.vault_id = "../escaped".to_string(),
            |vault| vault.items[0].path = "../escaped.md".to_string(),
            |vault| vault.assets[0].name = "../escaped.webp".to_string(),
            |vault| vault.assets[0].name = "/escaped.webp".to_string(),
            |vault| vault.assets[0].blob_hash = "/dev/zero".to_string(),
            |vault| vault.items[0].note_id = "../escaped".to_string(),
            |vault| vault.items[0].visible_blob = Some("/dev/zero".to_string()),
            |vault| vault.items[0].content_hash = "blake3-v3:../../manifest.json".to_string(),
            |vault| vault.items[0].revisions[0].content_hash = Some("unknown".to_string()),
        ];
        for (index, change) in edits.into_iter().enumerate() {
            let mut edited = manifest.clone();
            change(&mut edited.vaults[0]);
            write_manifest(&export.join("manifest.json"), &edited).unwrap();
            let target = dir.path().join(format!("target-{index}"));
            let imported = import_canonical(&target.join("data"), &export, &target.join("vaults"));
            assert!(matches!(imported, Err(Error::BadRequest(_))), "{index}");
            assert!(!target.exists(), "{index}");
        }
        write_manifest(&export.join("manifest.json"), &manifest).unwrap();
        let blob = export.join("blobs").join(&manifest.vaults[0].assets[0].blob_hash);
        fs::rename(&blob, export.join("moved")).unwrap();
        std::os::unix::fs::symlink(export.join("moved"), &blob).unwrap();
        assert!(import_canonical(&dir.path().join("data3"), &export, &dir.path().join("vaults3")).is_err());
        fs::rename(export.join("moved"), &blob).unwrap();
        let restored = import_canonical(&dir.path().join("data2"), &export, &dir.path().join("vaults2")).unwrap();
        assert_eq!(fs::read(restored[0].path.join("z-images/pic.webp")).unwrap(), b"image");
    }

    #[test]
    fn a_resolved_note_without_its_snapshot_still_fails_the_export() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("vault");
        let vault = resolved_vault(&dir.path().join("data"), &root, "Main");
        fs::write(root.join("note.md"), "# Note\n").unwrap();
        let mut catalog = catalog_of(&vault).unwrap();
        crate::reconcile::reconcile_vault(&root, &vault.state_path, &mut catalog, &[]).unwrap();
        let note_id = catalog.live_notes().unwrap()[0].note_id.clone();
        fs::remove_file(snapshot_file(&vault, &note_id)).unwrap();
        assert!(export_canonical(&[vault], &dir.path().join("out")).is_err());
    }

    #[test]
    fn markdown_import_export_round_trip_preserves_identity_tags_links_and_images() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::create_dir_all(src.join("z-images")).unwrap();
        let a_content = "---\ntags: [x, y]\n---\n\n# Alpha\n\nSee [[B]] and ![pic](z-images/pic.webp).\n";
        fs::write(src.join("A.md"), a_content).unwrap();
        fs::write(src.join("sub/B.md"), "# Beta\n\nbody\n").unwrap();
        fs::write(src.join("z-images/pic.webp"), b"webp-bytes").unwrap();

        let data1 = dir.path().join("data1");
        let vault1 = resolved_vault(&data1, &dir.path().join("vault1"), "Main");
        assert_eq!(import_markdown(&vault1, &src).unwrap(), 2);
        let catalog1 = catalog_of(&vault1).unwrap();
        let items1 = catalog1.export_items().unwrap();
        assert_eq!(items1.len(), 2);
        let alpha = items1.iter().find(|item| item.path == "A.md").unwrap();
        assert_eq!(alpha.tags, vec!["x".to_string(), "y".to_string()]);
        assert_eq!(alpha.title, "Alpha");
        assert_eq!(alpha.item_kind, "note");
        assert!(catalog1.asset("z-images/pic.webp").unwrap().is_some());
        drop(catalog1);

        let out1 = dir.path().join("export1");
        export_markdown(&vault1, &out1).unwrap();
        assert_eq!(fs::read(out1.join("A.md")).unwrap(), a_content.as_bytes());
        assert_eq!(fs::read(out1.join("sub/B.md")).unwrap(), b"# Beta\n\nbody\n");
        assert_eq!(fs::read(out1.join("z-images/pic.webp")).unwrap(), b"webp-bytes");
        let manifest1: MarkdownManifest =
            deser_json::from_slice(&fs::read(out1.join("manifest.json")).unwrap()).unwrap();

        let data2 = dir.path().join("data2");
        let vault2 = resolved_vault(&data2, &dir.path().join("vault2"), "Main");
        assert_eq!(import_markdown(&vault2, &out1).unwrap(), 2);
        let catalog2 = catalog_of(&vault2).unwrap();
        let mut ids2: Vec<String> =
            catalog2.export_items().unwrap().into_iter().map(|item| item.note_id).collect();
        ids2.sort();
        let mut ids1: Vec<String> = items1.iter().map(|item| item.note_id.clone()).collect();
        ids1.sort();
        assert_eq!(ids1, ids2);
        drop(catalog2);

        let out2 = dir.path().join("export2");
        export_markdown(&vault2, &out2).unwrap();
        let manifest2: MarkdownManifest =
            deser_json::from_slice(&fs::read(out2.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest1.items, manifest2.items);
        assert_eq!(manifest1.assets, manifest2.assets);
    }
}
