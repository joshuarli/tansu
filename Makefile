NAME := tansu
DEV_DIR := $(CURDIR)/.dev
DEV_CONFIG_HOME ?= $(DEV_DIR)/config
DEV_DATA_HOME ?= $(DEV_DIR)/data
NOTES_DIR ?= $(CURDIR)/notes
NOTES_DEV_DIR := $(DEV_DIR)/notes
NOTES_CONFIG_HOME := $(NOTES_DEV_DIR)/config
NOTES_DATA_HOME := $(NOTES_DEV_DIR)/data
SQLITE_STATIC_DIR ?= $(CURDIR)/.work/sqlite-static
AUTH_DRILL_BIN ?= $(CURDIR)/.work/dist/x86_64-unknown-linux-musl/tansu
KACHE_BIN_DIR ?= $(patsubst %/,%,$(dir $(shell command -v kache)))
KACHE_CACHE_DIR ?=
KACHE_DOCKER_ARGS := $(if $(KACHE_BIN_DIR),-v "$(KACHE_BIN_DIR)/kache:/usr/local/bin/kache:ro" -v "$(KACHE_BIN_DIR)/kache-engine:/usr/local/bin/kache-engine:ro" -e RUSTC_WRAPPER=kache) $(if $(KACHE_CACHE_DIR),-v "$(KACHE_CACHE_DIR):/kache" -e KACHE_CACHE_DIR=/kache --tmpfs /kache-runtime -e KACHE_RUNTIME_DIR=/kache-runtime)

setup:
	pnpm install --frozen-lockfile

dev: setup
	TANSU_WEB_HMR=1 pnpm run build:dev
	$(MAKE) types-generated
	node scripts/dev-fixture.mjs "$(DEV_DIR)"
	$(MAKE) dev-serve

dev-serve:
	@node scripts/dev-hmr.mjs & \
	watcher=$$!; \
	trap 'kill -TERM "$$watcher" 2>/dev/null; wait "$$watcher" 2>/dev/null' EXIT INT TERM; \
	TANSU_WEB_HMR=1 TANSU_LOGS=pretty XDG_CONFIG_HOME="$(DEV_CONFIG_HOME)" XDG_DATA_HOME="$(DEV_DATA_HOME)" cargo run --bin $(NAME) -- --port 3000

notes: setup
	TANSU_WEB_HMR=1 pnpm run build:dev
	$(MAKE) types-generated
	@if [ ! -f "$(NOTES_CONFIG_HOME)/tansu/settings.sqlite3" ]; then \
		XDG_CONFIG_HOME="$(NOTES_CONFIG_HOME)" XDG_DATA_HOME="$(NOTES_DATA_HOME)" cargo run --quiet --bin $(NAME) -- config init --vault Notes "$(NOTES_DIR)"; \
	fi
	$(MAKE) dev-serve DEV_CONFIG_HOME="$(NOTES_CONFIG_HOME)" DEV_DATA_HOME="$(NOTES_DATA_HOME)"

dev-config: setup
	pnpm run build:dev
	node scripts/dev-fixture.mjs "$(DEV_DIR)"

check: setup
	pnpm run check

lint: lint-ts lint-rs

lint-ts: types-check
	pnpm run lint

lint-rs: web-build
	cargo clippy --workspace --all-targets --message-format=short --target x86_64-unknown-linux-musl -- \
		-D warnings \
		-A clippy::too_many_arguments \
		-A clippy::redundant_closure \
		-A clippy::collapsible_if \
		-A clippy::question_mark \
		-A clippy::type_complexity \
		-A clippy::needless_borrow

types: setup
	cargo run --quiet -p gen-api-types

types-check: setup
	cargo run --quiet -p gen-api-types -- --check

types-generated:
	cargo run --quiet -p gen-api-types

ts: types
	pnpm run build:dev
	pnpm run typecheck

test: types-check test-ts test-rs

# CI's Linux job: Rust check and tests for the supported musl target, in the
# tansu-rust-check image the workflow builds first.
test-ci: web-build
	docker run --rm --platform linux/amd64 $(KACHE_DOCKER_ARGS) -v "$(CURDIR):/work" -v "$(CURDIR)/.work/tmp/cargo-target:/target" \
	  -e CARGO_TARGET_DIR=/target -w /work tansu-rust-check \
	  sh -c 'cargo check --locked --workspace --target x86_64-unknown-linux-musl && cargo test --locked --workspace --target x86_64-unknown-linux-musl'

