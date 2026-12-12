import { describe, expect, it } from "vitest";
import { planTagAddition, readNoteTags } from "../tags.js";

describe("note tag parsing", () => {
  it("reads scalar, inline-list, block-list, and BOM-prefixed tags", () => {
    expect(readNoteTags("---\ntags: alpha, beta\n---\n")).toStrictEqual(["alpha", "beta"]);
    expect(readNoteTags("---\ntags: [one, two]\n---\n")).toStrictEqual(["one", "two"]);
    expect(readNoteTags("---\ntags: [[alpha]]\n---\n")).toStrictEqual(["alpha"]);
    expect(readNoteTags("---\ntags: ['\"alpha\"']\n---\n")).toStrictEqual(['"alpha"']);
    expect(readNoteTags("\uFEFF---\ntags:\n  - 'alpha'\n  - \"beta\"\n---\n")).toStrictEqual([
      "alpha",
      "beta",
    ]);
  });

  it("reads tags alongside unrelated fields and returns no tags for malformed frontmatter", () => {
    expect(readNoteTags("---\nauthor: Jane\ntags: [alpha]\n---\nbody\n")).toStrictEqual(["alpha"]);
    expect(readNoteTags("---\ntags: [alpha]\n# Body\n")).toStrictEqual([]);
    expect(readNoteTags("---\ntags: [alpha]\ntags: [beta]\n---\n")).toStrictEqual([]);
    expect(readNoteTags("---\ntags: [alpha\n---\n")).toStrictEqual([]);
  });

  it("returns an empty list when the source has no frontmatter", () => {
    expect(readNoteTags("# Body\n")).toStrictEqual([]);
  });

  it("ignores list items that belong to other fields", () => {
    expect(readNoteTags("---\nauthors:\n  - Jane\ntags: [a]\n---\n")).toStrictEqual(["a"]);
    expect(readNoteTags("---\nauthors:\n  - Jane\n---\n")).toStrictEqual([]);
    expect(readNoteTags("---\ntags:\n - a\n---\n")).toStrictEqual(["a"]);
  });
});

