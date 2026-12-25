use std::fs;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};

use crate::api_types::{AppSettings, PathValidationReason};
use crate::auth::AuthPolicy;
use crate::{Error, Result};

#[derive(Debug, Clone)]
pub struct Config {
    pub data_root: PathBuf,
    pub vaults: Vec<VaultConfig>,
    pub auth: Option<AuthConfig>,
}

#[derive(Debug, Clone)]
pub struct AuthConfig {
    policy: AuthPolicy,
    data_root: PathBuf,
}

impl AuthConfig {
    pub fn policy(&self) -> &AuthPolicy {
        &self.policy
    }

    pub fn state_directory(&self) -> Result<PathBuf> {
        Ok(resolve_tenant_layout(&self.data_root)?.tenant_root.join("auth"))
    }
}

#[derive(Debug, Clone)]
pub struct TenantLayout {
    pub tenant_id: String,
    pub tenant_root: PathBuf,
}

pub fn resolve_tenant_layout(data_root: &Path) -> Result<TenantLayout> {
    let tenants_root = data_root.join("tenants");
    let tenant_id = single_tenant_id(&tenants_root)?;
    match tenant_id {
        Some(tenant_id) => Ok(TenantLayout {
            tenant_root: tenants_root.join(&tenant_id),
            tenant_id,
        }),
        None => Err(Error::BadRequest(
            "tenant layout is not initialized".to_string(),
        )),
    }
}

pub fn ensure_tenant_layout(data_root: &Path) -> Result<TenantLayout> {
    fs::create_dir_all(data_root)?;
    let tenants_root = data_root.join("tenants");
    ensure_real_directory(&tenants_root)?;
    let tenant_id = match single_tenant_id(&tenants_root)? {
        Some(tenant_id) => tenant_id,
        None => {
            let tenant_id = generate_opaque_id();
            let tenant_root = tenants_root.join(&tenant_id);
            ensure_real_directory(&tenant_root)?;
            write_atomic(
                &tenant_root.join("tenant.json"),
                format!("{{\"format\":\"tansu-tenant\",\"tenantId\":\"{tenant_id}\",\"version\":1}}\n").as_bytes(),
            )?;
            tenant_id
        }
    };
    let layout = TenantLayout {
        tenant_root: tenants_root.join(&tenant_id),
        tenant_id,
    };
    ensure_real_directory(&layout.tenant_root.join("vaults"))?;
    ensure_real_directory(&layout.tenant_root.join("blobs"))?;
    ensure_real_directory(&layout.tenant_root.join("auth"))?;
    Ok(layout)
}

fn single_tenant_id(tenants_root: &Path) -> Result<Option<String>> {
    let mut found: Option<String> = None;
    let entries = match fs::read_dir(tenants_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(Error::Io(error)),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !valid_opaque_id(name) {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path())?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            continue;
        }
        if found.is_some() {
            return Err(Error::BadRequest(
                "multiple tenants exist; hosted multi-tenancy is not supported yet".to_string(),
            ));
        }
        found = Some(name.to_string());
    }
    Ok(found)
}

#[derive(Debug, Clone)]
pub struct VaultConfig {
    pub name: String,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Default)]
pub struct ResolvedVault {
    pub name: String,
    pub path: PathBuf,
    pub vault_id: String,
    pub tenant_id: String,
    pub tenant_root: PathBuf,
    pub blob_root: PathBuf,
    pub state_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct ConfigStore {
    path: PathBuf,
}

impl ConfigStore {
    pub fn open_default() -> Result<Self> {
        Self::open(&settings_database_path()?)
    }

