Prefix: TNS
Next: 134

# Tansu TODO

### TNS-120 · P3 · One unreadable Markdown file or folder makes the whole vault unavailable

- **Area:** file and path handling · reconcile
- **Where:** src/reconcile.rs walk_dir (read_visible_bytes and read_dir use ?)
- **Problem:** walk_dir aborts the vault scan on the first I/O error. A vault with a readable note and a mode-000 Markdown file or folder reported Permission denied and all vault routes returned 503 vault_unavailable; the message named no path. Invalid UTF-8 files are isolated as unresolved.
- **Recommendation:** Treat per-entry read errors as an unresolved file (or skipped folder) carrying the path and error, keep the rest of the vault usable, and name the path in the message.
- **Fix with:** error-model
- **Effort:** S

### TNS-123 · P3 · Reconcile reads oversized notes whole to hash them

- **Area:** vault reconcile
- **Where:** src/vault.rs (reconcile walk)
- **Problem:** Oversized notes no longer disable search, but the reconcile walk still reads each file whole to hash it, so a 1.3 GB note spikes RSS by about the file size.
- **Recommendation:** Hash in bounded chunks (streaming) or skip content hashing above the indexing limit, with a regression test that bounds peak RSS or read size for an oversized note.
- **Fix with:** make-it-fast
- **Effort:** S

### TNS-130 · P3 · Assess critical test coverage and mutation sensitivity

- **Area:** testing
- **Where:** docs/testing.md; src/; crates/; web/ts/; extension-loupe/
- **Problem:** Branch coverage and automated mutation sensitivity for critical Rust and TypeScript behavior remain unmeasured; single manual fault injections do not establish coverage or identify surviving mutations.
- **Recommendation:** Run bounded coverage and mutation analysis for critical invariants, investigate survivors, and add behavior tests where a concrete gap is found.
- **Fix with:** test-audit
- **Effort:** L

### TNS-133 · P4 · Review unused exports and dependencies across the workspace

- **Area:** maintenance
- **Where:** src/; crates/; web/ts/; extension-loupe/; scripts/; bench/; deploy/
- **Problem:** Existing unused-local checks and bounded caller searches do not establish whether exported code and dependencies are used; workspace dependency analysis and external callers remain unverified.
- **Recommendation:** Inspect candidate exports and dependencies with their real callers, preserving public contracts unless removal is authorized.
- **Fix with:** dead-code-archaeology
- **Effort:** L