describe("tag addition planning", () => {
  const applied = (source: string) => ({ kind: "applied", source });
  const unavailable = (message: string) => ({ kind: "unavailable", message });

  it("creates frontmatter when there is none and keeps a byte order mark first", () => {
    expect(planTagAddition("# Body\n", "alpha")).toStrictEqual(applied("---\ntags: [alpha]\n---\n# Body\n"));
    expect(planTagAddition("\uFEFF# Body\n", "alpha")).toStrictEqual(applied("\uFEFF---\ntags: [alpha]\n---\n# Body\n"));
    expect(planTagAddition("# Body\n", "x,y")).toStrictEqual(applied("---\ntags:\n  - 'x,y'\n---\n# Body\n"));
    expect(planTagAddition("# Body\n", " a")).toStrictEqual(applied("---\ntags: [' a']\n---\n# Body\n"));
    expect(planTagAddition("# Body\n", "a'b\"c")).toStrictEqual(
      unavailable("This tag cannot be represented safely in frontmatter."),
    );
  });

  it("rejects empty tags, control characters, and unsupported frontmatter", () => {
    expect(planTagAddition("body", "  ")).toStrictEqual(unavailable("Tag must not be empty."));
    const control = unavailable("Tag must not contain line breaks or control characters.");
    for (const character of ["\n", "\r", "\u0085", "\u2028", "\u2029", "\u0000", "\u0008", "\u000b", "\u000c", "\u000e", "\u001f", "\u007f"]) {
      expect(planTagAddition("body", `a${character}b`)).toStrictEqual(control);
    }
    for (const character of ["\t", " "]) {
      expect(planTagAddition("body", `a${character}b`).kind).toBe("applied");
    }
    const malformed = unavailable("Tags cannot be changed because the frontmatter is malformed or unsupported.");
    expect(planTagAddition("---\ntags: [a]\n", "b")).toStrictEqual(malformed);
    expect(planTagAddition("---\ntags:\n  - a\n  stray\n---\n", "b")).toStrictEqual(malformed);
    expect(planTagAddition("---\nno colon\n---\n", "b")).toStrictEqual(malformed);
    expect(planTagAddition("---\ntags: [a]\ntags: [b]\n---\n", "c")).toStrictEqual(malformed);
  });

  it("reports an existing tag as unchanged and tolerates continuation lines of other fields", () => {
    expect(planTagAddition("---\ntags: [a]\n---\n", "a")).toStrictEqual({ kind: "unchanged" });
    expect(planTagAddition("---\nauthor: Jane\n  continued\n---\n", "a")).toStrictEqual(
      applied("---\nauthor: Jane\n  continued\ntags: [a]\n---\n"),
    );
  });

  it("adds to inline and scalar fields, preserving spacing and falling back to a block", () => {
    expect(planTagAddition("---\ntags: [a]\n---\n", "b")).toStrictEqual(applied("---\ntags: [a, b]\n---\n"));
    expect(planTagAddition("---\ntags: []\n---\n", "b")).toStrictEqual(applied("---\ntags: [b]\n---\n"));
    expect(planTagAddition("---\ntags:   [a]  \n---\n", "b")).toStrictEqual(applied("---\ntags:   [a, b]  \n---\n"));
    expect(planTagAddition("---\ntags: a, b\n---\n", "c")).toStrictEqual(applied("---\ntags: a, b, c\n---\n"));
    expect(planTagAddition("---\ntags: [a]\n---\n", "x,y")).toStrictEqual(applied("---\ntags:\n  - a\n  - 'x,y'\n---\n"));
    expect(planTagAddition("---\ntags: [a]\n---\n", "a[b")).toStrictEqual(applied("---\ntags:\n  - a\n  - 'a[b'\n---\n"));
    expect(planTagAddition("---\ntags: [a]\n---\n", " b")).toStrictEqual(applied("---\ntags: [a, ' b']\n---\n"));
    expect(planTagAddition("---\ntags: a, b\n---\n", "it's")).toStrictEqual(
      applied("---\ntags:\n  - a\n  - b\n  - \"it's\"\n---\n"),
    );
    expect(planTagAddition("---\ntags: a\n---\n", " b")).toStrictEqual(applied("---\ntags:\n  - a\n  - ' b'\n---\n"));
  });

  it("refuses a rewrite that cannot represent an existing or new tag", () => {
    expect(planTagAddition("---\ntags:\n  - a\n---\n", "a'b\"c")).toStrictEqual(
      unavailable("This tag cannot be represented safely in frontmatter."),
    );
    expect(planTagAddition("---\ntags: a'b\"c\n---\n", "x,y")).toStrictEqual(
      unavailable("An existing tag cannot be represented safely in frontmatter."),
    );
    expect(planTagAddition("---\ntags: a'b\"c\n---\n", "it's")).toStrictEqual(
      unavailable("An existing tag cannot be represented safely in frontmatter."),
    );
    expect(planTagAddition("---\ntitle: x\n---\n", "a'b\"c")).toStrictEqual(
      unavailable("This tag cannot be represented safely in frontmatter."),
    );
  });

  it("appends to block lists after their items, comments, and blank lines but before the next field", () => {
    expect(planTagAddition("---\ntags:\n  - a\n  - b\n---\n", "c")).toStrictEqual(
      applied("---\ntags:\n  - a\n  - b\n  - c\n---\n"),
    );
    expect(planTagAddition("---\ntags:\n---\n", "c")).toStrictEqual(applied("---\ntags:\n  - c\n---\n"));
    expect(planTagAddition("---\ntags:\n - a\n---\n", "c")).toStrictEqual(applied("---\ntags:\n - a\n  - c\n---\n"));
    expect(planTagAddition("---\ntags:\n\t- a\n---\n", "c")).toStrictEqual(applied("---\ntags:\n\t- a\n  - c\n---\n"));
    expect(planTagAddition("---\ntags:\n  - a\ntitle: x\n---\n", "b")).toStrictEqual(
      applied("---\ntags:\n  - a\n  - b\ntitle: x\n---\n"),
    );
    expect(planTagAddition("---\ntags:\n  - a\n  # note\n---\n", "b")).toStrictEqual(
      applied("---\ntags:\n  - a\n  # note\n  - b\n---\n"),
    );
    expect(planTagAddition("---\ntags:\n  - a\n\n---\n", "b")).toStrictEqual(
      applied("---\ntags:\n  - a\n\n  - b\n---\n"),
    );
    expect(planTagAddition("---\ntags:\n  - a\ntitle: x\n\n---\n", "b")).toStrictEqual(
      applied("---\ntags:\n  - a\n  - b\ntitle: x\n\n---\n"),
    );
    expect(planTagAddition("---\ntags:\n  - a\ntitle: x\n# note\n---\n", "b")).toStrictEqual(
      applied("---\ntags:\n  - a\n  - b\ntitle: x\n# note\n---\n"),
    );
  });

  it("inserts a new field with the document's first line ending", () => {
    expect(planTagAddition("---\ntitle: x\n---\nbody", "a")).toStrictEqual(applied("---\ntitle: x\ntags: [a]\n---\nbody"));
    expect(planTagAddition("---\r\ntitle: x\r\n---\r\nbody", "a")).toStrictEqual(
      applied("---\r\ntitle: x\r\ntags: [a]\r\n---\r\nbody"),
    );
    expect(planTagAddition("---\r\ntitle: x\r\n---", "a")).toStrictEqual(applied("---\r\ntitle: x\r\ntags: [a]\r\n---"));
    expect(planTagAddition("---\r\ntitle: x\n---\n", "a")).toStrictEqual(applied("---\r\ntitle: x\ntags: [a]\r\n---\n"));
    expect(planTagAddition("---\r\ntags:\r\n  - a\r\n---\r\n", "b")).toStrictEqual(
      applied("---\r\ntags:\r\n  - a\r\n  - b\r\n---\r\n"),
    );
    expect(planTagAddition("---\ntitle: x\n---\n", "x,y")).toStrictEqual(applied("---\ntitle: x\ntags:\n  - 'x,y'\n---\n"));
  });
});