    pub fn open(path: &Path) -> Result<Self> {
        let parent = path.parent().ok_or_else(|| Error::BadRequest("settings database needs a parent".to_string()))?;
        let file_name = path.file_name().ok_or_else(|| Error::BadRequest("settings database needs a file name".to_string()))?;
        fs::create_dir_all(parent)?;
        let metadata = fs::symlink_metadata(parent)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(Error::BadRequest("settings directory must be a real directory".to_string()));
        }
        let canonical_parent = parent.canonicalize()?;
        let path = canonical_parent.join(file_name);
        if let Ok(metadata) = fs::symlink_metadata(&path)
            && (metadata.file_type().is_symlink() || !metadata.is_file())
        {
            return Err(Error::BadRequest("settings database must be a regular file".to_string()));
        }
        let connection = open_settings_database(&path)?;
        let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version > 1 {
            return Err(Error::BadRequest(format!("settings database version {version} is newer than supported")));
        }
        connection.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )?;
        if version == 0 {
            connection.pragma_update(None, "user_version", 1)?;
        }
        Ok(Self { path })
    }

    pub fn settings(&self) -> Result<Option<AppSettings>> {
        let connection = open_settings_database(&self.path)?;
        let value = connection
            .query_row("SELECT value FROM settings WHERE key='app'", [], |row| row.get::<_, String>(0))
            .optional()?;
        value.map(|value| deser_json::from_str(&value).map_err(Into::into)).transpose()
    }

    pub fn config(&self) -> Result<Option<Config>> {
        self.settings()?.map(config_from_settings).transpose()
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        require_usable_vault_roots(&config_from_settings(settings.clone())?.vaults)?;
        let mut connection = open_settings_database(&self.path)?;
        let transaction = connection.transaction()?;
        transaction.execute(
            "INSERT INTO settings(key, value) VALUES('app', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![deser_json::to_string(settings)?],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn initialize_settings(&self, settings: &AppSettings) -> Result<()> {
        require_usable_vault_roots(&config_from_settings(settings.clone())?.vaults)?;
        let mut connection = open_settings_database(&self.path)?;
        let transaction = connection.transaction()?;
        let existing = transaction
            .query_row("SELECT 1 FROM settings WHERE key='app'", [], |_| Ok(()))
            .optional()?;
        if existing.is_some() {
            return Err(Error::BadRequest("application settings are already initialized".to_string()));
        }
        transaction.execute("INSERT INTO settings(key, value) VALUES('app', ?1)", params![deser_json::to_string(settings)?])?;
        transaction.commit()?;
        Ok(())
    }
}

fn open_settings_database(path: &Path) -> Result<Connection> {
    Ok(Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?)
}

/// A configured vault that this server does not serve, because its root cannot be used.
#[derive(Debug, Clone)]
pub struct RefusedVault {
    pub name: String,
    pub path: PathBuf,
    pub vault_id: String,
    pub message: String,
}

/// Resolves every vault, and fails when one of the roots cannot be used.
pub fn initialize_state_layout(data_root: &Path, vaults: &[VaultConfig]) -> Result<(String, Vec<ResolvedVault>)> {
    let (server_instance_id, vaults) = resolve_state_layout(data_root, vaults)?;
    let vaults = vaults
        .into_iter()
        .map(|vault| vault.map_err(|refused| Error::BadRequest(refused.message)))
        .collect::<Result<Vec<_>>>()?;
    Ok((server_instance_id, vaults))
}

