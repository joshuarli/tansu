import { describe, expect, it } from "vitest";

import { hazyWords, roundsSummary, statistics } from "./clue-metrics.mjs";

describe("clue metrics", () => {
  const filler = Array.from({ length: 20 }, (_, index) => [`f${index}.md`, `the filler${index}`]);
  const notes = statistics(
    new Map([
      ["roast.md", "the coffee roast from brazil"],
      ["farm.md", "the coffee farm in brazil"],
      ["tea.md", "the oolong tea"],
      ...filler,
    ]),
  );

  it("a hazy query keeps the commoner half of the distinctive words", () => {
    expect(hazyWords("the coffee roast", notes)).toStrictEqual(["coffee"]);
    expect(hazyWords("unheard words", notes)).toStrictEqual(["unheard", "words"]);
  });

  it("notes that share rare words are alike", () => {
    expect(notes.likeness("roast.md", "farm.md")).toBeGreaterThan(0.2);
    expect(notes.likeness("roast.md", "tea.md")).toBe(0);
  });

  it("a hunt that fails counts one round more than the limit", () => {
    expect(roundsSummary([1, 2, null], 6)).toStrictEqual({
      hunts: 3,
      round1: 1 / 3,
      round2: 2 / 3,
      round3: 2 / 3,
      found: 2 / 3,
      meanRounds: 10 / 3,
    });
  });
});
