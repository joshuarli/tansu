# Configuration

Application settings live in SQLite at
`$XDG_CONFIG_HOME/tansu/settings.sqlite3`, or
`~/.config/tansu/settings.sqlite3` when `XDG_CONFIG_HOME` is unset. Without
settings, Tansu serves the first-run setup page on loopback.

Setup stores the app-wide vault list and optional authentication policy. Saving
settings requires a restart before those changes take effect. The first-run
server binds to loopback and exposes only setup.

For scripts and development fixtures, initialize settings from the command
line:

```sh
tansu config init --vault Notes "$HOME/Documents/Notes"
```

Repeat `--vault NAME PATH` for more vaults. Paths must be absolute; `~` and
`~/` are expanded. Setup, the command line, and the settings route reject duplicate vault
names and a vault root that is a symlink, is not a directory, or is, holds, or lies in
another vault's root. A root that becomes unusable later opens as a degraded vault.
Existing TOML files are not imported.

## Settings

App-wide settings contain registered vault names and paths, plus optional
authentication settings. Per-vault settings live in each vault's SQLite
catalog and include excluded folders, search weights, autosave delay, undo
history size, image quality, and `searchJournal`. The search journal is off by
default. Only `tansu search-journal on` and `off` change it: a settings write over
HTTP keeps the stored value, so a stale tab cannot switch it. Server limits are in `crates/tansu-api-types/src/lib.rs`; the
client policy is in `web/ts/app/settings-policy.ts`, and
`web/ts/app/settings-policy.test.ts` checks that their ranges agree. Invalid
settings are rejected before persistence by both HTTP and Rust callers.

An `excludedFolders` entry is one exact, case-sensitive folder or file name
matched at any depth. A path such as `projects/Archive` is not a valid entry.
Saving a changed list commits it before reconciling the vault; a reconciliation
error does not roll the setting back. See [Reconciliation](architecture.md#import-reconciliation)
for current exclusion behavior.

Settings loaded from an earlier version are not revalidated on load. An
out-of-range stored value is served unchanged; saving the settings form brings
it into range.

Durable state lives under `tansu/` in `XDG_DATA_HOME`, or
`~/.local/share/tansu/` when unset. Each tenant occupies one directory,
`tenants/<tenantId>/`, containing `vaults/<vaultId>/` catalogs, revision
snapshots, conflict drafts, and derived search indexes, a shared `blobs/`
content-addressed asset store, `auth/` passkey state, and the vault identity
mapping. The server instance identity stays at `identity/` beside it. Vault
Markdown files are materialized mirrors of the catalog. Back up the tenant
directory and the settings database together; see [Deployment](deployment.md).

## Authenticated mode

Authentication is optional for loopback use. To enable passkeys, set the
external HTTPS origin, relying party ID, and relying party name in setup, or
initialize from the command line:

```sh
tansu config init \
  --vault Notes "$HOME/Documents/Notes" \
  --auth https://notes.example.com example.com Tansu
```

The origin must use HTTPS. The RP ID must match the origin host or be a
registrable domain suffix. Public suffixes and IP addresses are rejected. The
validator uses an embedded Public Suffix List and makes no network lookup.
`localhost` and single-label local names such as `devbox` are accepted when
they match the origin host. Passkeys live under `tenants/<tenantId>/auth` in the
data home. `externalOrigin` must exactly match the HTTPS URL used by browsers.
For Tailscale Serve, use the machine's HTTPS tailnet DNS name. See
[Deployment](deployment.md).
