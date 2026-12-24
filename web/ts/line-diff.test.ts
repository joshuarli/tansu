import { describe, expect, it } from "vitest";
import { lineChanges } from "./line-diff.ts";

const changes = (lines: string, others: string) =>
  lineChanges([...lines], [...others]).map(({ from, to, otherFrom, otherTo }) => [lines.slice(from, to), others.slice(otherFrom, otherTo)]);

describe("the lines that differ", () => {
  it("finds each run between the lines that both texts share", () => {
    expect(changes("abc", "abc")).toStrictEqual([]);
    expect(changes("abcd", "xbcy")).toStrictEqual([["a", "x"], ["d", "y"]]);
    expect(changes("abc", "ac")).toStrictEqual([["b", ""]]);
    expect(changes("", "ab")).toStrictEqual([["", "ab"]]);
    expect(changes("aXbYc", "abZc")).toStrictEqual([["X", ""], ["Y", "Z"]]);
  });

  it("gives one run for texts too large to align", () => {
    const lines = Array.from({ length: 3000 }, (_, index) => `a${index}`);
    const others = lines.map((line, index) => index === 1500 ? line : `${line}!`);
    expect(lineChanges(lines, others)).toStrictEqual([{ from: 0, to: 3000, otherFrom: 0, otherTo: 3000 }]);
  });
});
