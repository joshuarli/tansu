Prefix: TNS
Next: 145

# Tansu TODO

### TNS-144 · P4 · deploy_state test exercises a script removed from the repo

- **Area:** testing · deploy
- **Where:** tests/deploy_state.rs
- **Problem:** proven 2026-12-14 on the pre-Phase-1 base and the Phase 1 branch: cargo test --workspace fails one test because deploy/deploy-state.sh does not exist (fatal: path does not exist in 1e83668). Commit 114ee37 handed deploy lifecycle to iac and removed the script; the test remained.
- **Recommendation:** Delete tests/deploy_state.rs if the marker receipt moved to iac with the script, or restore the script path the test drives. Confirm against the iac repo first.
- **Fix with:** root-cause
- **Effort:** S

