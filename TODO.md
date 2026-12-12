Prefix: TNS
Next: 140

# Tansu TODO

### TNS-136 · P4 · Unreadable vault entries are reported only in the log

- **Area:** file and path handling · reconcile
- **Where:** src/reconcile.rs ReconcileReport, src/vault.rs
- **Problem:** Since TNS-120 an unreadable Markdown file or folder is skipped and logged at warn with its path, but logging is off by default, so a user sees the note missing with no explanation.
- **Recommendation:** Surface skipped paths through the vault bootstrap or status API and show them in the web UI, with a test.
- **Fix with:** none
- **Effort:** S

### TNS-138 · P4 · An auth unit test failed once intermittently

- **Area:** testing · auth
- **Where:** src/auth.rs tests
- **Problem:** unproven: one run of cargo test -p tansu --lib auth:: failed a single unnamed test during the TNS-121/127 lane; 36 later runs passed.
- **Recommendation:** Loop cargo test --lib auth:: under load to capture the failing test name and seed, then fix its timing dependency.
- **Fix with:** root-cause
- **Effort:** S

