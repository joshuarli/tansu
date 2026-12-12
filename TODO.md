Prefix: TNS
Next: 140

# Tansu TODO

### TNS-123 · P3 · Reconcile decompresses whole snapshots to verify unchanged oversized notes

- **Area:** vault reconcile
- **Where:** src/vault.rs apply_visible_version, read_snapshot_bytes_for_reconciliation; snapshot storage format
- **Problem:** The reconcile walk now hashes oversized notes in chunks, but apply_visible_version still reads and decompresses the whole lz4 snapshot of every unchanged note on each pass, so a 1.3 GB note still spikes RSS by about its size. Snapshots are whole-buffer lz4, so bounded verification needs a streaming-capable snapshot format or a recorded snapshot hash that avoids decompression. A new or changed oversized note is also still read whole once to snapshot it. Oversized invalid-UTF-8 files are recorded from the streamed hash without a re-read, so one that becomes valid during a pass stays unresolved until the next change.
- **Recommendation:** Verify unchanged notes against a stored snapshot hash or stream-decompress snapshots (lz4 frame format with a migration), with a regression test that bounds the largest read or allocation for an unchanged oversized note.
- **Fix with:** make-it-fast
- **Effort:** M

### TNS-134 · P3 · HTTP/2 connections have no request-head deadline after the preface

- **Area:** HTTP endpoints · resource bounds
- **Where:** src/http.rs drive_connection (http2 builder)
- **Problem:** TNS-121 bounds the protocol-detection read and sets hyper header_read_timeout for HTTP/1 only. After the HTTP/2 preface a connection that sends no complete HEADERS frame keeps its slot until the 600 s connection cap (reported by the TNS-121 worker; not reproduced).
- **Recommendation:** Bound HTTP/2 idle time (keep-alive interval/timeout or a first-stream deadline) and extend stalled_request_heads_release_their_connection_slots with an h2 client.
- **Fix with:** lifecycle-concurrency
- **Effort:** S

### TNS-135 · P3 · Mutation survivors in vault asset open flags and Loupe send remain untriaged

- **Area:** testing
- **Where:** src/paths.rs write_vault_asset_new, open_vault_file, openat_path, create_visible_parent; src/http.rs header-byte limit and enrollment/options arm; extension-loupe/src/tansu-send.ts
- **Problem:** The TNS-130 cargo-mutants run on paths.rs and auth.rs/http.rs hit its time limit. Untriaged survivors include open-flag & mutants that may drop O_NOFOLLOW in the asset paths, and all 28 mutants of tansu-send.ts survive unit tests (it is covered only by make test-e2e-loupe). See docs/testing.md "Coverage and mutation analysis".
- **Recommendation:** Finish the cargo-mutants runs for those functions, add behavior tests for real gaps (a symlinked asset leaf must be refused), and unit-test tansu-send.ts.
- **Fix with:** test-audit
- **Effort:** M

### TNS-136 · P4 · Unreadable vault entries are reported only in the log

- **Area:** file and path handling · reconcile
- **Where:** src/reconcile.rs ReconcileReport, src/vault.rs
- **Problem:** Since TNS-120 an unreadable Markdown file or folder is skipped and logged at warn with its path, but logging is off by default, so a user sees the note missing with no explanation.
- **Recommendation:** Surface skipped paths through the vault bootstrap or status API and show them in the web UI, with a test.
- **Fix with:** none
- **Effort:** S

### TNS-137 · P4 · auth backup and restore errors omit the file path

- **Area:** CLI · auth
- **Where:** src/main.rs auth backup/restore; tests/cli_help.rs
- **Problem:** tansu auth backup PATH before any auth database exists fails with "unable to open database file: <state>/auth.db", and auth restore of a missing file prints only "No such file or directory (os error 2)" with no path. tests/cli_help.rs pins both messages.
- **Recommendation:** Report that no auth database exists yet for backup, name the missing input path for restore, and update the CLI tests.
- **Fix with:** error-model
- **Effort:** S

### TNS-138 · P4 · An auth unit test failed once intermittently

- **Area:** testing · auth
- **Where:** src/auth.rs tests
- **Problem:** unproven: one run of cargo test -p tansu --lib auth:: failed a single unnamed test during the TNS-121/127 lane; 36 later runs passed.
- **Recommendation:** Loop cargo test --lib auth:: under load to capture the failing test name and seed, then fix its timing dependency.
- **Fix with:** root-cause
- **Effort:** S

### TNS-139 · P4 · Deploy scripts use bash features

- **Area:** tooling · deployment
- **Where:** deploy/recovery-check.sh; deploy/deploy.sh
- **Problem:** shellcheck --shell=sh reports SC3040 (set -o pipefail) and SC3043 (local) in recovery-check.sh under a /bin/sh shebang, so it depends on the alpine /bin/sh it runs under and would fail or lose pipefail under dash. deploy.sh is a bash script (BASH_SOURCE, [[ ]], arrays, pipefail); TNS-126 added a read -a array there to split SSH_OPTS without globbing.
- **Recommendation:** Port both scripts to POSIX sh, reviewing each pipe instead of relying on pipefail, splitting SSH_OPTS with globbing off as deploy-state.sh does, and verify under dash.
- **Fix with:** none
- **Effort:** S