pub fn resolve_state_layout(
    data_root: &Path,
    vaults: &[VaultConfig],
) -> Result<(String, Vec<std::result::Result<ResolvedVault, RefusedVault>>)> {
    if vaults.is_empty() {
        return Err(Error::BadRequest("config must contain at least one vault".to_string()));
    }
    fs::create_dir_all(data_root)?;
    let metadata = fs::symlink_metadata(data_root)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(Error::BadRequest("application data root must be a real directory".to_string()));
    }
    let data_root = data_root.canonicalize()?;
    let identity = data_root.join("identity");
    ensure_real_directory(&identity)?;
    let tenant = ensure_tenant_layout(&data_root)?;
    let server_instance_id = persistent_id(&identity.join("server-instance-id"))?;
    let mapping_path = tenant.tenant_root.join("vault-roots.json");
    let mut mappings = read_root_mappings(&mapping_path)?;
    let mut served_roots = Vec::with_capacity(vaults.len());
    let mut resolved = Vec::with_capacity(vaults.len());
    let mut ids = std::collections::HashSet::new();
    for vault in vaults {
        let root = open_vault_root(&vault.path, &mappings, &served_roots);
        let root_key = match &root {
            Ok(root) => root.clone(),
            Err(_) => path_of_refused_root(&vault.path),
        };
        let root_key = root_key
            .to_str()
            .ok_or_else(|| Error::BadRequest("vault root path must be valid UTF-8".to_string()))?
            .to_string();
        let vault_id = match mappings.get(&root_key) {
            Some(vault_id) if root.is_err() && ids.contains(vault_id) => generate_opaque_id(),
            Some(vault_id) => vault_id.clone(),
            None => {
                let vault_id = generate_opaque_id();
                mappings.insert(root_key, vault_id.clone());
                write_json_atomic(&mapping_path, &mappings)?;
                vault_id
            }
        };
        if !valid_opaque_id(&vault_id) || !ids.insert(vault_id.clone()) {
            return Err(Error::BadRequest("vault identity mapping is invalid or colliding".to_string()));
        }
        let root = match root {
            Ok(root) => root,
            Err(error) => {
                resolved.push(Err(RefusedVault {
                    name: vault.name.clone(),
                    path: vault.path.clone(),
                    vault_id,
                    message: error.to_string(),
                }));
                continue;
            }
        };
        served_roots.push(root.clone());
        let state_path = tenant.tenant_root.join("vaults").join(&vault_id);
        ensure_real_directory(&state_path)?;
        resolved.push(Ok(ResolvedVault {
            name: vault.name.clone(),
            path: root,
            vault_id,
            tenant_id: tenant.tenant_id.clone(),
            blob_root: tenant.tenant_root.join("blobs"),
            tenant_root: tenant.tenant_root.clone(),
            state_path,
        }));
    }
    Ok((server_instance_id, resolved))
}

/// Creates the root unless Tansu has served it before: an empty directory in place of a known one
/// would read as every note deleted.
fn open_vault_root(
    path: &Path,
    mappings: &rustc_hash::FxHashMap<String, String>,
    served: &[PathBuf],
) -> Result<PathBuf> {
    let VaultRoot { path: root, exists } = locate_vault_root(path)?;
    require_separate_root(&root, served)?;
    if exists || root.to_str().is_some_and(|root| mappings.contains_key(root)) {
        return Ok(root);
    }
    fs::create_dir_all(&root)
        .map_err(|error| Error::BadRequest(format!("vault root {}: {error}", root.display())))?;
    Ok(root)
}

struct VaultRoot {
    path: PathBuf,
    exists: bool,
}

/// Finds the canonical path of a vault root, which need not exist, without creating anything.
fn locate_vault_root(path: &Path) -> Result<VaultRoot> {
    let refuse = |error: std::io::Error| Error::BadRequest(format!("vault root {}: {error}", path.display()));
    let mut missing = Vec::new();
    for ancestor in path.ancestors() {
        let metadata = match fs::symlink_metadata(ancestor) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                missing.extend(ancestor.file_name());
                continue;
            }
            Err(error) => return Err(refuse(error)),
        };
        if missing.is_empty() && (metadata.file_type().is_symlink() || !metadata.is_dir()) {
            return Err(Error::BadRequest(format!("vault root must be a real directory: {}", path.display())));
        }
        let mut root = ancestor.canonicalize().map_err(refuse)?;
        root.extend(missing.iter().rev());
        return Ok(VaultRoot { path: root, exists: missing.is_empty() });
    }
    Err(Error::BadRequest(format!("vault root has no existing parent: {}", path.display())))
}

fn require_separate_root(root: &Path, others: &[PathBuf]) -> Result<()> {
    match others.iter().find(|other| root.starts_with(other) || other.starts_with(root)) {
        Some(other) => Err(Error::BadRequest(format!(
            "duplicate or nested vault roots are not allowed: {} and {}",
            other.display(),
            root.display()
        ))),
        None => Ok(()),
    }
}

/// Keeps the vault ID when the owner later puts a real directory at the same place.
fn path_of_refused_root(path: &Path) -> PathBuf {
    match (path.parent().and_then(|parent| parent.canonicalize().ok()), path.file_name()) {
        (Some(parent), Some(name)) => parent.join(name),
        _ => path.to_path_buf(),
    }
}

fn require_usable_vault_roots(vaults: &[VaultConfig]) -> Result<()> {
    let mut roots = Vec::with_capacity(vaults.len());
    for vault in vaults {
        let root = locate_vault_root(&vault.path)?.path;
        require_separate_root(&root, &roots)?;
        roots.push(root);
    }
    Ok(())
}

