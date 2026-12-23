import { describe, expect, it } from "vitest";

import { firstAttempt, parseHunts, rankOf, summarize } from "./search-metrics.mjs";

describe("search metrics", () => {
  it("a journal hunt is judged by the first thing typed, not the query that worked", () => {
    expect(firstAttempt(["fi", "fish", "salmon"])).toBe("fish");
    expect(firstAttempt(["sal", "salmon"])).toBe("salmon");
    expect(firstAttempt(["salmon", "sal"])).toBe("salmon");
  });

  it("hunts come from journal exports or simulated query and target pairs", () => {
    const journal = { queries: [{ query: "salmon", atMs: 1, shown: [] }], opened: { noteId: "n1", atMs: 2 } };
    const text = [journal, { ...journal, opened: null }, { query: "that fish", target: "fish.md" }]
      .map((hunt) => JSON.stringify(hunt))
      .join("\n");
    expect(parseHunts(text)).toStrictEqual([
      { query: "salmon", target: { noteId: "n1" } },
      { query: "that fish", target: { path: "fish.md" } },
    ]);
    expect(() => parseHunts('{"query":"no target"}')).toThrow("hunt 1");
  });

  it("ranks start at one and a missing note scores nothing", () => {
    const hits = [
      { identity: { kind: "canonical", noteId: "a" }, path: "a.md" },
      { identity: { kind: "canonical", noteId: "b" }, path: "b.md" },
    ];
    expect(rankOf(hits, { path: "b.md" })).toBe(2);
    expect(rankOf(hits, { noteId: "a" })).toBe(1);
    expect(rankOf(hits, { noteId: "c" })).toBeNull();
    expect(summarize([1, 2, null, 7], [4, 1, 3, 2])).toStrictEqual({
      hunts: 4,
      mrr: (1 + 1 / 2 + 1 / 7) / 4,
      recallAt1: 0.25,
      recallAt5: 0.5,
      recallAt10: 0.75,
      p50Ms: 3,
      p95Ms: 4,
    });
  });
});