# CI's Linux job: the debug server binaries the end-to-end tests and the sync
# simulation run, built in the tansu-rust-check image.
build-e2e-server:
	docker run --rm --platform linux/amd64 $(KACHE_DOCKER_ARGS) -v "$(CURDIR):/work" -v "$(CURDIR)/.work/tmp/cargo-target:/target" \
	  -e CARGO_TARGET_DIR=/target -w /work tansu-rust-check \
	  sh -c 'cargo build --locked --bin tansu --target x86_64-unknown-linux-musl && cargo build --locked --bin tansu --features failure-points --target x86_64-unknown-linux-musl --target-dir /target/sync'

test-ts: setup
	pnpm run test

web-build: setup
	pnpm run build

test-e2e-chromium: setup
	pnpm run test:e2e:chromium

test-e2e-webkit: setup
	pnpm run test:e2e:webkit

update-e2e-baselines-linux: setup build-linux-musl-x86_64
	mkdir -p "$(CURDIR)/.work/tmp/linux-e2e-node_modules"
	docker build --platform linux/amd64 --build-arg NODE_VERSION="$$(cat .node-version)" --build-arg PNPM_VERSION="$$(jaq --from json -r '.packageManager | split("@")[1]' package.json)" -f docker/linux-e2e-baselines.Dockerfile --tag tansu-linux-e2e-baselines .
	docker run --rm --platform linux/amd64 \
		--volume "$(CURDIR):/work" \
		--volume "$(CURDIR)/.work/tmp/linux-e2e-node_modules:/work/node_modules" \
		--workdir /work \
		--env TANSU_E2E_SERVER_BINARY=/work/.work/dist/x86_64-unknown-linux-musl/tansu \
		--env TMPDIR=/work/.work/tmp \
		tansu-linux-e2e-baselines \
		sh -c 'set -eu; pnpm install --frozen-lockfile; for browser in chromium webkit; do TANSU_UPDATE_BASELINES=1 TANSU_E2E_BROWSER=$$browser pnpm run test:browser -t baselines; TANSU_E2E_BROWSER=$$browser pnpm run test:browser -t baselines; done'

loupe: setup
	mkdir -p "$(CURDIR)/.work/tmp"
	TMPDIR="$(CURDIR)/.work/tmp" pnpm run loupe:dist
	@if [ "$$(uname -s)" = "Darwin" ] && [ -d "/Applications/Helium.app" ]; then open -a "/Applications/Helium.app" "chrome://extensions"; fi
	@echo "Load unpacked in your Chromium browser:"
	@echo "  $(CURDIR)/dist/extension-loupe"

test-loupe-browser: setup
	mkdir -p "$(CURDIR)/.work/tmp"
	TMPDIR="$(CURDIR)/.work/tmp" pnpm run loupe:browser

test-rs: web-build
	cargo test -q --workspace

test-sqlite-static: web-build
	mkdir -p "$(CURDIR)/.work/tmp"
	TMPDIR="$(CURDIR)/.work/tmp" scripts/build-sqlite-static.sh "$(SQLITE_STATIC_DIR)"
	TMPDIR="$(CURDIR)/.work/tmp" CARGO_TARGET_DIR="$(CURDIR)/.work/target-sqlite-static" SQLITE3_STATIC=1 SQLITE3_LIB_DIR="$(SQLITE_STATIC_DIR)/lib" SQLITE3_INCLUDE_DIR="$(SQLITE_STATIC_DIR)/include" LIBSQLITE3_SYS_USE_PKG_CONFIG=0 cargo test --locked --lib auth::tests

# TANSU_SYNC_SEEDS=FIRST-LAST selects the seeds.
test-sync: web-build
	mkdir -p "$(CURDIR)/.work/tmp"
	cargo build --locked --bin tansu --features failure-points --target-dir "$(CURDIR)/.work/target-sync"
	TMPDIR="$(CURDIR)/.work/tmp" TANSU_SYNC_SERVER_BINARY="$(CURDIR)/.work/target-sync/debug/tansu" pnpm run test:sync

test-sync-model: setup
	TANSU_SYNC_MODEL=full pnpm exec vitest run web/ts/sync/model.test.ts

test-formal:
	cd formal && lake build --wfail

auth-recovery-drill:
	mkdir -p "$(CURDIR)/.work/tmp"
	TMPDIR="$(CURDIR)/.work/tmp" scripts/auth-recovery-drill.sh "$(AUTH_DRILL_BIN)"

ACCEPTANCE_BROWSER ?= chromium
ACCEPTANCE_DEFAULT_SERVER_BINARY := $(if $(CARGO_TARGET_DIR),$(CARGO_TARGET_DIR),target)/debug/$(NAME)

