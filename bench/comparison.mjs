export const WORKLOADS = [
  "startup",
  "editor",
  "save",
  "search",
  "conflict",
  "events",
  "image",
  "revision",
  "large-note",
];

export const MIN_EFFECT_RATIO = 1.1;

export function selectWorkloads(value) {
  if (value === undefined || value === "all") return [...WORKLOADS];
  const names = value.split(",").filter(Boolean);
  const unknown = names.filter((name) => !WORKLOADS.includes(name));
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(`unknown workload: ${unknown.join(",") || value}; choose from ${WORKLOADS.join(", ")}, all`);
  }
  return WORKLOADS.filter((name) => names.includes(name));
}

export function pairOrder(index) {
  return index % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"];
}

export function median(values) {
  if (values.length === 0) throw new Error("median of no values");
  const sorted = [...values].toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function compareSessions(baselineSummaries, candidateSummaries, minRatio = MIN_EFFECT_RATIO) {
  const comparison = {};
  for (const metric of Object.keys(baselineSummaries[0] ?? {})) {
    const baseline = sideStats(baselineSummaries, metric);
    const candidate = sideStats(candidateSummaries, metric);
    if (baseline === undefined || candidate === undefined) continue;
    comparison[metric] = {
      baseline,
      candidate,
      delta: round(candidate.median - baseline.median),
      ratio: ratio(candidate.median, baseline.median),
      verdict: verdict(baseline, candidate, minRatio),
    };
  }
  return comparison;
}

function sideStats(summaries, metric) {
  const values = summaries.flatMap((summary) => summary[metric] === undefined ? [] : [summary[metric].medianMs]);
  if (values.length !== summaries.length || values.length === 0) return undefined;
  return {
    median: round(median(values)),
    min: round(Math.min(...values)),
    max: round(Math.max(...values)),
    samples: values.length,
  };
}

function verdict(baseline, candidate, minRatio) {
  const effect = ratio(candidate.median, baseline.median);
  if (effect >= minRatio && candidate.min > baseline.max) return "regression";
  if (effect <= 1 / minRatio && candidate.max < baseline.min) return "improvement";
  return "within spread";
}

function ratio(candidate, baseline) {
  if (baseline === 0) return candidate === 0 ? 1 : Number.POSITIVE_INFINITY;
  return round(candidate / baseline);
}

function round(value) {
  return Math.round(value * 100) / 100;
}

export function formatComparison(comparison) {
  const lines = [];
  for (const [metric, item] of Object.entries(comparison)) {
    const unit = metric.endsWith("Bytes") ? "bytes" : "ms";
    lines.push(
      [
        metric,
        `baseline=${item.baseline.median} (${item.baseline.min}-${item.baseline.max}) ${unit}`,
        `candidate=${item.candidate.median} (${item.candidate.min}-${item.candidate.max}) ${unit}`,
        `delta=${item.delta}`,
        `ratio=${item.ratio}`,
        item.verdict,
      ].join(" "),
    );
  }
  return lines.join("\n");
}
