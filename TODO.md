Prefix: TNS
Next: 143

# Tansu TODO

### TNS-141 · P3 · Extension-import scaling test fails under load

- **Area:** testing · app
- **Where:** web/ts/app/extension-import.test.ts scales linearly on a line of unclosed image starts
- **Problem:** proven 2026-12-14: under mixed parallel load (6 concurrent full vitest suites plus auth test binaries), the wall-clock ratio assertion failed in 4 of 12 runs with large/small = 109.7 against a limit of 30. The 1 ms floor on the small measure does not absorb scheduling delays on the 10k-unit run. Passes unloaded.
- **Recommendation:** Make the scaling check load-tolerant without losing the quadratic guard: take the minimum of several measures for each size and raise the small-run floor, or assert on a work counter if rewriteImageTokens exposes one. Verify with concurrent suite runs under load.
- **Fix with:** root-cause
- **Effort:** S

### TNS-138 · P4 · An auth unit test failed once intermittently

- **Area:** testing · auth
- **Where:** src/auth.rs tests
- **Problem:** unproven: one run of cargo test -p tansu --lib auth:: failed a single unnamed test during the TNS-121/127 lane; 36 later runs passed. 2026-12-14 backlog run: 121 further runs passed (60 sequential test-binary runs, 48 runs at 8-way parallelism, 12 runs under mixed auth+vitest load, plus cargo), on an 18-core host; no failure captured. Tests inject now values throughout; remaining timing-sensitive spots are the concurrent barrier finishes, the process-lock child spawn, and the WAL length assert in backup_includes_committed_wal_state_and_restore_discards_live_tokens.
- **Recommendation:** Re-run the loop on a busier host or in CI until a failure names its test, then fix that test's timing dependency. A capture needs the failing test name and its panic output; without one there is nothing to fix.
- **Fix with:** root-cause
- **Effort:** S

### TNS-142 · P4 · Bench corpus test shares fixed scratch paths across suite processes

- **Area:** testing · bench
- **Where:** bench/corpus.test.mjs CORPUS_ROOT and SYMLINK_TARGET
- **Problem:** proven 2026-12-14: running two full vitest suites concurrently in one checkout made the symlink test fail with ENOTEMPTY on rmdir .work/tmp/o1-corpus/notes-2500 in 12 of 12 concurrent runs, because every process uses the same fixed .work/tmp/o1-corpus and o1-corpus-target paths and removes them recursively.
- **Recommendation:** Give each test process its own scratch root with fs.mkdtemp under .work/tmp and remove that in cleanup, keeping the symlink assertions unchanged.
- **Fix with:** root-cause
- **Effort:** S

