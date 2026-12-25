import { resolve } from "node:path";

const HOUR_MS = 3_600_000;
const PAGE = 5000;
const MAX_PAGES = 10;
const REQUEST_TIMEOUT_MS = 30_000;
const SLOWEST = 5;

const TARGETS = [
  { name: "Search until results are painted", operation: "web.search", share: 0.95, below: 100 },
  { name: "Opening a note", operation: "web.note.open", share: 0.95, below: 100 },
  { name: "Change until the server has it, online", operation: "web.sync", share: 0.95, below: 2000 },
  { name: "Finding a note, from first letter to opened", operation: "web.hunt", share: 0.5, below: null },
];
const NEVER = [
  { name: "Errors that nothing caught", operation: "web.error" },
  { name: "Changes that the server refused", operation: "web.sync.refused" },
  { name: "Changes stalled while online", operation: "web.sync.waiting" },
];

/** Compares what Stats received with the targets, and lists what needs a look. */
export function dogfoodReport(events, { nowMs, isComplete = true }) {
  const of = (operation, outcome) => events.filter((event) => event.operation === operation && (outcome === undefined || event.outcome === outcome));
  const isWeb = events.some(({ operation }) => operation.startsWith("web."));
  const lines = ["Targets"];
  for (const { name, operation, share, below } of TARGETS) {
    const durations = of(operation, "ok").map(({ durationMs }) => durationMs);
    const measured = durations.length === 0 ? null : quantile(durations, share);
    const label = `${share === 0.5 ? "median" : "p95"} ${name}`;
    if (measured === null) lines.push(`  no data  ${label}`);
    else if (below === null) lines.push(`  measured ${label}: ${milliseconds(measured)} (${durations.length})`);
    else lines.push(`  ${measured < below ? "met     " : "MISSED  "} ${label}: ${milliseconds(measured)}, target below ${milliseconds(below)} (${durations.length})`);
  }
  for (const { name, operation } of NEVER) {
    const count = of(operation, "failed").length;
    lines.push(isWeb ? `  ${count === 0 ? "met     " : "MISSED  "} ${name}: ${count}` : `  no data  ${name}`);
  }

  lines.push("", "Failures");
  const failures = tally(events.filter(({ outcome }) => outcome !== "ok" && outcome !== "cancelled"), ({ operation, error, release, host }) =>
    [operation, error?.code ?? "no code", release, host ?? "no host"].join("  "));
  lines.push(...failures.length === 0 ? ["  none"] : failures.map(([what, count]) => `  ${count}  ${what}`));

  const places = tally(events.filter(({ work }) => work?.asset !== undefined), ({ release, work }) =>
    `${release} ${work.asset} ${work.line} ${work.column}`);
  if (places.length > 0) lines.push("", "Where they are: node scripts/locate-error.mjs", ...places.map(([place, count]) => `  ${place}  (${count})`));

  lines.push("", "Slowest moments");
  const slowest = [...of("web.interaction"), ...of("web.long_task")]
    .toSorted((left, right) => right.durationMs - left.durationMs).slice(0, SLOWEST);
  lines.push(...slowest.length === 0 ? ["  none over 200 ms"] : slowest.map(({ atMs, operation, durationMs, release, host }) =>
    `  ${milliseconds(durationMs)}  ${operation}  ${new Date(atMs).toISOString()}  ${release}  ${host}`));

  const found = of("web.hunt", "ok");
  const abandoned = of("web.hunt", "cancelled");
  const beyond = found.filter(({ work }) => work.rank === undefined || work.rank > 3).length;
  lines.push("", "Recall", `  ${found.length} found, ${beyond} of them not among the first three; ${abandoned.length} given up`);

  lines.push("", "Delivery");
  let newest = 0;
  let lost = 0;
  for (const { operation, atMs, work } of events) {
    newest = Math.max(newest, atMs);
    if (operation === "web.telemetry") lost += work.lost;
  }
  lines.push(
    newest === 0 ? "  Stats has no events" : `  newest event ${((nowMs - newest) / HOUR_MS).toFixed(1)} hours ago`,
    `  ${lost} browser measurements lost`,
  );
  if (!isWeb) lines.push("  nothing from any browser");
  if (!isComplete) lines.push(`  only the first ${events.length} events were read; use a shorter window`);
  lines.push("", "Backups are not in Stats: run iac status tansu.");
  return lines.join("\n");
}

/** The nearest-rank quantile, which is always a value that occurred. */
function quantile(values, share) {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)];
}

function tally(events, keyOf) {
  const counts = new Map();
  for (const event of events) counts.set(keyOf(event), (counts.get(keyOf(event)) ?? 0) + 1);
  return [...counts].toSorted((left, right) => right[1] - left[1]);
}

function milliseconds(value) {
  return value < 10_000 ? `${value} ms` : `${(value / 1000).toFixed(1)} s`;
}

async function readEvents(origin, service, fromMs, toMs) {
  const events = new Map();
  let from = fromMs;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await fetch(`${origin}/api/observe/${service}/external?from=${from}&to=${toMs}&limit=${PAGE}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Stats answered ${response.status}`);
    const { events: received } = await response.json();
    for (const { eventId, event } of received) events.set(eventId, event);
    if (received.length < PAGE) return { events: [...events.values()], isComplete: true };
    from = Math.max(...received.map(({ event }) => event.atMs));
  }
  return { events: [...events.values()], isComplete: false };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  const hours = Number(process.argv[2] ?? 24);
  if (!(hours > 0 && hours <= 168)) {
    console.error("usage: node scripts/dogfood-report.mjs [HOURS, at most 168]");
    process.exit(2);
  }
  const nowMs = Date.now();
  const origin = process.env.STATS_URL ?? "https://stats.17166969.xyz";
  const { events, isComplete } = await readEvents(origin, "tansu", nowMs - hours * HOUR_MS, nowMs);
  console.log(dogfoodReport(events, { nowMs, isComplete }));
}
