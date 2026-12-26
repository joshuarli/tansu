# Tansu

Tansu is a local Markdown note app.
Commands: frontend build `pnpm run build`, fixture app `make dev`, check `pnpm run check`, unit tests `pnpm run test`, browser e2e `make test-e2e-chromium` and `make test-e2e-webkit`.

The roadmap, [docs/roadmap.md](docs/roadmap.md), holds current and future work.

## Invariants

- Each tenant belongs to one person. Tansu has no sharing, teams, or multi-member tenants.
- `noteId` is durable identity. `path` is mutable metadata.
- Every accepted content-changing write has a full recoverable snapshot. A stale save merges only when its request asks for it and the two edits do not touch the same text. Every other stale save preserves canonical content and creates a conflict draft.
- Search is derived state. Indexing failures cannot reject accepted writes.
- External file changes import at startup and at per-note write boundaries; there is no watcher. Search and SSE freshness never roll back accepted writes.
- V1 frontmatter support is tags-only. Markdown files contain no hidden Tansu IDs.
- Assets are tenant-scoped content-addressed blobs. `z-images/` files in a vault are materialized mirrors.
- Per-vault mutations stay serialized unless a tested design change says otherwise.
- Markdown editor behavior stays inside `web/ts/editor/`. Update `docs/editor.md` when editor invariants or extension behavior change.
- Broad dependencies require documentation updates.

## Tooling

- Node runs project scripts. pnpm owns JavaScript packages and tasks. `package.json` and `pnpm-lock.yaml` are the only JavaScript manifest and lockfile.
- `tsrs` owns type checking. Oxlint's `tsrs-lint` backend owns type-aware linting. Vitest owns tests. Vite builds the web app.
- Do not reintroduce Deno, React, SolidStart, Vite+, Jest, ESLint, the npm CLI, Yarn, Bun, or another lockfile.

## Topics

- Architecture and API: [architecture](docs/architecture.md), [API](docs/api.md)
- Vault configuration and migration: [configuration](docs/configuration.md), [migration](docs/migration.md)
- Development and testing: [development](docs/development.md), [testing](docs/testing.md), [fixtures](docs/fixtures.md)
- Browser support and performance: [browser support](docs/browser-support.md), [performance](docs/performance.md)
- Editor behavior: [editor](docs/editor.md)
- Loupe browser extension: [Loupe](docs/loupe.md)
- Security and deployment: [security](docs/security.md), [deployment](docs/deployment.md)
- Logging: [logging](docs/logging.md)
- Measurements, targets and the daily report: [observability](docs/observability.md)
- Product scope: [product scope](docs/product-backlog.md)

## Verification

- `make test`: TypeScript unit and Rust workspace tests; cold 701.79s, warm 71.71s (busy host).
- `make lint`: generated types, TypeScript lint, and `cargo check` for x86_64 Linux musl; cold 718.42s (busy host).
- `make test-e2e-chromium` / `make test-e2e-webkit`: browser integration; use one worker.
- Client API, MCP and `tansu client`, end to end: `tests/client_api.rs`; import rules: `src/vault/ingest.rs` tests.
- CLI flags, help, usage and settings or auth runtime error exits: `tests/cli_help.rs`; serving startup failures: none.
- HTTP API and JSON wire formats: `src/api.rs` route tests; authentication and origin: `src/http.rs` tests.
- Markdown, note identity, snapshots and conflicts: `src/vault.rs` tests; file and asset paths: `src/paths.rs` tests.
- Sync engine: `web/ts/sync/` tests; against a crashing server: `make test-sync`; large model scenarios: `make test-sync-model`.
- Merge of concurrent edits: `crates/tansu-note-core/src/merge.rs` tests and the Lean proof (`make test-formal`).
- Search query and indexing: `crates/tansu-search/src/search.rs` tests; index failure isolation: `src/vault.rs` tests.
- Editor behavior: `web/ts/editor/tests/`; Loupe reader: `extension-loupe/test/` and `make test-loupe-browser`; saving from the browser: `joshuarli/extensions`.
- Configuration and history formats: `src/config.rs` and `src/history.rs` tests; complete format compatibility: none.
- Telemetry and what it may never contain: `tests/telemetry.rs` and `web/ts/telemetry/` tests.
- Performance: `make bench` runs the integrated Chromium workload with warmups and five runs.
- Components: application and integration tests (`src/`, `tests/`); shared crates (`crates/`); editor (`web/ts/editor/` excluding vendor); web application (`web/ts/app/`, `app.ts` and its test); other web UI and e2e; Loupe; scripts, bench, deployment, containers and build configuration.
- Vendored: Atomic Editor, https://github.com/kenforthewin/atomic-editor at `b6ed65f01bde4510031bc7a495520bc1a7688c66`; jSquash WebP, https://github.com/jamsinclair/jSquash, reference 1.5.0 (original import revision unknown); Tantivy, https://github.com/quickwit-oss/tantivy, 0.27.0. See each `UPSTREAM.md`.
