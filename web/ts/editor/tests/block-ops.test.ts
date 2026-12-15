import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { blockIndexAt, planBlockMove, topLevelBlocks, type SourceBlock } from "../block-ops.ts";

function stateOf(doc: string): EditorState {
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  ensureSyntaxTree(state, doc.length, 5000);
  return state;
}

function plainStateOf(doc: string): EditorState {
  return EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
}

function blocksAt(spans: Array<[number, number, number | null]>): SourceBlock[] {
  return spans.map(([from, to, list]) => ({ from, to, list }));
}

function applyMove(doc: string, blocks: SourceBlock[], index: number, gap: number) {
  const plan = planBlockMove(stateOf(doc), blocks, index, gap);
  if (plan === null) return null;
  const result = stateOf(doc).update({ changes: plan.changes }).state.doc.toString();
  return { result, moved: result.slice(plan.movedFrom, plan.movedTo) };
}

describe("top-level block discovery", () => {
  it("lists movable blocks and list items after the frontmatter", () => {
    const doc = "---\ntags: [a]\n---\n\n# Title\n\npara\n\n1. one\n2. two\n\n- x\n- y\n\n> quote\n\n```\ncode\n```\n\n---\n";
    const slices = topLevelBlocks(stateOf(doc)).map((block) => [doc.slice(block.from, block.to), block.list !== null]);
    expect(slices).toStrictEqual([
      ["# Title", false],
      ["para", false],
      ["1. one", true],
      ["2. two", true],
      ["- x", true],
      ["- y", true],
      ["> quote", false],
      ["```\ncode\n```", false],
      ["---", false],
    ]);
  });

  it("discovers blocks past the initial parse viewport of a fresh state", () => {
    const filler = Array.from({ length: 185 }, () => "filler paragraph").join("\n\n");
    const doc = `${filler}\n\n# Tail heading\n\nlast para\n`;
    expect(doc.length).toBeGreaterThan(3000);
    const slices = topLevelBlocks(plainStateOf(doc)).map((block) => doc.slice(block.from, block.to));
    expect(slices).toContain("# Tail heading");
    expect(slices[slices.length - 1]).toBe("last para");
  });

  it("groups list items by their parent list and keeps nested items inside their item", () => {
    const doc = "- a\n  - nested\n- b\n\n- c";
    const blocks = topLevelBlocks(stateOf(doc));
    expect(blocks.map((block) => doc.slice(block.from, block.to))).toStrictEqual(["- a\n  - nested", "- b", "- c"]);
    expect(new Set(blocks.map((block) => block.list)).size).toBe(1);
  });

  it("finds the block containing a position, boundaries included", () => {
    const blocks = blocksAt([[0, 5, null], [7, 11, null]]);
    expect(blockIndexAt(blocks, 0)).toBe(0);
    expect(blockIndexAt(blocks, 5)).toBe(0);
    expect(blockIndexAt(blocks, 6)).toBe(-1);
    expect(blockIndexAt(blocks, 7)).toBe(1);
    expect(blockIndexAt(blocks, 11)).toBe(1);
    expect(blockIndexAt(blocks, 12)).toBe(-1);
  });
});

