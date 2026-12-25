# Testing

The main targets are in the root `Makefile`:

| Command | Coverage |
| --- | --- |
| `make check` | Generated API types, Oxlint, TypeScript checking, unit tests, and Rust compilation |
| `make test` | TypeScript and Rust unit tests |
| `make test-e2e-chromium` | Browser end-to-end tests in Playwright Chromium |
| `make test-e2e-webkit` | Browser end-to-end tests in Playwright WebKit |
| `make test-acceptance` | Save, recovery, and browser behavior against the real server |
| `make test-loupe-browser` | Loupe reader UI tests in Playwright Chromium |
| `make test-sync` | Sync engine against a real server that crashes and is restored |
| `make test-sync-model` | Exhaustive check of the sync rules, with the large scenarios |
| `make test-formal` | Lean proofs |

`make test` installs the locked frontend dependencies before building and
running tests. Install the Rust toolchain and the Node and pnpm versions named
by the repository first. Run `pnpm install --frozen-lockfile` before direct
pnpm tasks. See [Development](development.md) for setup and browser dependencies.

After a change to `src/paths.rs`, run its tests on both musl targets, each in an Alpine
container of the matching architecture:

```sh
cargo test --locked --target x86_64-unknown-linux-musl --lib paths::tests
cargo test --locked --target aarch64-unknown-linux-musl --lib paths::tests
```

Use the normal debug test profile. The logging tests require debug instrumentation,
so `--release --lib` cannot compile the complete library test harness.

Install browser dependencies with `pnpm run playwright:install`; see
[Development](development.md) for toolchain setup.

`make test-acceptance` first runs app interleaving tests, then the browser group
tagged `acceptance:`. Set `ACCEPTANCE_BROWSER=webkit` to use WebKit. Set
`ACCEPTANCE_SERVER_BINARY=path/to/tansu` to test a specific server binary.
The server runs from an isolated working directory with an empty `PATH` and
isolated home directories. The integration suite uses fixtures under
`.work/tmp/`. To exercise a release binary, build the frontend with
`TANSU_RELEASE=0000000e2e00 pnpm run build`, build the server with
`cargo build --locked --release --bin tansu`, then run
`make test-acceptance ACCEPTANCE_SERVER_BINARY=target/release/tansu`.

Browser screenshot baselines are specific to the browser and platform. A
platform without a baseline fails the baseline test. After an intentional UI
change, generate Chromium baselines with:

```sh
TANSU_UPDATE_BASELINES=1 TANSU_E2E_BROWSER=chromium pnpm run test:browser -t baselines
```

Review the generated images in the diff. A failing run writes the actual image
under `.work/tmp/`.

## Proofs

`make test-formal` checks the Lean proofs under `formal/` and needs
[elan](https://github.com/leanprover/elan) on `PATH`. `TansuFormal/Merge.lean` models how the server
combines two edits of one note. It proves that a merge keeps every change of both sides and adds none,
that it is refused exactly when two different changes overlap or adjoin, and that the order of the two
sides does not matter. The diff that finds the changes is outside the model. The tests in
`crates/tansu-note-core/src/merge.rs` cover it with random edits.

## Sync

`web/ts/sync/model.test.ts` checks the sync rules of `note.ts` against a model of the server. It
visits every order in which two devices can edit, send, receive, and lose messages within a small
budget of actions. In each state it checks that no write is lost, and that both devices show what the
server holds once traffic stops. The unit tests run the small scenarios. `make test-sync-model` adds
the large ones, which take about 40 minutes. Scenarios that would visit too many orders start after a
fixed list of steps. `save-rules.json` holds cases that the model and the server must answer alike:
`model-server.test.ts` runs them on the model, and a test in `src/vault/epoch.rs` runs them on a vault.

`make test-sync` builds a server with the `failure-points` feature and runs three devices against it
for 90 random steps per seed. The steps edit, create, rename, and delete notes, cut connections, lose
requests and responses, kill the server at the points in `src/failure_point.rs`, change its clock,
change files behind its back, and restore an older backup. Each edit adds a marker, so a marker that
ends up in no note, and in no conflict draft that a device knows, is a lost write. A failure prints the seed's steps. Choose
seeds with `make test-sync TANSU_SYNC_SEEDS=1-200`. A seed fixes the steps but not the timing, so a
failure can need several runs to return. CI runs seeds 1 to 20.

## Search quality

`bench/search-eval.mjs` replays real or simulated hunts against a copy of a
vault and reports how high the wanted note ranked:

```sh
tansu search-journal export > .work/tmp/hunts.jsonl
node bench/search-eval.mjs --vault VAULT --catalog STATE/vault.db --hunts .work/tmp/hunts.jsonl \
  --binary target/debug/tansu --baseline-binary OLD_BINARY --misses
```

A hunts file holds journal rows, or lines of
`{"query": "...", "target": "path.md"}`. The script judges a journal row by the
first query the owner finished typing. It prints the mean reciprocal rank
(MRR), the share of hunts whose note was in the first 1, 5, and 10 results, and
request times. With a baseline binary it lists every hunt whose rank changed.
Tune on one part of the hunts and run the rest once, at the end.

`bench/clue-eval.mjs` takes the same `--vault`, `--hunts`, `--catalog`, and
`--binary` and plays each hunt through the clue API. It keeps only the commoner half
of a query's distinctive words, looks at five notes a round, and marks the shown note
most like the wanted one as close. It compares that with paging through search.

Journal rows name notes by ID, so they need `--catalog`, the catalog of the vault
they came from. Rows whose note is gone are skipped. Hunts and vaults are private: keep them under `.work/tmp/` and out of commits.

## Coverage and mutation analysis

Coverage and mutation scores are reports, not gates or targets. A test added from one
has to fail for a plausible wrong behavior.

```sh
cargo llvm-cov --branch --lib --workspace --summary-only
cargo mutants --gitignore false -j 4 --baseline run --timeout 150 \
  --file src/paths.rs -- --lib
```

Run `cargo mutants` in an rsync copy of the repository that excludes `.git`,
`.work`, `node_modules` and `target` (keep `web/dist` and `vendor/`).
`--in-place` cannot run in parallel, and the default copy skips the gitignored
`web/dist` that `build.rs` needs. Scope a run with `--file` and `--re` on
function names; a full run is far beyond a working session. `-- --lib` runs only
the unit tests, so mutants that only `tests/` or the browser suites catch show as
missed. No mutation tool for TypeScript is installed.

These survivors are expected and need no test:

- `|` changed to `^` on the disjoint `O_*` flags in `src/paths.rs`, which gives the
  same value.
- Branches in `src/vault.rs` that only a filesystem change between two calls can reach,
  such as the `is_unique_violation` guards.
- Checks that repeat one made elsewhere, such as the scheme and empty-authority checks in
  `split_origin`.
- The display text of the `tansu-note-core` errors.
