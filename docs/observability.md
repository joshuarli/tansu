# Observability

Tansu reports what it does to [Stats](https://github.com/joshuarli/stats): the server
for itself, and the server on behalf of every browser that runs the web app. Reports hold
names from closed lists and numbers. [Security](security.md#reports-to-stats) says what
they never hold. Local debugging uses the separate [log stream](logging.md).

The server uses the Rust Stats producer 0.4.0. The receiver must accept
batch producer metadata and event delivery counters before rollout. Each
valid version 00 `traceparent` starts a new server span under the incoming
parent. The server passes the sampling bit to the producer for its local
decision. Browser reports carry their own trace and span IDs.

## Read the daily report

```sh
node scripts/dogfood-report.mjs
node scripts/dogfood-report.mjs 168
```

The argument is a number of hours, 24 by default. Stats keeps seven days. The report
compares the measurements with these targets, then lists failures by release and browser,
the slowest moments, searches that were given up, and how much was not delivered:

| Measurement | Target |
| --- | --- |
| Last keystroke until search results are painted, p95 | below 100 ms |
| Choosing a note until it is painted, p95 | below 100 ms |
| Change until the server has it, while online, p95 | below 2 s |
| Errors that nothing caught | 0 |
| Changes that the server refused, or that stalled while online | 0 |
| First letter until the right note is opened, median | none yet; measure first |

"No data" is not a met target. Backup age is not in Stats: `iac status tansu` shows it.

An uncaught error is reported as four numbers, because its message can quote a note. To
find the source line, check out the release, build it, and pass the numbers that the
report prints:

```sh
TANSU_RELEASE=0123456789ab pnpm run build
node scripts/locate-error.mjs 0123456789ab ASSET LINE COLUMN
```

For other questions, use `statsctl observe application --service tansu --by operation`.
Its `--by host` groups browsers by kind, such as `web-webkit-phone`.

## What the browser measures

`BrowserOperation`, `BrowserErrorCode`, and `BrowserMeasure` in
`crates/tansu-api-types/src/telemetry.rs` are the complete lists. The server adds
`web.telemetry` itself.

| Operation | Meaning |
| --- | --- |
| `web.start` | Page load until the app is painted |
| `web.search`, `web.note.open` | An action until its result is painted. Skipped if the page was hidden meanwhile |
| `web.hunt` | One attempt to find a note. `cancelled` when no note was opened |
| `web.sync` | A change until the server has it |
| `web.sync.waiting` | Every five minutes, the oldest change that still waits. It fails after a minute online |
| `web.sync.conflict`, `web.sync.refused` | A change that became a conflict draft, or that the server will not take |
| `web.reconnect` | How long the browser was offline |
| `web.interaction`, `web.long_task` | The page took 200 ms or longer to respond. WebKit reports no long tasks |
| `web.checkpoint` | A draft write that failed or took 100 ms or longer |
| `web.request` | An API request that was answered, in the same trace as the server's own event |
| `web.photo`, `web.storage` | A photo until it is a note; browser storage used, or a failure to use it |
| `web.action`, `web.error` | An error the app showed, and one that nothing caught |
| `web.telemetry` | Always a failure: `lost` measurements never arrived |

A name that ends in `.offline` is the same measurement without the server, kept apart so
that it does not change the online figures.

## How a measurement travels

1. `measure()` in `web/ts/telemetry/measure.ts` hands it to the reporter and returns.
   It does nothing in a build without a release, such as `make dev`.
2. The reporter keeps at most 60 measurements of one operation a minute, and stores
   up to 500 in IndexedDB while the server cannot be reached. It counts the rest as lost.
3. The browser posts up to 64 at a time to [the server](api.md#browser-measurements), with
   the release that measured them. A page from the service worker can be older than the server.
4. The server checks every field, converts ages to its own clock, and queues the events for
   Stats. A full queue asks the browser to retry. Events older than six days count as lost,
   because Stats refuses them.

Neither the editor nor the sync engine waits for any of this.

The server itself reports each API request, imports, and every six hours the size of the
stored data (`storage.measure`) and the state of each source (`source.check`).
