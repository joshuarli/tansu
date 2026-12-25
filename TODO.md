Prefix: TNS
Next: 173

# Tansu TODO

### TNS-172 · P1 · An edit made on an older text can disappear when another device deletes the note

- **Area:** Sync
- **Where:** `web/ts/sync/simulation/simulation.test.ts`, seed 12; the engine's handling of a rejected save of a note that another device then deletes
- **Problem:** On master `1d1b51c` (2026-12-25, run 51806783134, job `sync Sync simulation`) seed 12 ended with `mark-10` in no file and in no draft. Device `a` had added it to an earlier text of note `1cd830…`. Device `c` then deleted the note while it showed marks 3, 6 and 11, so `c` never saw mark 10, and the edit should have survived as a conflict draft. The change in that commit touches only an end-to-end test. Later in the trace a backup is restored, the server is killed several times and its clock jumps, so those are suspects too. The same seed passed in other runs, so timing decides it. Either the engine loses a write, or the simulation expects one that the rules allow to go; the run does not say which.
- **Recommendation:** Repeat seed 12 under load until it fails (`TANSU_SYNC_SEEDS=12-12`), and record the requests about that note. Treat it as a lost write until the record shows otherwise, and don't relax the assertion first.
- **Acceptance:** The cause is known, a test fails without the fix, and 500 runs of seed 12 and seeds 1 to 500 pass.
- **Fix with:** root-cause
- **Effort:** M