fn read_root_mappings(path: &Path) -> Result<rustc_hash::FxHashMap<String, String>> {
    if let Ok(metadata) = fs::symlink_metadata(path)
        && (metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err(Error::BadRequest(
            "vault identity mapping must be a regular file".to_string(),
        ));
    }
    match fs::read(path) {
        Ok(bytes) => deser_json::from_slice(&bytes).map_err(Into::into),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(rustc_hash::FxHashMap::default()),
        Err(error) => Err(Error::Io(error)),
    }
}

fn persistent_id(path: &Path) -> Result<String> {
    if let Ok(metadata) = fs::symlink_metadata(path)
        && (metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err(Error::BadRequest(
            "server identity must be a regular file".to_string(),
        ));
    }
    match fs::read_to_string(path) {
        Ok(value) if valid_opaque_id(value.trim()) => Ok(value.trim().to_string()),
        Ok(_) => Err(Error::Internal("server identity file is invalid".to_string())),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let id = generate_opaque_id();
            write_new_atomic(path, id.as_bytes())?;
            fs::read_to_string(path)
                .map(|value| value.trim().to_string())
                .map_err(Into::into)
        }
        Err(error) => Err(Error::Io(error)),
    }
}

fn write_json_atomic(path: &Path, value: &impl deser::Serialize) -> Result<()> {
    write_atomic(path, &crate::json_bytes(value)?)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::Internal("identity file needs a parent".to_string()))?;
    if let Ok(metadata) = fs::symlink_metadata(path)
        && (metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err(Error::BadRequest(
            "identity state must be a regular file".to_string(),
        ));
    }
    for _ in 0..8 {
        let temp = parent.join(format!(".identity-{}", generate_opaque_id()));
        match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Ok(mut file) => {
                let result = (|| {
                    file.write_all(bytes)?;
                    file.sync_all()?;
                    drop(file);
                    fs::rename(&temp, path)?;
                    File::open(parent)?.sync_all()?;
                    Ok(())
                })();
                if result.is_err() {
                    let _ = fs::remove_file(&temp);
                }
                return result;
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(Error::Io(error)),
        }
    }
    Err(Error::Internal("could not allocate an identity temp file".to_string()))
}

fn write_new_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::Internal("identity file needs a parent".to_string()))?;
    fs::create_dir_all(parent)?;
    for _ in 0..8 {
        let temp = parent.join(format!(".identity-{}", generate_opaque_id()));
        match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Ok(mut file) => {
                file.write_all(bytes)?;
                file.sync_all()?;
                match fs::hard_link(&temp, path) {
                    Ok(()) => {
                        fs::remove_file(&temp)?;
                        File::open(parent)?.sync_all()?;
                        return Ok(());
                    }
                    Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                        fs::remove_file(&temp)?;
                        return Ok(());
                    }
                    Err(error) => return Err(Error::Io(error)),
                }
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(Error::Io(error)),
        }
    }
    Err(Error::Internal("could not allocate an identity temp file".to_string()))
}

fn ensure_real_directory(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => Err(
            Error::BadRequest(format!("state path must be a real directory: {}", path.display())),
        ),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            fs::create_dir(path)?;
            if let Some(parent) = path.parent() {
                File::open(parent)?.sync_all()?;
            }
            Ok(())
        }
        Err(error) => Err(Error::Io(error)),
    }
}

