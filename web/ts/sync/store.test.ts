import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serverInstanceId, vaultId } from "../app/identity.ts";
import { IndexedDbSyncStore } from "./indexeddb-store.ts";
import { applyNoteEvent, newNote, nextStep, type Note, serverNote, type ServerVersion } from "./note.ts";
import { Draft, MemorySyncStore, type SyncStore } from "./store.ts";

function version(revision: number, sourceHash: string): ServerVersion {
  return { revision, sourceHash, diskHash: `disk-${sourceHash}`, path: "a.md", title: "a", tags: [], updatedAtMs: 1 };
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

const VAULT = { serverInstanceId: serverInstanceId("server-1"), vaultId: vaultId("vault-1") };

function useFakeIndexedDb() {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
}

describe.each<[string, () => SyncStore]>([
  ["in memory", () => new MemorySyncStore()],
  ["in IndexedDB", () => IndexedDbSyncStore.of(VAULT)],
])("the sync store %s", (_, open) => {
  useFakeIndexedDb();

  it("keeps notes, their texts and the epoch", async () => {
    const store = open();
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
    const store = open();
    await change(store, ["n1"], (draft) => draft.put(newNote("n1", "a.md", "h1"), { sourceHash: "h1", text: "one" }));
    await change(store, ["n1"], (draft) => {
      draft.apply(draft.get("n1")!, { kind: "edited", from: "h1", sourceHash: "h2" }, { sourceHash: "h2", text: "two" });
    });
    await expect(store.text("n1", "h1")).resolves.toBeNull();
    await expect(store.text("n1", "h2")).resolves.toBe("two");
  });

  it("moves an edit of a deleted note to a new note with its text", async () => {
    const store = open();
    await change(store, ["n1"], (draft) => {
      draft.put(readNote("n1", version(1, "h1")), { sourceHash: "h1", text: "one" });
      draft.apply(draft.get("n1")!, { kind: "edited", from: "h1", sourceHash: "h2" }, { sourceHash: "h2", text: "two" });
    });
    await change(store, ["n1"], (draft) => {
      draft.apply(draft.get("n1")!, { kind: "serverDeleted" });
    });
    const { notes } = await store.load();
    expect(notes.get("n1")?.server.state).toBe("deleted");
    expect(notes.get("new-id")?.local).toMatchObject({ kind: "edit", sourceHash: "h2", from: null, path: "a.md" });
    await expect(store.text("new-id", "h2")).resolves.toBe("two");
    await expect(store.text("n1", "h2")).resolves.toBeNull();
  });

  it("writes nothing when a commit copies a missing text", async () => {
    const store = open();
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
    expect([...notes.values()]).toMatchObject([readNote("n1", version(1, "h1"))]);
  });

  it("shows a transaction only the notes it names, and writes nothing without a commit", async () => {
    const store = open();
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

describe("the offline copy in IndexedDB", () => {
  useFakeIndexedDb();

  async function fill(store: IndexedDbSyncStore) {
    await change(store, ["n1"], (draft) => {
      draft.epoch = "e1";
      draft.put(newNote("n1", "a.md", "h1"), { sourceHash: "h1", text: "one" });
    });
  }

  it("reopens a hidden conflict draft owner without reviving an old deletion", async () => {
    const initial = IndexedDbSyncStore.of(VAULT);
    const known = version(1, "h1");
    await change(initial, ["n1"], (draft) => {
      draft.epoch = "e2";
      draft.put({ ...readNote("n1", known), conflictDrafts: [1] }, { sourceHash: "h1", text: "one" });
      draft.apply(draft.get("n1")!, { kind: "serverDeleted" });
      draft.apply(draft.get("n1")!, { kind: "epochChanged", from: "e1", listed: null });
    });
    await initial.close();

    const reopened = IndexedDbSyncStore.of(VAULT);
    const { epoch, notes } = await reopened.load();
    expect(epoch).toBe("e2");
    const owner = notes.get("n1")!;
    expect(owner).toMatchObject({ server: { state: "deleted" }, conflictDrafts: [1] });
    expect(nextStep(owner)).toBe("idle");
    await expect(reopened.text("n1", "h1")).resolves.toBeNull();
    await change(reopened, ["n1"], (draft) => {
      draft.epoch = "e3";
      draft.apply(draft.get("n1")!, { kind: "epochChanged", from: "e2", listed: known });
    });
    expect((await reopened.load()).notes.get("n1")).toMatchObject({
      server: { state: "live", version: known }, sending: null, conflictDrafts: [1],
    });
    await reopened.close();
  });

  it("is shared by the tabs of one vault and by no other vault", async () => {
    await fill(IndexedDbSyncStore.of(VAULT));
    const sameVault = IndexedDbSyncStore.of(VAULT);
    await expect(sameVault.text("n1", "h1")).resolves.toBe("one");
    const other = IndexedDbSyncStore.of({ ...VAULT, vaultId: vaultId("vault-2") });
    await expect(other.load()).resolves.toStrictEqual({ epoch: null, notes: new Map() });
  });

  it("writes nothing when the decision throws", async () => {
    const store = IndexedDbSyncStore.of(VAULT);
    await fill(store);
    await expect(store.transact(["n1"], () => {
      throw new Error("no decision");
    })).rejects.toThrow("no decision");
    expect((await store.load()).epoch).toBe("e1");
  });

  it("is deleted while another tab holds it open, and can be used again", async () => {
    const store = IndexedDbSyncStore.of(VAULT);
    const otherTab = IndexedDbSyncStore.of(VAULT);
    await fill(store);
    await otherTab.load();
    await store.delete();
    expect((await otherTab.load()).notes.size).toBe(0);
    await fill(store);
    await expect(otherTab.text("n1", "h1")).resolves.toBe("one");
  });
});
