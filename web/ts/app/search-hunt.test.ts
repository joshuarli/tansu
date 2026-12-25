import { afterEach, describe, expect, it } from "vitest";

import { type Measurement, sendMeasurementsTo } from "../telemetry/measure.ts";
import { SearchHunting, type ShownNotes } from "./search-hunt.ts";

const lamp: ShownNotes = {
  startedAtMs: 1000, query: "lamp", noteIds: ["a", "b"], close: [], dropped: [], offline: false, addedWords: 0,
};

function hunting(...shown: Partial<ShownNotes>[]): SearchHunting {
  const hunt = new SearchHunting(lamp);
  shown.forEach((change, index) => hunt.show({ ...lamp, ...change }, 2000 + index));
  return hunt;
}

describe("a hunt for a note", () => {
  afterEach(() => sendMeasurementsTo(null));

  it("keeps what every search showed, and only the last answer to the same search", () => {
    const hunt = hunting({ noteIds: ["a"] }, {}, { dropped: ["a"], noteIds: ["b"] }, { dropped: ["a"], close: ["b"], noteIds: ["c"] }, {});
    expect(hunt.finish(null).queries.map(({ atMs, shown, close, dropped }) => [atMs, shown, close, dropped])).toStrictEqual([
      [2001, ["a", "b"], [], []],
      [2002, ["b"], [], ["a"]],
      [2003, ["c"], ["b"], ["a"]],
      [2004, ["a", "b"], [], []],
    ]);
  });

  it("tells the notes that were only looked at from the one that was opened", () => {
    const hunt = hunting({});
    hunt.look("a", 2100);
    hunt.look("b", 2200);
    const opened = { noteId: "b", atMs: 2300 };
    expect(hunt.finish(opened)).toMatchObject({ startedAtMs: 1000, looked: [{ noteId: "a", atMs: 2100 }], opened });
    expect(hunt.finish(null).looked).toHaveLength(2);
  });

  it("measures the time to the opened note and its place, and calls a hunt without one cancelled", () => {
    const measured: Measurement[] = [];
    sendMeasurementsTo((measurement) => measured.push(measurement));
    const hunt = hunting({}, { query: "lamp oil", addedWords: 1, dropped: ["c"], offline: true });
    hunt.look("a", 2100);
    hunt.measure({ noteId: "b", atMs: 4000 });
    hunt.measure({ noteId: "elsewhere", atMs: 4000 });
    hunt.measure(null);
    const work = { searches: 2, kept: 0, dropped: 1, added: 1, looks: 1, offline: 1 };
    expect(measured.map(({ operation, outcome, durationMs, work: counted }) => [operation, outcome, durationMs, counted])).toStrictEqual([
      ["web.hunt", "ok", 3000, { ...work, rank: 2 }],
      ["web.hunt", "ok", 3000, work],
      ["web.hunt", "cancelled", 1001, work],
    ]);
    expect(JSON.stringify(measured)).not.toContain("lamp");
  });
});
