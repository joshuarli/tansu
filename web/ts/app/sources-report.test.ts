import { describe, expect, it } from "vitest";
import type { SourceStatus } from "../types.generated.ts";
import type { ShownPhoto } from "./photo-queue.ts";
import {
  cornerLine,
  needsOf,
  oneTimeRows,
  photoProblemLines,
  photosSay,
  photosTitle,
  scheduledRows,
  type Trouble,
} from "./sources-report.ts";

const NOW = new Date(2026, 11, 24, 12, 0).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function source(change: Partial<SourceStatus> = {}): SourceStatus {
  return {
    name: "x-bookmarks",
    health: { kind: "healthy" },
    running: false,
    lastClient: "Laptop",
    lastSuccessAtMs: NOW - 20 * MINUTE,
    dueAtMs: NOW + 40 * MINUTE,
    ...change,
  };
}

function trouble(change: Partial<Trouble> = {}): Trouble {
  return { list: { sources: [source()], collections: [] }, unreadable: [], doubled: [], photos: [], ...change };
}

const FAILING = { kind: "failing", error: "HTTP 401", action: "Sign in to X.", failedAtMs: NOW } as const;

describe("what needs the owner", () => {
  it("is one quiet word while everything works, or while the server has not answered", () => {
    expect(cornerLine(needsOf(trouble()))).toStrictEqual({ text: "Sources", needsYou: false });
    expect(cornerLine(needsOf(trouble({ list: null }))).text).toBe("Sources");
  });

  it("names a single need, and counts several", () => {
    const stopped = { sources: [source({ health: FAILING })], collections: [] };
    expect(cornerLine(needsOf(trouble({ list: stopped })))).toStrictEqual({ text: "X bookmarks stopped", needsYou: true });
    const all = needsOf(trouble({
      list: stopped,
      unreadable: [{ path: "a.md", error: "denied" }, { path: "b.md", error: "denied" }],
      doubled: [{ noteId: "n1", title: "Salmon" }],
    }));
    expect(all.map(({ line, detail }) => [line, detail])).toStrictEqual([
      ["One note has two versions", "Salmon"],
      ["X bookmarks stopped", "Sign in to X."],
      ["2 files can’t be read", "a.md"],
    ]);
    expect(cornerLine(all).text).toBe("3 things need you");
  });
});

describe("how adding photos reports", () => {
  const photos = (...states: ShownPhoto["state"][]) => states.map((state, index): ShownPhoto => ({
    id: String(index), name: `${index + 1}.jpg`, url: "", state,
  }));

  it.each<[string, string, ShownPhoto["state"][]]>([
    ["Adding 2 photos", "Keep Tansu open for a moment.", ["waiting", "copying"]],
    ["Adding 3 photos", "1 saved. You can leave this screen.", ["saved", "waiting", "refused"]],
    ["1 photo added", "It’s a note of its own.", ["saved"]],
    ["2 photos added", "Each one is its own note.", ["saved", "saved", "unreadable"]],
    ["1 photo wasn’t added", "", ["unreadable"]],
  ])("%s", (title, says, states) => {
    expect(photosTitle(photos(...states))).toBe(title);
    expect(photosSay(photos(...states), false)).toBe(says);
  });

  it("says that the rest wait for the server", () => {
    expect(photosSay(photos("saved", "waiting"), true)).toBe("1 saved. The rest follow when the server answers.");
    expect(photosSay(photos("waiting"), true)).toBe("Waiting for the server to answer.");
  });

  it("names the photos that stay out, and asks for the owner", () => {
    const some = photos("unreadable", "saved", "unreadable", "refused");
    expect(photoProblemLines(some)).toStrictEqual([
      "This browser can’t open 1.jpg and 3.jpg.",
      "Tansu’s server didn’t take 4.jpg.",
    ]);
    expect(needsOf(trouble({ photos: some }))).toStrictEqual([
      { kind: "photos", line: "3 photos weren’t added", detail: "1.jpg, 3.jpg and 4.jpg" },
    ]);
    const [need] = needsOf(trouble({ photos: photos("refused", "refused", "refused", "refused", "refused") }));
    expect(need?.detail).toBe("1.jpg, 2.jpg, 3.jpg and 2 more");
  });
});

describe("how a source reports", () => {
  const says = (sources: SourceStatus[], noteCount = 0) =>
    scheduledRows({ sources, collections: [{ source: "x-bookmarks", noteCount, lastArrivedAtMs: NOW }] }, NOW)[0]!.says;

  it.each<[string, Partial<SourceStatus>, number]>([
    ["Checked 20 minutes ago", {}, 0],
    ["Checked just now", { lastSuccessAtMs: NOW }, 0],
    ["Checked 1 hour ago", { lastSuccessAtMs: NOW - HOUR }, 0],
    ["Checked on 20 December at 9:05", { lastSuccessAtMs: new Date(2026, 11, 20, 9, 5).getTime() }, 0],
    ["Checking now", { running: true }, 0],
    ["Bringing in older bookmarks, 1,640 so far", { running: true, lastSuccessAtMs: null }, 1640],
    ["Bringing in older bookmarks", { running: true, lastSuccessAtMs: null }, 0],
    ["Waiting for its first run", { lastSuccessAtMs: null }, 0],
    ["Nothing new since yesterday at 21:40", { health: FAILING, lastSuccessAtMs: new Date(2026, 11, 23, 21, 40).getTime() }, 0],
    ["Stopped before its first run finished", { health: FAILING, lastSuccessAtMs: null }, 0],
    ["Trying again now", { health: FAILING, running: true }, 0],
  ])("%s", (expected, change, count) => {
    expect(says([source(change)], count)).toBe(expected);
  });

  it("says which other source it waits for", () => {
    const waiting = source({ lastSuccessAtMs: null });
    expect(says([waiting, source({ name: "chatgpt", running: true })])).toBe("Waiting for ChatGPT to finish");
  });

  it("gives the fix, the cause and the next run", () => {
    const [row] = scheduledRows({ sources: [source({ health: FAILING })], collections: [] }, NOW);
    expect(row?.action).toBe("Sign in to X.");
    expect(row?.details).toStrictEqual([
      "What went wrong: HTTP 401",
      "Last worked: today at 11:40",
      "Next: in 40 minutes",
      "Read by: Laptop",
    ]);
  });

  it("shows Apple Notes as a one-time import and leaves out what was saved by hand", () => {
    const at = new Date(2025, 11, 23, 8, 0).getTime();
    const rows = oneTimeRows({ sources: [], collections: [
      { source: "apple-notes", noteCount: 1, lastArrivedAtMs: at },
      { source: "youtube", noteCount: 4, lastArrivedAtMs: at },
    ] }, NOW);
    expect(rows.map(({ says: text }) => text)).toStrictEqual(["Brought in once, on 23 December 2025"]);
    expect(rows[0]?.details[0]).toBe("1 note");
  });
});
