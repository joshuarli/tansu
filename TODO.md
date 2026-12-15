Prefix: TNS
Next: 144

# Tansu TODO

### TNS-138 · P4 · An auth unit test failed once intermittently

- **Area:** testing · auth
- **Where:** src/auth.rs tests
- **Problem:** unproven: one run of cargo test -p tansu --lib auth:: failed a single unnamed test during the TNS-121/127 lane; 36 later runs passed. 2026-12-14 backlog run: 121 further runs passed (60 sequential test-binary runs, 48 runs at 8-way parallelism, 12 runs under mixed auth+vitest load, plus cargo), on an 18-core host; no failure captured. Tests inject now values throughout; remaining timing-sensitive spots are the concurrent barrier finishes, the process-lock child spawn, and the WAL length assert in backup_includes_committed_wal_state_and_restore_discards_live_tokens.
- **Recommendation:** Re-run the loop on a busier host or in CI until a failure names its test, then fix that test's timing dependency. A capture needs the failing test name and its panic output; without one there is nothing to fix.
- **Fix with:** root-cause
- **Effort:** S

### TNS-143 · P4 · getOrCreateWorkspace returns a state whose savedAtMs differs from the stored row

- **Area:** testing · app storage
- **Where:** web/ts/app/workspace-store.ts getOrCreateWorkspace and emptyWorkspace; web/ts/app/workspace-store.test.ts creates an empty workspace
- **Problem:** proven 2026-12-14: under heavy parallel load the test failed once because emptyWorkspace stamps savedAtMs with Date.now(), getOrCreateWorkspace then puts a copy stamped again with a later Date.now(), and returns the first object. The returned state and the stored row match only when both stamps land in the same millisecond.
- **Recommendation:** Stamp once in getOrCreateWorkspace: put and return the same object, so the returned state equals the stored row. Check the save path at line 474 for the same pattern before changing it.
- **Fix with:** root-cause
- **Effort:** S

