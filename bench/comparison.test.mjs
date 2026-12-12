import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { compareSessions, formatComparison, median, pairOrder, selectWorkloads, WORKLOADS } from "./comparison.mjs";

function sessions(metric, values) {
  return values.map((value) => ({ [metric]: { medianMs: value, p95Ms: value } }));
}

describe("workload selection", () => {
  it("selects every workload by default and keeps canonical order", () => {
    assert.deepEqual(selectWorkloads(undefined), WORKLOADS);
    assert.deepEqual(selectWorkloads("all"), WORKLOADS);
    assert.deepEqual(selectWorkloads("search,startup"), ["startup", "search"]);
  });

  it("rejects unknown and empty selections", () => {
    assert.throws(() => selectWorkloads("search,typing"), /unknown workload: typing/);
    assert.throws(() => selectWorkloads(","), /unknown workload/);
  });
});

describe("interleaved comparison", () => {
  it("alternates which side runs first so order bias cancels", () => {
    assert.deepEqual(pairOrder(0), ["baseline", "candidate"]);
    assert.deepEqual(pairOrder(1), ["candidate", "baseline"]);
    assert.deepEqual(pairOrder(2), ["baseline", "candidate"]);
  });

  it("computes the median of even and odd sample counts", () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
  });

  it("flags a slowdown whose range clears the baseline range and 10%", () => {
    const result = compareSessions(sessions("m", [10, 11, 10.5]), sessions("m", [20, 21, 22]));
    assert.equal(result.m.verdict, "regression");
    assert.equal(result.m.baseline.median, 10.5);
    assert.equal(result.m.candidate.median, 21);
    assert.equal(result.m.delta, 10.5);
    assert.equal(result.m.ratio, 2);
  });

  it("flags a speedup whose range clears the baseline range and 10%", () => {
    const result = compareSessions(sessions("m", [20, 21, 22]), sessions("m", [10, 11, 10.5]));
    assert.equal(result.m.verdict, "improvement");
  });

  it("reports overlapping ranges as within spread even when the medians differ by more than 10%", () => {
    const result = compareSessions(sessions("m", [10, 20, 12]), sessions("m", [15, 25, 14]));
    assert.ok(result.m.ratio >= 1.1);
    assert.equal(result.m.verdict, "within spread");
  });

  it("reports a clear but sub-10% difference as within spread", () => {
    const result = compareSessions(sessions("m", [100, 100.1, 100.2]), sessions("m", [105, 105.1, 105.2]));
    assert.equal(result.m.verdict, "within spread");
  });

  it("skips metrics that are missing from either side", () => {
    const baseline = [{ a: { medianMs: 1 }, b: { medianMs: 1 } }];
    const candidate = [{ a: { medianMs: 1 } }];
    assert.deepEqual(Object.keys(compareSessions(baseline, candidate)), ["a"]);
  });

  it("formats one line per metric with units", () => {
    const text = formatComparison(compareSessions(sessions("serverRssBytes", [100]), sessions("serverRssBytes", [300])));
    assert.match(text, /^serverRssBytes baseline=100 \(100-100\) bytes candidate=300 \(300-300\) bytes delta=200 ratio=3 regression$/);
  });
});