test-acceptance: setup
	@rev="$$(git rev-parse HEAD)$$(git diff --quiet HEAD -- || echo -dirty)"; \
	echo "acceptance suite revision: $$rev"; \
	echo "acceptance server binary: $(abspath $(if $(strip $(ACCEPTANCE_SERVER_BINARY)),$(ACCEPTANCE_SERVER_BINARY),$(ACCEPTANCE_DEFAULT_SERVER_BINARY)))"; \
	TANSU_E2E_SERVER_BINARY="$(ACCEPTANCE_SERVER_BINARY)" TANSU_E2E_BROWSER=$(ACCEPTANCE_BROWSER) pnpm run test:acceptance && \
	echo "acceptance suite passed at revision: $$rev"

build-linux-musl-docker: setup
	mkdir -p "$(CURDIR)/.work/tmp" "$(CURDIR)/.work/dist/$${TARGET:-x86_64-unknown-linux-musl}"
	TMPDIR="$(CURDIR)/.work/tmp" pnpm run build
	TMPDIR="$(CURDIR)/.work/tmp" docker build --platform $${PLATFORM:-linux/amd64} -f docker/linux-musl.Dockerfile --build-arg TARGET=$${TARGET:-x86_64-unknown-linux-musl} --build-arg CARGO_PROFILE=$${CARGO_PROFILE:-release} --output type=local,dest="$(CURDIR)/.work/dist/$${TARGET:-x86_64-unknown-linux-musl}" .

build-linux-musl-x86_64:
	$(MAKE) build-linux-musl-docker TARGET=x86_64-unknown-linux-musl PLATFORM=linux/amd64

IAC_ROOT ?= $(CURDIR)/../iac

release: export TANSU_RELEASE = $(shell git rev-parse HEAD | cut -c1-12)
release: build-linux-musl-x86_64
	@test -z "$$(git status --porcelain --untracked-files=no)" || { echo 'release packages a committed tree; commit first' >&2; exit 1; }
	rm -rf "$(CURDIR)/.work/release"
	mkdir -p "$(CURDIR)/.work/release/tree"
	cp "$(CURDIR)/.work/dist/x86_64-unknown-linux-musl/tansu" deploy/http-redirect.py "$(CURDIR)/.work/release/tree/"
	chmod 0755 "$(CURDIR)/.work/release/tree/tansu"
	chmod 0644 "$(CURDIR)/.work/release/tree/http-redirect.py"
	for workload in tansu tansu-dev; do \
	  "$(IAC_ROOT)/bin/iac" package "$$workload" --tree "$(CURDIR)/.work/release/tree" --out "$(CURDIR)/.work/release/$$workload" --revision "$$(git rev-parse HEAD)" --executable tansu || exit 1; \
	done

build-linux-musl-aarch64:
	$(MAKE) build-linux-musl-docker TARGET=aarch64-unknown-linux-musl PLATFORM=linux/amd64

PERF_GATE_BEFORE := scripts/perf-gate.sh before
PERF_GATE_AFTER := scripts/perf-gate.sh after

bench: setup
	mkdir -p "$(CURDIR)/.work/tmp"
	$(PERF_GATE_BEFORE)
	TMPDIR="$(CURDIR)/.work/tmp" node bench/integrated-bench.mjs --browser=chromium --warmups=2 --runs=5
	$(PERF_GATE_AFTER)

bench-full: setup
	mkdir -p "$(CURDIR)/.work/tmp"
	$(PERF_GATE_BEFORE)
	TMPDIR="$(CURDIR)/.work/tmp" node bench/integrated-bench.mjs --browser=chromium,webkit --warmups=5 --runs=20
	TMPDIR="$(CURDIR)/.work/tmp" node bench/integrated-bench.mjs --profile=release --browser=chromium,webkit --workload=startup,editor,save,search --notes=21000 --warmups=5 --runs=20
	$(PERF_GATE_AFTER)

.PHONY: auth-recovery-drill bench bench-full build-e2e-server build-linux-musl-aarch64 build-linux-musl-docker build-linux-musl-x86_64 dev dev-config dev-serve check lint loupe notes setup test-loupe-browser types types-check types-generated ts test test-ci test-e2e-chromium test-e2e-webkit update-e2e-baselines-linux test-formal test-rs test-sqlite-static test-sync test-sync-model test-acceptance web-build publish-mynpm

# Publish the TS dependency closure to our private npm registry as well.
STUFF ?= stuff
publish-mynpm:
	$(STUFF) publish npm --lockfile pnpm-lock.yaml --project tansu

.PHONY: clean
clean:
	@for artifact in ./target ./dist; do \
	  if test -L "$$artifact" || { test -e "$$artifact" && ! test -d "$$artifact"; }; then \
	    printf '%s\n' "make clean: $$artifact must be a local build directory" >&2; exit 1; \
	  fi; \
	done
	rm -rf -- ./target ./dist
