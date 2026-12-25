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

The path tests passed on Linux x86_64 musl and aarch64 musl on 2026-10-23.
Each matching-architecture Alpine container executed all eight `paths::tests`,
including `operations_accept_a_root_relative_to_the_current_directory`:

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
fixed list of steps.

`make test-sync` builds a server with the `failure-points` feature and runs three devices against it
for 90 random steps per seed. The steps edit, create, rename, and delete notes, cut connections, lose
requests and responses, kill the server at the points in `src/failure_point.rs`, change its clock,
change files behind its back, and restore an older backup. Each edit adds a marker, so a marker that
ends up in no note and no conflict draft is a lost write. A failure prints the seed's steps. Choose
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

Measured 2026-12-12 on base `bdcfffe` to find untested behavior in the critical
invariants (snapshots and conflict drafts, note identity, path safety, auth and
origin checks, delta edits and hashes, editor transactions). Coverage and
mutation scores are reports. They are not gates or targets, and every test added
from them has to fail for a plausible wrong behavior.

Reproduce:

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
missed. Stryker and a vitest coverage provider are not installed. TypeScript used
a throwaway operator-substitution harness (`===` with `!==`, comparison and
arithmetic operators, `&&` with `||`, `true` with `false`, 0/1/2 literals), one
mutant per `vitest run` of the owning test files; a mutant is killed when the run
fails.

Branch coverage of the Rust unit tests (all workspace crates 71.0%, lines 90.9%):
`src/vault.rs` 68%, `src/paths.rs` 59%, `src/auth.rs` 68%, `src/http.rs` 68%,
`src/api.rs` 82%, `src/reconcile.rs` 76%, and 56 of 60 branches in
`tansu-note-core`. `src/telemetry.rs` reads low only because its tests are in
`tests/`.

| Area | Mutants run | Caught | Missed | Unviable or timeout | Missed after new tests |
| --- | --- | --- | --- | --- | --- |
| `tansu-note-core` (whole crate) | 103 | 85 | 9 | 9 | 6 |
| `src/vault.rs` save, restore, create, rename, delete, pending repair, assets | 232 | 77 | 20 | 135 | 13 |
| `src/paths.rs` | 205 of 206 | 141 | 54 | 10 | see below |
| `src/auth.rs` and `src/http.rs` (origin, session, CSRF, rate limit) | 212 of 248 | 172 | 18 | 22 | see below |
| `web/ts/editor` block, format, frontmatter, tags, clipboard | 362 | 235 | 127 | 0 | 38 |

Mutants are scored against the unit tests that existed when each run started.
"Missed after" reruns the missed mutants of the gaps below against the new tests.
For `paths.rs` and `auth.rs`/`http.rs` the reruns of the fixed gaps all pass
except the equivalent cases listed below. About 30 of the 54 `paths.rs` survivors
are `|` to `^` on disjoint flag bits. The runs were stopped at the time limit, so the
unevaluated mutants are unmeasured.

Gaps found and covered by behavior tests:

- Vault: a settings mutation or image upload left `prepared` by a crash is retried and
  applied; an unreadable prepared asset reports the failure and stays prepared; a
  pending content mutation without a source hash fails startup instead of panicking;
  a create whose file already holds the candidate bytes completes; asset reads tell a
  missing asset from a failing lookup; restoring a conflict draft is recorded as
  `conflict-recovery`, not as a plain save.
- Paths: `.` components are dropped; a non-directory or symlinked vault root is
  refused by every write and remove; lookup failures other than a missing entry are
  reported; operations in a missing directory create nothing; atomic writes create a
  missing note but refuse a directory, a FIFO, or a symlink as the leaf.
- Auth and HTTP: an `https` or `ftp` origin is rejected in loopback development mode;
  expired and revoked sessions cannot lease and revocation reaches every lease; a
  registration ceremony is refused at finish when its session went stale or was
  revoked; origins with a path, userinfo, port 0, a bad host or an empty host are
  refused; constant-time comparison detects every differing byte; a full rate limiter
  evicts refilled clients before limited ones and never forgets a known client.
- Note core: an unterminated last line does not lend its line ending to an earlier
  copy of the same text; only a live note is live.
- Editor: block move planning and gap preservation, selection-wrapping format
  toggles, heading toggles, tag addition and reading, the frontmatter transaction
  guard (edits inside a closed block, creating frontmatter, reload rewrites), frontmatter
  end offsets, the format-selection command, stale `markSaved`, and clipboard table
  serialization.

Accepted survivors, with the reason each is not tested:

- Display text of the five `tansu-note-core` error types and the capacity hint in
  `edit.rs`: diagnostics and an allocation size, not behavior.
- Race-only branches in `vault.rs` (`is_unique_violation` guards, the re-reconcile at
  save, the `NotFound` guards in rename and create after a prior existence check) and
  the `||` of the rename result, which cannot be reached without a hook that changes
  the filesystem between two calls.
- Flag arithmetic in `paths.rs` where `|` becomes `^` on disjoint `O_*` bits, an
  `fd < 0` check that only a failing syscall reaches, and a dropped `O_DIRECTORY` that
  the `is_dir` check and the next `openat` already enforce.
- Defense-in-depth that is redundant by construction: the scheme and empty-authority
  checks in `split_origin` (the host validator and the scheme check in the caller reject
  the same inputs), the leading `||` in `read_vault_asset` and `write_vault_asset_new`
  (an absolute path always has a root component), redundant bounds guards in
  `format-ops.ts`, `blockSeparator`'s always-false `listItem` parameter, and
  `frontmatterEndOffset`'s unreachable `doc.lines === 0`. These are
  `dead-code-archaeology` leads: `blockSeparator` `listItem`, `allWrapped` in
  `format-ops.ts`, the `closingLine.newline` fallback in `tags.ts`, and the attribute
  stripping of `on*`, `style` and `srcdoc` in `clipboard.ts`, which the Markdown
  output cannot show.

Open and unmeasured:

- Triaged 2026-12-12 (`--file src/paths.rs --re
  'write_vault_asset_new|open_vault_file|openat_path|create_visible_parent'`
  gave 84 mutants with 40 missed after the new tests; `--file src/http.rs --re
  handle_auth_route_sync` gave 14 mutants with 6 missed; both `-- --lib`):
  `paths.rs` `|` to `^` on disjoint `O_*` bits is the identity, `&` mutants that
  keep `O_NOFOLLOW` are equivalent, temp-file `&` mutants are masked by unique
  names plus `O_EXCL`, the `openat_path` comparison and the
  `create_visible_parent` `NotFound` guard only alter error identity on
  transient-only paths, and `create_visible_parent` boolean mutants are
  redundant with `checked_visible_path`. Killed by new tests: symlinked-root
  asset reads and writes, non-`z-images` asset paths, existing-parent creation,
  empty-credential login options (401), and session-route matching. The
  enrollment `options`/`finish` and login `finish` arm deletions are covered by
  the browser suites; the handler header byte limit is unreachable because
  hyper's `max_buf_size` counts wire bytes, which strictly exceed the handler's
  name-plus-value sum.
- `tests/`, the browser end-to-end and acceptance suites, wiki-link and URL-card
  DOM glue, and scroll and reveal code in `codemirror-adapter.ts` (37 of 81 mutants in
  the session API survive) were not measured.
