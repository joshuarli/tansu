import { describe, expect, it } from "vitest";

import { dogfoodReport } from "./dogfood-report.mjs";

const NOW = 1_800_000_000_000;

function event(operation, durationMs, change = {}) {
  return { operation, outcome: "ok", durationMs, atMs: NOW - 1_800_000, release: "0123456789ab", host: "web-webkit-phone", work: {}, ...change };
}

describe("the dogfood report", () => {
  it("compares each target with the 95th percentile of what succeeded", () => {
    const searches = Array.from({ length: 20 }, (_, index) => event("web.search", index === 19 ? 900 : 40));
    const text = dogfoodReport([
      ...searches,
      event("web.search", 5000, { outcome: "failed", error: { code: "api.refused" } }),
      event("web.note.open", 140),
    ], { nowMs: NOW });
    expect(text).toMatch(/met +p95 Search until results are painted: 40 ms/);
    expect(text).toMatch(/MISSED +p95 Opening a note: 140 ms/);
    expect(text).toMatch(/no data +p95 Change until the server has it/);
    expect(text).toContain("1  web.search  api.refused  0123456789ab  web-webkit-phone");
    expect(text).toContain("newest event 0.5 hours ago");
  });

  it("never calls silence from the browsers a met target", () => {
    const text = dogfoodReport([event("http.health", 1)], { nowMs: NOW });
    expect(text).not.toMatch(/^ {2}met/m);
    expect(text).toContain("nothing from any browser");
  });

  it("shows where an error came from, what was lost and what was given up", () => {
    const text = dogfoodReport([
      event("web.error", 0, { outcome: "failed", error: { code: "client.type_error" }, work: { asset: 7, line: 2, column: 30 } }),
      event("web.telemetry", 0, { outcome: "failed", error: { code: "telemetry.lost" }, work: { lost: 12 } }),
      event("web.hunt", 9000, { work: { rank: 1 } }),
      event("web.hunt", 9000, { work: { rank: 7 } }),
      event("web.hunt", 9000, { outcome: "cancelled" }),
    ], { nowMs: NOW, isComplete: false });
    expect(text).toMatch(/MISSED +Errors that nothing caught: 1/);
    expect(text).toContain("0123456789ab 7 2 30  (1)");
    expect(text).toContain("12 browser measurements lost");
    expect(text).toContain("2 found, 1 of them not among the first three; 1 given up");
    expect(text).toContain("use a shorter window");
  });
});
