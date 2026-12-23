import { describe, expect, it } from "vitest";

import { applyNoteEvent, newNote, type Note, serverNote, type ServerVersion } from "./note.ts";
import { Draft, MemorySyncStore, type SyncStore } from "./store.ts";

function version(revision: number, sourceHash: string): ServerVersion {
  return { revision, sourceHash, diskHash: `disk-${sourceHash}`, path: "a.md" };
}

function readNote(noteId: string, at: ServerVersion): Note {
  const [note] = applyNoteEvent(serverNote(noteId, at), { kind: "read", version: at }, "unused");
  if (note === undefined) throw new Error("the note is kept");
  return note;
}

async function change(store: SyncStore, noteIds: string[] | "all", edit: (draft: Draft) => void) {
  await store.transact(noteIds, (state) => {
    const draft = new Draft(state, () => "new-id");
    edit(draft);
    return draft.commit();
  });
}

describe("the sync store", () => {
  it("keeps notes, their texts and the epoch", async () => {
    const store = new MemorySyncStore();
    await change(store, ["n1"], (draft) => {
      draft.epoch = "e1";
      draft.put(newNote("n1", "a.md", "h1"), { sourceHash: "h1", text: "one" });
    });
    const { epoch, notes } = await store.load();
    expect(epoch).toBe("e1");
    expect([...notes.keys()]).toStrictEqual(["n1"]);
    await expect(store.text("n1", "h1")).resolves.toBe("one");
    await expect(store.text("n1", "h2")).resolves.toBeNull();
  });

  it("drops a text once its note no longer refers to it", async () => {
    const store = new MemorySyncStore();
    await change(store, ["n1"], (draft) => draft.put(newNote("n1", "a.md", "h1"), { sourceHash: "h1", text: "one" }));
    await change(store, ["n1"], (draft) => {
      draft.apply(draft.get("n1")!, { kind: "edited", from: "h1", sourceHash: "h2" }, { sourceHash: "h2", text: "two" });
    });
    await expect(store.text("n1", "h1")).resolves.toBeNull();
    await expect(store.text("n1", "h2")).resolves.toBe("two");
  });

  it("moves an edit of a deleted note to a new note with its text", async () => {
    const store = new MemorySyncStore();
    await change(store, ["n1"], (draft) => {
      draft.put(readNote("n1", version(1, "h1")), { sourceHash: "h1", text: "one" });
      draft.apply(draft.get("n1")!, { kind: "edited", from: "h1", sourceHash: "h2" }, { sourceHash: "h2", text: "two" });
    });
    await change(store, ["n1"], (draft) => {
      draft.apply(draft.get("n1")!, { kind: "serverDeleted" });
    });
    const { notes } = await store.load();
    expect(notes.get("n1")?.server.state).toBe("deleted");
    expect(notes.get("new-id")?.local).toStrictEqual({ kind: "edit", sourceHash: "h2", from: null, path: "a.md" });
    await expect(store.text("new-id", "h2")).resolves.toBe("two");
    await expect(store.text("n1", "h2")).resolves.toBeNull();
  });

  it("writes nothing when a commit copies a missing text", async () => {
    const store = new MemorySyncStore();
    await change(store, ["n1"], (draft) => {
      draft.epoch = "e1";
      draft.put(readNote("n1", version(1, "h1")));
    });
    await expect(change(store, ["n1"], (draft) => {
      draft.epoch = "e2";
      draft.apply(draft.get("n1")!, { kind: "edited", from: "h1", sourceHash: "h2" });
      draft.apply(draft.get("n1")!, { kind: "serverDeleted" });
    })).rejects.toThrow("the text of n1 is missing");
    const { epoch, notes } = await store.load();
    expect(epoch).toBe("e1");
    expect([...notes.values()]).toStrictEqual([readNote("n1", version(1, "h1"))]);
  });

  it("shows a transaction only the notes it names, and writes nothing without a commit", async () => {
    const store = new MemorySyncStore();
    await change(store, "all", (draft) => {
      for (const noteId of ["n1", "n2"]) draft.put(newNote(noteId, `${noteId}.md`, "h"), { sourceHash: "h", text: "t" });
    });
    const seen: string[][] = [];
    for (const noteIds of [["n2", "missing"], "all"] as const) {
      await store.transact(noteIds, ({ notes }) => {
        seen.push([...notes.keys()]);
        return null;
      });
    }
    expect(seen).toStrictEqual([["n2"], ["n1", "n2"]]);
    expect((await store.load()).notes.size).toBe(2);
  });
});
