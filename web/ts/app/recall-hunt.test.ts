import { describe, expect, it } from "vitest";

import type { ClueCandidate } from "../types.generated.ts";
import { arrangeWall, clueRequest, markTyped, newHunt } from "./recall-hunt.ts";

function candidate(noteId: string, image: string | null = null): ClueCandidate {
  const sourceRange = { startUtf16: 0, endUtf16: 4 };
  return {
    noteId, title: noteId, path: `${noteId}.md`, updatedAtMs: 1, revision: 1, source: null, missing: [],
    image: image === null ? null : { text: image, sourceRange },
    phrase: { text: `About ${noteId}`, sourceRange },
  };
}

describe("recall hunt", () => {
  it("asks for clues once there is something to look for", () => {
    const hunt = newHunt();
    expect(["", " ", "c", " c "].map((words) => clueRequest({ ...hunt, words }))).toStrictEqual([null, null, null, null]);
    expect(clueRequest({ ...hunt, words: "茶" })?.fragments).toStrictEqual(["茶"]);
    expect(clueRequest({
      ...hunt,
      words: " coffee ",
      close: Array.from({ length: 9 }, (_, index) => ({ noteId: `n${index}`, title: "" })),
      dropped: ["gone"],
    })).toStrictEqual({
      fragments: ["coffee"],
      close: ["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"],
      dropped: ["gone"],
      limit: 10,
    });
  });

  it("grows a face for each thing the hunt says, up to three, and always three on a wide screen", () => {
    const candidates = ["a", "b", "c", "d", "e"].map((id) => candidate(id));
    const faces = (words: string, close = 0, wide = false) => arrangeWall({
      ...newHunt(),
      words,
      close: Array.from({ length: close }, () => ({ noteId: "x", title: "X" })),
    }, { candidates, words: [], probablyAbsent: false }, wide).faces.length;
    expect([faces("coffee"), faces("coffee brazil"), faces("coffee", 1), faces("a cup of coffee")]).toStrictEqual([1, 2, 2, 3]);
    expect([faces("coffee", 0, true), faces("coffee brazil", 0, true)]).toStrictEqual([3, 3]);
  });

  it("mixes pictures with sentences and keeps a few words near the first face", () => {
    const wall = arrangeWall({ ...newHunt(), words: "coffee" }, {
      candidates: ["a", "b", "c", "d", "e", "f", "g"].map((id) => candidate(id, `${id}.webp`)),
      words: ["one", "two", "three", "four", "five", "six"],
      probablyAbsent: true,
    }, false);
    expect(wall.scraps.map(({ picture }) => picture?.text ?? null)).toStrictEqual(["b.webp", "c.webp", "d.webp", "e.webp", null, null]);
    expect([wall.narrowing.length, wall.looseWords, wall.absent]).toStrictEqual([4, ["five", "six"], true]);
  });

  it("marks typed words in whatever form the note uses them", () => {
    const marked = (text: string, typed: string) => markTyped(text, typed).filter((part) => part.typed).map((part) => part.text);
    expect(marked("Crème brûlée from Brazilian creameries", "creme brazil")).toStrictEqual(["Crème", "Brazilian"]);
    expect(marked("抹茶とほうじ茶", "茶")).toStrictEqual(["抹茶とほうじ茶"]);
    expect(marked("to be or not to be", "to be")).toStrictEqual([]);
    expect(markTyped("a tea.", "tea").map((part) => part.text).join("")).toBe("a tea.");
  });
});
