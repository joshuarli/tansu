# Performance

The server owns durable vault state and search. Browser caches are disposable;
editor snapshots and recovery checkpoints are described in
[Architecture](architecture.md) and [Editor](editor.md). Benchmark targets and
the recorded result are below.

The vault calls the search service directly while holding its search mutex.
Rebuild clears and recreates only the derived index from canonical note
documents. On startup, the host compares the index with the catalog and
rebuilds it when needed, including after an interrupted rebuild.
Search schema version 4 stores field lengths, so a short note about a topic
ranks above a long note that mentions it. An index with an older version is
rebuilt from canonical notes when opened.

Run the focused benchmarks with `make bench`. Run the wider browser and sample
set with `make bench-full`. Both targets are defined in the root `Makefile` and run `perf-gate-ready` before measuring and
`perf-gate-ready -1` right after. If either check reports a busy host, the
target deletes the result files written during the run, prints `perf gate
deferred: host busy`, and exits 75. A deferred run is not a pass. The shared
recipe is `scripts/perf-gate.sh`. Fixed budget passes can miss smaller
regressions; compare interleaved baseline and candidate runs when evaluating a
change, and use separate profiling runs for resource attribution.

## Benchmark options

`bench/integrated-bench.mjs` takes `--name=value` options:

- `--workload=<names>` runs a comma-separated subset of `startup`, `editor`,
  `save`, `search`, `conflict`, `events`, `image`, `revision` and
  `large-note`; the default is `all`. Selected workloads always run in the
  canonical order, and an unknown name is an error. Workloads share one vault,
  so a subset sees less accumulated history than a full run; compare
  subset results only with subset results. `--check-budgets` applies only to
  the metrics a run produced.
- `--binary=<path>` benchmarks an existing server binary instead of building
  one. `--profile=release` builds and runs `target/release/tansu`; the
  default is `debug`.
- `--baseline-binary=<path>` switches to comparison mode. The script starts a
  fresh fixture and server for each side, runs `--pairs` (default 5) pairs, and
  alternates which side goes first in each pair so order bias cancels. Each
  session runs `--warmups` and `--runs` as usual. Budgets are not checked in
  this mode.

The comparison reports, per metric, the median of the per-session medians for
each side with its min-max range across sessions, the delta, and the ratio.
A metric is a `regression` or `improvement` only when the ratio is at least
1.1 in that direction and the two ranges do not overlap; anything else is
`within spread`. `--fail-on-regression=true` exits non-zero when any metric is
a regression. Comparison mode compares session medians only; per-run
percentiles stay in the result file. Build the baseline binary from the
baseline revision.

## Resource attribution and run context

Each session samples the server process tree and the browser process tree
(descendants of the benchmark process, minus the server) with `ps` at workload
boundaries, outside the timed regions:

- `serverCpuMs.total` is the server's CPU time (user plus system) for the whole
  session, including startup and index build. `<browser>.serverCpuMs.<workload>`
  and `<browser>.browserCpuMs.<workload>` are the CPU time spent while a
  workload ran, warmups included. `ps` reports CPU time in 10 ms steps on macOS
  and whole seconds on Linux; Linux runs read `/proc/<pid>/stat` instead for
  tick resolution. CPU of a process that exits during a workload is not
  counted, so a workload value is a lower bound.
- `serverRssBytes` is the server tree RSS at the end of the session.
  `<browser>.serverPeakRssBytes` and `<browser>.browserPeakRssBytes` are the
  maxima over the workload boundaries, not true peaks. Browser RSS sums every
  process in the tree and counts shared pages once per process. On macOS,
  WebKit helper processes are launched outside the benchmark's process tree,
  so the WebKit browser figures are partial.
- `chromium.jsHeapUsedBytes` is the page's used JavaScript heap at the end of
  the run, from the Chromium DevTools protocol.
- `serverIoReadBytes` and `serverIoWriteBytes` are the server tree's storage
  I/O from `/proc/<pid>/io`. They exist only on Linux; the context block says
  when they are unavailable.

The result file's `context` block and the printed context report the
prerequisites and inputs needed to compare two runs: git revision and whether
the working tree was dirty, rustc version when the script built the server,
host platform, CPU, memory and Node version, the options, and per session the
server binary path, size, SHA-256 and profile, a SHA-256 over the fixture vault
files (including the generated large note), the SHA-256 of the web build
manifest, browser versions and the 1-minute load average before and after.
Comparison mode refuses to report when sessions saw different fixtures. The
profile is `unspecified` for a binary passed with `--binary` or
`--baseline-binary` unless `--profile` names it. Treat a comparison across
different profiles, or with a load average near the CPU count, as a rough check.

The benchmark does not attribute allocations. The server has no allocation
counter in the benchmark build, and a counting allocator would change the
measured binary. Attribute allocations in a separate profiling run against the
same fixture: start the server as `bench/integrated-bench.mjs` does with a
fixture from `scripts/test-fixture.mjs`, drive the workload of interest, and
record it with an allocation profiler such as `heaptrack` on Linux or the
Instruments Allocations template (`xctrace`) on macOS. These tools are not
run by the repository's checks. Profile a release build, and record the profiler
output with the run context above.

## Recorded results

On 2026-10-14, the corrected search-to-painted benchmark measured the original
Rust path at 743.4 ms median and 769.2 ms p95. The optimized path measured
44.9 ms median and 51.7 ms p95. The earlier `chromium.search` result measured
the API request, not painted results. API p95 fell from 781 ms to 31.02 ms.
The idle-host `make bench` gate passed its 100 ms search-to-painted target.

On 2026-10-23, five interleaved pairs of release server binaries on macOS and
Chromium measured `searchPainted` at 46.5 ms median (46.2–47.1) with the inner
worker and 46.3 ms (46.2–46.5) with direct calls. Each side had one measured
run after two warmups per pair, and every run passed both load gates. The
end-to-end latency difference is within the observed spread. `/search` measured
1.16 ms median (1.07–1.69) and 1.01 ms (0.93–1.11), respectively; those ranges
overlap. Median server RSS fell from 59,146,240 bytes (56,918,016–61,227,008)
to 52,068,352 bytes (51,281,920–53,264,384). The release server binary fell
from 8,771,904 to 8,704,800 bytes.

On 2026-10-23, five baseline reloads with 96 cold wiki images and four
concurrent requests first requested a restored-viewport image in round 21 or 22.
Five reloads with visible-image priority requested one in round 1. This compares
request order, not full image-load time.
