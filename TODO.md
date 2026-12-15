Prefix: TNS
Next: 145

# Tansu TODO

### TNS-143 · P4 · getOrCreateWorkspace returns a state whose savedAtMs differs from the stored row

- **Area:** testing · app storage
- **Where:** web/ts/app/workspace-store.ts getOrCreateWorkspace and emptyWorkspace; web/ts/app/workspace-store.test.ts creates an empty workspace
- **Problem:** proven 2026-12-14: under heavy parallel load the test failed once because emptyWorkspace stamps savedAtMs with Date.now(), getOrCreateWorkspace then puts a copy stamped again with a later Date.now(), and returns the first object. The returned state and the stored row match only when both stamps land in the same millisecond.
- **Recommendation:** Stamp once in getOrCreateWorkspace: put and return the same object, so the returned state equals the stored row. Check the save path at line 474 for the same pattern before changing it.
- **Fix with:** root-cause
- **Effort:** S

### TNS-144 · P4 · deploy_state test exercises a script removed from the repo

- **Area:** testing · deploy
- **Where:** tests/deploy_state.rs
- **Problem:** proven 2026-12-14 on the pre-Phase-1 base and the Phase 1 branch: cargo test --workspace fails one test because deploy/deploy-state.sh does not exist (fatal: path does not exist in 1e83668). Commit 114ee37 handed deploy lifecycle to iac and removed the script; the test remained.
- **Recommendation:** Delete tests/deploy_state.rs if the marker receipt moved to iac with the script, or restore the script path the test drives. Confirm against the iac repo first.
- **Fix with:** root-cause
- **Effort:** S

