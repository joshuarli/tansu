Prefix: TNS
Next: 134

# Tansu TODO

### TNS-123 · P3 · Reconcile decompresses whole snapshots to verify unchanged oversized notes

- **Area:** vault reconcile
- **Where:** src/vault.rs apply_visible_version, read_snapshot_bytes_for_reconciliation; snapshot storage format
- **Problem:** The reconcile walk now hashes oversized notes in chunks, but apply_visible_version still reads and decompresses the whole lz4 snapshot of every unchanged note on each pass, so a 1.3 GB note still spikes RSS by about its size. Snapshots are whole-buffer lz4, so bounded verification needs a streaming-capable snapshot format or a recorded snapshot hash that avoids decompression. A new or changed oversized note is also still read whole once to snapshot it. Oversized invalid-UTF-8 files are recorded from the streamed hash without a re-read, so one that becomes valid during a pass stays unresolved until the next change.
- **Recommendation:** Verify unchanged notes against a stored snapshot hash or stream-decompress snapshots (lz4 frame format with a migration), with a regression test that bounds the largest read or allocation for an unchanged oversized note.
- **Fix with:** make-it-fast
- **Effort:** M

### TNS-130 · P3 · Assess critical test coverage and mutation sensitivity

- **Area:** testing
- **Where:** docs/testing.md; src/; crates/; web/ts/; extension-loupe/
- **Problem:** Branch coverage and automated mutation sensitivity for critical Rust and TypeScript behavior remain unmeasured; single manual fault injections do not establish coverage or identify surviving mutations.
- **Recommendation:** Run bounded coverage and mutation analysis for critical invariants, investigate survivors, and add behavior tests where a concrete gap is found.
- **Fix with:** test-audit
- **Effort:** L