describe("block move planning", () => {
  const paragraphs = "alpha\n\nbeta\n\ngamma";
  const three = blocksAt([[0, 5, null], [7, 11, null], [13, 18, null]]);

  it("moves paragraphs and reports where the moved text now sits", () => {
    expect(applyMove(paragraphs, three, 0, 2)).toStrictEqual({ result: "beta\n\nalpha\n\ngamma", moved: "alpha" });
    expect(applyMove(paragraphs, three, 0, 3)).toStrictEqual({ result: "beta\n\ngamma\n\nalpha", moved: "alpha" });
    expect(applyMove(paragraphs, three, 2, 0)).toStrictEqual({ result: "gamma\n\nalpha\n\nbeta", moved: "gamma" });
    expect(applyMove(paragraphs, three, 2, 1)).toStrictEqual({ result: "alpha\n\ngamma\n\nbeta", moved: "gamma" });
    expect(applyMove(paragraphs, three, 1, 0)).toStrictEqual({ result: "beta\n\nalpha\n\ngamma", moved: "beta" });
    expect(applyMove(paragraphs, three, 1, 3)).toStrictEqual({ result: "alpha\n\ngamma\n\nbeta", moved: "beta" });
  });

  it("returns no plan for an invalid index, a no-op gap, or a single block", () => {
    expect(planBlockMove(stateOf(paragraphs), three, 1, -1)).toBeNull();
    expect(planBlockMove(stateOf(paragraphs), three, 0, 4)).toBeNull();
    expect(planBlockMove(stateOf(paragraphs), three, 3, 0)).toBeNull();
    expect(planBlockMove(stateOf(paragraphs), three, 1, 1)).toBeNull();
    expect(planBlockMove(stateOf(paragraphs), three, 1, 2)).toBeNull();
    expect(planBlockMove(stateOf("solo"), blocksAt([[0, 4, null]]), 0, 0)).toBeNull();
  });

  it("keeps a blank-line run of two or more newlines and widens a single newline", () => {
    const wide = "a\n\n\nb\n\nc";
    expect(applyMove(wide, blocksAt([[0, 1, null], [4, 5, null], [7, 8, null]]), 2, 0)).toStrictEqual({
      result: "c\n\n\na\n\n\nb",
      moved: "c",
    });
    const narrow = "a\nb";
    expect(applyMove(narrow, blocksAt([[0, 1, null], [2, 3, null]]), 1, 0)).toStrictEqual({
      result: "b\n\na",
      moved: "b",
    });
    const spaced = "a\n \nb";
    expect(applyMove(spaced, blocksAt([[0, 1, null], [4, 5, null]]), 1, 0)).toStrictEqual({
      result: "b\n \na",
      moved: "b",
    });
  });

  it("removes the gap before a moved middle block and picks the separator from the nearest gap", () => {
    const uneven = "a\n\n\nb\n\nc";
    expect(applyMove(uneven, blocksAt([[0, 1, null], [4, 5, null], [7, 8, null]]), 1, 3)).toStrictEqual({
      result: "a\n\nc\n\nb",
      moved: "b",
    });
    const wideEnd = "a\n\nb\n\n\nc";
    expect(applyMove(wideEnd, blocksAt([[0, 1, null], [3, 4, null], [7, 8, null]]), 0, 3)).toStrictEqual({
      result: "b\n\n\nc\n\n\na",
      moved: "a",
    });
    const tight = "x\n\ny\nz";
    expect(applyMove(tight, blocksAt([[0, 1, null], [3, 4, null], [5, 6, null]]), 0, 3)).toStrictEqual({
      result: "y\nz\n\nx",
      moved: "x",
    });
  });

  it("removes the preceding gap of a moved list item that sits between two items of its list", () => {
    const loose = "- a\n\n- b\n- c";
    expect(applyMove(loose, blocksAt([[0, 3, 0], [5, 8, 0], [9, 12, 0]]), 1, 3)).toStrictEqual({
      result: "- a\n- c\n- b",
      moved: "- b",
    });
  });

  it("moves list items with single newlines and keeps list boundaries", () => {
    const list = "- a\n- b\n- c";
    const items = blocksAt([[0, 3, 0], [4, 7, 0], [8, 11, 0]]);
    expect(applyMove(list, items, 0, 2)).toStrictEqual({ result: "- b\n- a\n- c", moved: "- a" });
    expect(applyMove(list, items, 2, 0)).toStrictEqual({ result: "- c\n- a\n- b", moved: "- c" });
    expect(applyMove(list, items, 1, 3)).toStrictEqual({ result: "- a\n- c\n- b", moved: "- b" });

    const trailing = "para\n\n- a\n\nlast";
    expect(applyMove(trailing, blocksAt([[0, 4, null], [6, 9, 6], [11, 15, null]]), 1, 3)).toStrictEqual({
      result: "para\n\nlast\n\n- a",
      moved: "- a",
    });

    const leading = "p\n\n- a\n- b";
    expect(applyMove(leading, blocksAt([[0, 1, null], [3, 6, 3], [7, 10, 3]]), 1, 3)).toStrictEqual({
      result: "p\n\n- b\n- a",
      moved: "- a",
    });
  });
});
