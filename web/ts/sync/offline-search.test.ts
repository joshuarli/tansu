import { describe, expect, it } from "vitest";
import type { ClueRequest } from "../types.generated.ts";
import { copiedNote, findInCopy } from "./offline-search.ts";

const HASH = `blake3-v3:${"0".repeat(64)}`;

function note(noteId: string, title: string, text: string, updatedAtMs = 1) {
  return copiedNote({
    noteId, title, path: `${noteId}.md`, tags: [], revision: 3, sourceHash: HASH, diskHash: HASH,
    sourceHashFormatVersion: 3, diskHashFormatVersion: 2, updatedAtMs,
  }, text);
}

function find(notes: ReturnType<typeof note>[], words: string, request: Partial<ClueRequest> = {}) {
  return findInCopy(notes, { fragments: [words], close: [], dropped: [], limit: 10, ...request }).candidates;
}

const ids = (found: ReturnType<typeof find>) => found.map(({ noteId }) => noteId);

describe("search in the offline copy", () => {
  const chickpeas = note("chickpeas", "Weeknight chickpeas", "# Weeknight chickpeas\n\nBloom the paprika off the heat.\nFinish with vinegar.\n", 5);
  const stall = note("stall", "Paprika stall", "It sells by weight.\n", 2);
  const old = note("old", "Goulash", "Sweet paprika, a lot of it.\n", 1);

  it("needs every word, and puts titles first and then the newest", () => {
    expect(ids(find([old, chickpeas, stall], "paprika"))).toStrictEqual(["stall", "chickpeas", "old"]);
    expect(ids(find([old, chickpeas, stall], "paprika vinegar"))).toStrictEqual(["chickpeas"]);
    expect(find([old, chickpeas, stall], "paprika lemon")).toStrictEqual([]);
  });

  it("prefers a whole word in a short title", () => {
    const notes = [note("long", "Buckwheat butter shortbread", "x", 9), note("part", "Buttermilk", "x", 9), note("best", "Cultured Butter", "x")];
    expect(ids(find(notes, "butter"))).toStrictEqual(["best", "long", "part"]);
  });

  it("lets only the last word be unfinished", () => {
    expect(ids(find([chickpeas], "vinegar pap"))).toStrictEqual(["chickpeas"]);
    expect(find([chickpeas], "pap vinegar")).toStrictEqual([]);
  });

  it("ignores case, accents and punctuation, and finds Chinese inside a sentence", () => {
    const notes = [note("a", "Crème brûlée", "Don’t stir."), note("b", "Tea", "我喜欢喝茶。")];
    expect(ids(find(notes, "CREME brulee"))).toStrictEqual(["a"]);
    expect(ids(find(notes, "don't stir"))).toStrictEqual(["a"]);
    expect(ids(find(notes, "喝茶"))).toStrictEqual(["b"]);
    expect(find(notes, "!?")).toStrictEqual([]);
  });

  it("leaves out dropped notes and stops at the limit", () => {
    expect(ids(find([old, chickpeas, stall], "paprika", { dropped: ["stall"], limit: 1 }))).toStrictEqual(["chickpeas"]);
  });

  it("shows the line that holds the words, without its markup, and where it is", () => {
    const text = "---\ntags: [paprika]\n---\n# Beans\n\n- [ ] Buy **smoked** paprika from [[stall|the stall]]\n";
    const [found] = find([note("beans", "Beans", text)], "paprika");
    expect(found?.phrase?.text).toBe("Buy smoked paprika from the stall");
    const { startUtf16, endUtf16 } = found!.phrase!.sourceRange;
    expect(text.slice(startUtf16, endUtf16)).toBe("- [ ] Buy **smoked** paprika from [[stall|the stall]]");
  });

  it("shows the first line of prose when only the title holds the words", () => {
    expect(find([note("t", "Harbour", "# Harbour\n\nWe walked there.\n")], "harb")[0]?.phrase?.text).toBe("We walked there.");
    expect(find([note("t", "Harbour", "![[a.webp]]\n\nWe walked there.\n")], "harb")[0]?.phrase?.text).toBe("We walked there.");
    expect(find([note("t", "Harbour", "![[a.webp]]\n")], "harb")[0]?.phrase).toBeNull();
  });

  it("cuts a long line between words around the first match", () => {
    const line = `${"before ".repeat(60)}paprika ${"after ".repeat(80)}`;
    const [found] = find([note("long", "Long", line)], "paprika");
    expect(found?.phrase?.text).toMatch(/^…before .*paprika after .*after…$/);
    expect(found!.phrase!.text.length).toBeLessThan(245);
  });

  it("keeps the match in view when no space comes before it", () => {
    const link = `See https://example.test/${"x".repeat(120)}/paprika${" tail".repeat(60)}`;
    expect(find([note("link", "Link", link)], "paprika")[0]?.phrase?.text).toContain("/paprika tail");
    const chinese = `${"字".repeat(300)}喝茶${"字".repeat(300)}`;
    expect(find([note("tea", "Tea", chinese)], "喝茶")[0]?.phrase?.text).toContain("喝茶");
  });
});
