import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { frontmatterEndOffset } from "../frontmatter.ts";

describe("frontmatter end offset", () => {
  it("covers the closing delimiter line and its newline, and the whole document when unterminated", () => {
    const cases: Array<[string, number]> = [
      ["---\na: 1\n---\nbody", 13],
      ["---\na: 1\n---", 12],
      ["---\na: 1\n---\n", 13],
      ["---\n---\nbody", 8],
      ["---\na: 1\nbody", 13],
      ["\uFEFF---\na: 1\n---\nbody", 14],
      ["body\n---\nx\n---\n", 0],
      ["----\na: 1\n---\n", 0],
      ["", 0],
    ];
    for (const [source, expected] of cases) {
      expect(frontmatterEndOffset(Text.of(source.split("\n")))).toBe(expected);
    }
  });
});
