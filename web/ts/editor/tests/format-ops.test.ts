import { expect, describe, it } from "vitest";

import {
  toggleBold,
  toggleHeading,
  toggleHighlight,
  toggleItalic,
  toggleStrikethrough,
  type FormatResult,
} from "../format-ops.ts";

type FormatOp = (md: string, start: number, end: number) => FormatResult;

describe("format operations", () => {
  it("toggles inline markers and heading levels around the selection", () => {
    const cases: Array<[FormatOp, string, number, number, FormatResult]> = [
      [toggleBold, "hello", 0, 5, { md: "**hello**", selStart: 2, selEnd: 7 }],
      [toggleBold, "**hello**", 2, 7, { md: "hello", selStart: 0, selEnd: 5 }],
      [toggleStrikethrough, "hello", 0, 5, { md: "~~hello~~", selStart: 2, selEnd: 7 }],
      [toggleHighlight, "hello", 0, 5, { md: "==hello==", selStart: 2, selEnd: 7 }],
      [toggleItalic, "hello", 0, 5, { md: "*hello*", selStart: 1, selEnd: 6 }],
      [toggleItalic, "*hello*", 1, 6, { md: "hello", selStart: 0, selEnd: 5 }],
      [toggleItalic, "**hello**", 2, 7, { md: "***hello***", selStart: 3, selEnd: 8 }],
      [
        toggleBold,
        "one\n\n\n\ntwo",
        0,
        10,
        { md: "**one**\n\n\n\n**two**", selStart: 0, selEnd: 18 },
      ],
      [
        toggleBold,
        "**one**\n\n**two**",
        0,
        16,
        { md: "one\n\ntwo", selStart: 0, selEnd: 8 },
      ],
      [
        toggleItalic,
        "*one*\n\n**two**",
        0,
        14,
        { md: "**one**\n\n***two***", selStart: 0, selEnd: 18 },
      ],
    ];
    for (const [op, md, start, end, expected] of cases) {
      expect(op(md, start, end)).toStrictEqual(expected);
    }
  });

  it("toggles heading levels at the current line", () => {
    const cases: Array<[string, number, 1 | 2 | 3 | 4 | 5 | 6, FormatResult]> = [
      ["one\ntwo", 4, 2, { md: "one\n## two", selStart: 7, selEnd: 7 }],
      ["one\n## two", 7, 2, { md: "one\ntwo", selStart: 4, selEnd: 4 }],
      ["### old", 4, 1, { md: "# old", selStart: 2, selEnd: 2 }],
    ];
    for (const [md, start, level, expected] of cases) {
      expect(toggleHeading(md, start, level)).toStrictEqual(expected);
    }
  });

  it("keeps surrounding text and unwraps only when both sides carry the marker", () => {
    const cases: Array<[FormatOp, string, number, number, FormatResult]> = [
      [toggleBold, "say hello now", 4, 9, { md: "say **hello** now", selStart: 6, selEnd: 11 }],
      [toggleBold, "say **hello** now", 6, 11, { md: "say hello now", selStart: 4, selEnd: 9 }],
      [toggleBold, "**hello", 2, 7, { md: "****hello**", selStart: 4, selEnd: 9 }],
      [toggleBold, "hello**", 0, 5, { md: "**hello****", selStart: 2, selEnd: 7 }],
      [toggleItalic, "a*hello*b", 2, 7, { md: "ahellob", selStart: 1, selEnd: 6 }],
      [toggleItalic, "**hello*", 2, 7, { md: "***hello**", selStart: 3, selEnd: 8 }],
      [toggleItalic, "*hello**", 1, 6, { md: "**hello***", selStart: 2, selEnd: 7 }],
    ];
    for (const [op, md, start, end, expected] of cases) {
      expect(op(md, start, end)).toStrictEqual(expected);
    }
  });

  it("toggles markers across blank-line separated blocks", () => {
    const cases: Array<[FormatOp, string, number, number, FormatResult]> = [
      [
        toggleBold,
        "intro one\n\ntwo outro",
        6,
        14,
        { md: "intro **one**\n\n**two** outro", selStart: 6, selEnd: 22 },
      ],
      [
        toggleBold,
        "intro **one**\n\n**two** outro",
        6,
        22,
        { md: "intro one\n\ntwo outro", selStart: 6, selEnd: 14 },
      ],
      [toggleBold, "a\n\n \n\nb", 0, 7, { md: "**a**\n\n \n\n**b**", selStart: 0, selEnd: 15 }],
      [toggleBold, "**one**\n\n", 0, 9, { md: "one\n\n", selStart: 0, selEnd: 5 }],
      [toggleBold, "**one\n\ntwo**", 0, 12, { md: "****one**\n\n**two****", selStart: 0, selEnd: 20 }],
      [toggleBold, "**\n\n", 0, 4, { md: "******\n\n", selStart: 0, selEnd: 8 }],
    ];
    for (const [op, md, start, end, expected] of cases) {
      expect(op(md, start, end)).toStrictEqual(expected);
    }
  });

  it("finds the heading line from an empty line and treats leading whitespace as text", () => {
    const cases: Array<[string, number, 1 | 2 | 3 | 4 | 5 | 6, FormatResult]> = [
      ["one\n\ntwo", 4, 1, { md: "one\n# \ntwo", selStart: 6, selEnd: 6 }],
      ["plain", 0, 1, { md: "# plain", selStart: 2, selEnd: 2 }],
      [" indented", 0, 1, { md: "#  indented", selStart: 2, selEnd: 2 }],
    ];
    for (const [md, start, level, expected] of cases) {
      expect(toggleHeading(md, start, level)).toStrictEqual(expected);
    }
  });
});
