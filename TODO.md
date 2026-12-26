Prefix: TNS
Next: 174

# Tansu TODO

### TNS-172 · P1 · An edit made on an older text can disappear when another device deletes the note

- **Area:** Sync
- **Where:** `web/ts/sync/simulation/simulation.test.ts`, seed 12; the engine's handling of a rejected save of a note that another device then deletes
- **Problem:** On master `1d1b51c` (2026-12-25, run 51806783134, job `sync Sync simulation`) seed 12 ended with `mark-10` in no file and in no draft. Device `a` had added it to an earlier text of note `1cd830…`. Device `c` then deleted the note while it showed marks 3, 6 and 11, so `c` never saw mark 10, and the edit should have survived as a conflict draft. The change in that commit touches only an end-to-end test. Later in the trace a backup is restored, the server is killed several times and its clock jumps, so those are suspects too. The same seed passed in other runs, so timing decides it. Either the engine loses a write, or the simulation expects one that the rules allow to go; the run does not say which.
- **Recommendation:** Repeat seed 12 under load until it fails (`TANSU_SYNC_SEEDS=12-12`), and record the requests about that note. Treat it as a lost write until the record shows otherwise, and don't relax the assertion first.
- **Acceptance:** The cause is known, a test fails without the fix, and 500 runs of seed 12 and seeds 1 to 500 pass.
- **Fix with:** root-cause
- **Effort:** M

### TNS-173 · P1 · A response-lost conflict becomes orphaned across repeated backup restores

- **Area:** Sync
- **Where:** `web/ts/sync/note.ts`, epoch transition of a pending save; native sync simulation.
- **Problem:** A stale editor's save creates conflict draft 1 on the server; the completed response is lost. A backup includes draft 1 and its mutation result. Restoring it and reconnecting clears the original in-flight save identity and creates duplicate draft 2, the only ID the client learns. Restoring the same backup again leaves draft 1 with its original bytes but the client offers only missing ID 2, so the preserved edit is unreachable. The canonical note remains live throughout. Reproduced deterministically against native x86-64 failure-points server from master 659e1af with both the unchanged master sync logic and TNS-172 candidate bf4ad615. Seed 105's separate randomized lost-marker failure motivated the reproduction, but not every lost marker has been explained.
- **Recommendation:** Preserve the submitted save's exact mutation ID and payload across an epoch when the listed version matches the held base source hash and path, using the existing mutation ledger. Rebase normally if the base/path differs. Do not reuse rename, delete, or create requests or add a new ID schema.
- **Acceptance:** Actual native server, two restores of the same backup, deliberate lost response, exact submitted text reachable through the original draft, one draft only, and unchanged canonical text. Controls: restored snapshot lacks the mutation, changed base/path, independent unrelated conflict drafts, correct stale-precondition handling. Test fails without fix. Rerun the combined TNS-172 broader randomized gates without relaxing assertions or counting adverse runs as passes.
- **Fix with:** root-cause
- **Effort:** M