fn generate_opaque_id() -> String {
    let mut bytes = [0_u8; 16];
    fastrand::fill(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn valid_opaque_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn data_root_path() -> Result<PathBuf> {
    Ok(xdg_path("XDG_DATA_HOME", ".local/share")?.join("tansu"))
}

pub fn settings_database_path() -> Result<PathBuf> {
    let base = xdg_path("XDG_CONFIG_HOME", ".config")?;
    Ok(base.join("tansu").join("settings.sqlite3"))
}

pub fn config_from_settings(settings: AppSettings) -> Result<Config> {
    if settings.vaults.is_empty() {
        return Err(Error::BadRequest(
            "config must contain at least one vault".to_string(),
        ));
    }
    let data_root = data_root_path()?;
    let vaults = settings
        .vaults
        .into_iter()
        .map(|vault| {
            if vault.name.trim().is_empty() {
                return Err(Error::BadRequest("vault name cannot be empty".to_string()));
            }
            let path = expand_tilde(&vault.path)?;
            if !path.is_absolute() {
                return Err(Error::BadRequest("vault path must be absolute".to_string()));
            }
            Ok(VaultConfig {
                name: vault.name,
                path,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    validate_vaults(&vaults)?;
    let auth = settings
        .auth
        .map(|auth| {
            if auth.rp_name.trim().is_empty() {
                return Err(Error::BadRequest("auth RP name cannot be empty".to_string()));
            }
            let policy = AuthPolicy::authenticated(&auth.external_origin, &auth.rp_id, &auth.rp_name)
                .map_err(|error| Error::BadRequest(error.to_string()))?;
            Ok(AuthConfig {
                policy,
                data_root: data_root.clone(),
            })
        })
        .transpose()?;
    Ok(Config { data_root, vaults, auth })
}

pub fn prepare_auth_state_directory(auth: &AuthConfig) -> Result<()> {
    fs::create_dir_all(&auth.data_root)?;
    let metadata = fs::symlink_metadata(&auth.data_root)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(Error::BadRequest("application data root must be a real directory".to_string()));
    }
    ensure_tenant_layout(&auth.data_root)?;
    Ok(())
}

fn expand_tilde(path: &str) -> Result<PathBuf> {
    if path == "~" || path.starts_with("~/") {
        let home = std::env::var_os("HOME")
            .ok_or_else(|| Error::BadRequest("HOME is not set".to_string()))?;
        let suffix = path.strip_prefix("~/").unwrap_or("");
        return Ok(PathBuf::from(home).join(suffix));
    }
    Ok(PathBuf::from(path))
}

fn xdg_path(env_name: &str, home_suffix: &str) -> Result<PathBuf> {
    match std::env::var_os(env_name) {
        Some(value) => Ok(PathBuf::from(value)),
        None => {
            let home = std::env::var_os("HOME")
                .ok_or_else(|| Error::BadRequest("HOME is not set".to_string()))?;
            Ok(PathBuf::from(home).join(home_suffix))
        }
    }
}

fn validate_vaults(vaults: &[VaultConfig]) -> Result<()> {
    for (index, vault) in vaults.iter().enumerate() {
        for other in vaults.iter().skip(index + 1) {
            if is_nested(&vault.path, &other.path) || is_nested(&other.path, &vault.path) {
                return Err(Error::BadRequest(format!(
                    "nested vaults are not allowed: {} and {} ({:?})",
                    vault.path.display(),
                    other.path.display(),
                    PathValidationReason::NestedVault
                )));
            }
            if vault.name.trim() == other.name.trim() {
                return Err(Error::BadRequest(format!(
                    "vault names must be unique: {}",
                    vault.name.trim()
                )));
            }
        }
    }
    Ok(())
}

fn is_nested(child: &Path, parent: &Path) -> bool {
    let child = normalize_for_compare(child);
    let parent = normalize_for_compare(parent);
    child != parent && child.starts_with(parent)
}

fn normalize_for_compare(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_types::{AppAuthSettings, AppVaultSettings};

    #[test]
    fn builds_config_from_sqlite_settings_and_expands_tilde() {
        let config = config_from_settings(AppSettings {
            vaults: vec![AppVaultSettings { name: "Main".into(), path: "~/notes".into() }],
            auth: None,
        }).unwrap();
        assert_eq!(config.vaults[0].name, "Main");
        assert!(config.vaults[0].path.ends_with("notes"));
        assert!(config.data_root.ends_with("tansu"));
        assert!(config.auth.is_none());
    }

    #[test]
    fn builds_authenticated_config_under_stable_identity_directory() {
        let config = config_from_settings(AppSettings {
            vaults: vec![AppVaultSettings { name: "Main".into(), path: "/notes".into() }],
            auth: Some(AppAuthSettings {
                external_origin: "https://notes.example.com".into(),
                rp_id: "example.com".into(),
                rp_name: "Tansu".into(),
            }),
        }).unwrap();
        let auth = config.auth.unwrap();
        assert_eq!(
            auth.policy().rp(),
            Some(("example.com", "https://notes.example.com", "Tansu"))
        );
    }

    #[test]
    fn rejects_invalid_sqlite_settings() {
        let error = config_from_settings(AppSettings { vaults: vec![], auth: None }).unwrap_err();
        assert!(error.to_string().contains("at least one vault"));

        let error = config_from_settings(AppSettings {
            vaults: vec![
                AppVaultSettings { name: "A".into(), path: "/tmp/a".into() },
                AppVaultSettings { name: "B".into(), path: "/tmp/a/b".into() },
            ],
            auth: None,
        }).unwrap_err();
        assert!(error.to_string().contains("nested vaults"));

        let error = config_from_settings(AppSettings {
            vaults: vec![
                AppVaultSettings { name: "A".into(), path: "/tmp/a".into() },
                AppVaultSettings { name: " A ".into(), path: "/tmp/b".into() },
            ],
            auth: None,
        }).unwrap_err();
        assert!(error.to_string().contains("vault names must be unique"));

        let error = config_from_settings(AppSettings {
            vaults: vec![AppVaultSettings { name: "A".into(), path: "relative".into() }],
            auth: None,
        }).unwrap_err();
        assert!(error.to_string().contains("must be absolute"));

        let error = config_from_settings(AppSettings {
            vaults: vec![AppVaultSettings { name: "A".into(), path: "/tmp/a".into() }],
            auth: Some(AppAuthSettings {
                external_origin: "http://notes.example.com".into(),
                rp_id: "example.com".into(),
                rp_name: "Tansu".into(),
            }),
        }).unwrap_err();
        assert!(error.to_string().contains("HTTPS"));
    }

    #[test]
    fn sqlite_settings_round_trip_and_initialize_only_once() {
        let root = tempfile::tempdir().unwrap();
        let store = ConfigStore::open(&root.path().join("settings.sqlite3")).unwrap();
        assert_eq!(store.settings().unwrap(), None);
        let vault = |name: &str| root.path().join(name).to_str().unwrap().to_string();
        let settings = AppSettings {
            vaults: vec![AppVaultSettings { name: "A".into(), path: vault("a") }],
            auth: None,
        };
        store.initialize_settings(&settings).unwrap();
        assert_eq!(store.settings().unwrap(), Some(settings.clone()));
        assert_eq!(store.config().unwrap().unwrap().vaults.len(), 1);
        assert!(store.initialize_settings(&settings).is_err());

        let updated = AppSettings {
            vaults: vec![AppVaultSettings { name: "B".into(), path: vault("b") }],
            auth: None,
        };
        store.save_settings(&updated).unwrap();
        assert_eq!(store.settings().unwrap(), Some(updated));
    }

    #[test]
    fn settings_with_a_root_that_startup_refuses_are_not_stored() {
        let root = tempfile::tempdir().unwrap();
        let store = ConfigStore::open(&root.path().join("settings.sqlite3")).unwrap();
        let real = root.path().join("real");
        let link = root.path().join("link");
        let aliased = root.path().join("alias");
        let file = root.path().join("file");
        fs::create_dir_all(real.join("sub")).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        std::os::unix::fs::symlink(root.path(), &aliased).unwrap();
        fs::write(&file, "text").unwrap();
        let settings = |paths: &[&Path]| AppSettings {
            vaults: paths
                .iter()
                .enumerate()
                .map(|(index, path)| AppVaultSettings { name: format!("V{index}"), path: path.to_str().unwrap().into() })
                .collect(),
            auth: None,
        };
        let through_alias = aliased.join("real");
        let nested_missing = aliased.join("real/new/deep");
        for paths in [
            vec![real.as_path(), real.as_path()],
            vec![link.as_path()],
            vec![file.as_path()],
            vec![real.as_path(), through_alias.as_path()],
            vec![real.as_path(), nested_missing.as_path()],
        ] {
            let error = store.initialize_settings(&settings(&paths)).unwrap_err();
            assert!(matches!(&error, Error::BadRequest(message) if message.contains("vault root")), "{paths:?}: {error}");
            assert!(store.save_settings(&settings(&paths)).is_err(), "{paths:?}");
        }
        assert_eq!(store.settings().unwrap(), None);
        store.initialize_settings(&settings(&[&through_alias, &root.path().join("new")])).unwrap();
        assert!(!root.path().join("new").exists());
    }

    #[test]
    fn settings_database_rejects_unknown_schema_versions_and_symlink_files() {
        let root = tempfile::tempdir().unwrap();
        let future = root.path().join("future.sqlite3");
        let connection = Connection::open(&future).unwrap();
        connection.pragma_update(None, "user_version", 2).unwrap();
        drop(connection);
        assert!(ConfigStore::open(&future).unwrap_err().to_string().contains("newer than supported"));

        {
            use std::os::unix::fs::symlink;
            let target = root.path().join("target.sqlite3");
            let link = root.path().join("link.sqlite3");
            Connection::open(&target).unwrap();
            symlink(&target, &link).unwrap();
            assert!(ConfigStore::open(&link).is_err());
        }
    }

    #[test]
    fn state_ids_survive_restart_reorder_and_vault_rename() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let first_root = root.path().join("notes-a");
        let second_root = root.path().join("notes-b");
        fs::create_dir_all(&first_root).unwrap();
        fs::create_dir_all(&second_root).unwrap();
        let first = VaultConfig { name: "First".to_string(), path: first_root };
        let second = VaultConfig { name: "Second".to_string(), path: second_root };

        let (server_id, original) = initialize_state_layout(&data, &[first.clone(), second.clone()]).unwrap();
        let (restarted_server_id, reordered) =
            initialize_state_layout(&data, &[second.clone(), first.clone()]).unwrap();
        let renamed = VaultConfig { name: "Renamed".to_string(), path: first.path.clone() };
        let (renamed_server_id, renamed_state) = initialize_state_layout(&data, &[renamed]).unwrap();

        assert_eq!(server_id, restarted_server_id);
        assert_eq!(server_id, renamed_server_id);
        assert_eq!(original[0].vault_id, reordered[1].vault_id);
        assert_eq!(original[1].vault_id, reordered[0].vault_id);
        assert_eq!(original[0].vault_id, renamed_state[0].vault_id);
        assert_eq!(original[0].state_path, renamed_state[0].state_path);
        assert_eq!(
            original[0].state_path,
            data
                .canonicalize()
                .unwrap()
                .join("tenants")
                .join(&original[0].tenant_id)
                .join("vaults")
                .join(&original[0].vault_id)
        );
        assert_eq!(original[0].blob_root, original[0].tenant_root.join("blobs"));
        assert!(original[0].state_path.is_dir());
    }

    #[test]
    fn state_layout_rejects_a_state_directory_replaced_by_a_symlink() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let notes = root.path().join("notes");
        fs::create_dir_all(&notes).unwrap();
        let vault = VaultConfig { name: "Notes".to_string(), path: notes };
        let (_, resolved) = initialize_state_layout(&data, std::slice::from_ref(&vault)).unwrap();
        fs::remove_dir(&resolved[0].state_path).unwrap();
        symlink(root.path(), &resolved[0].state_path).unwrap();

        assert!(initialize_state_layout(&data, &[vault]).is_err());
    }

    #[test]
    fn state_layout_rejects_symlink_aliased_roots() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let real = root.path().join("notes");
        fs::create_dir_all(&real).unwrap();
        let alias = root.path().join("alias");
        symlink(&real, &alias).unwrap();
        let config = |name: &str, path: PathBuf| VaultConfig { name: name.to_string(), path };

        assert!(initialize_state_layout(&data, &[config("Real", real), config("Alias", alias)]).is_err());
    }

    #[test]
    fn a_known_vault_root_that_is_missing_is_not_created_again() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let vaults = [VaultConfig { name: "Main".to_string(), path: dir.path().join("parent/vault") }];
        let (_, first) = initialize_state_layout(&data, &vaults).unwrap();
        assert!(first[0].path.is_dir());
        fs::remove_dir_all(dir.path().join("parent")).unwrap();

        let (_, second) = initialize_state_layout(&data, &vaults).unwrap();

        assert_eq!(second[0].vault_id, first[0].vault_id);
        assert_eq!(second[0].path, first[0].path);
        assert!(!second[0].path.exists());
    }
}
