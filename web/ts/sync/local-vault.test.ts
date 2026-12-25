import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientStorageFailureError } from "../app/browser-storage.ts";
import { serverInstanceId, vaultId } from "../app/identity.ts";
import { createV2ApiClient, type SyncStatus, type V2EventHandlers, type V2VaultClient } from "../app/v2-api.ts";
import { canonicalSourceHash } from "../source-hash.ts";
import type { V2MutationOutcome, V2NoteMeta, V2ServerEvent } from "../types.generated.ts";
import { FakeServer, json, meta, soon, until } from "./fake-server.ts";
import { IndexedDbSyncStore } from "./indexeddb-store.ts";
import { createLocalApi } from "./local-api.ts";
import { LocalVault, type TabChannel, titleOf } from "./local-vault.ts";

const VAULT = { serverInstanceId: serverInstanceId("server-1"), vaultId: vaultId("vault-1") };
const MUTATION = "11111111-2222-4333-8444-555555555555";
const NO_TABS: TabChannel = { send: () => undefined, listen: () => undefined, close: () => undefined };

/** A server that keeps the notes it is sent. */
class NoteServer extends FakeServer {
  online = true;
  conflict = false;
  private version = 0;
  readonly texts = new Map<string, string>();
  readonly bodies: { path: string; body: Record<string, unknown> }[] = [];

  constructor() {
    super((path, body) => this.answer(path, body));
  }

  async put(noteId: string, revision: number, text: string): Promise<V2NoteMeta> {
    const note = await meta(noteId, revision, text);
    this.store(note, text);
    return note;
  }

  change(note: V2NoteMeta) {
    this.event({ kind: "noteChanged", note });
  }

  remove(noteId: string) {
    this.notes = this.notes.filter((note) => note.noteId !== noteId);
    this.event({ kind: "noteDeleted", noteId });
  }

  private event(update: V2ServerEvent["update"]) {
    this.version += 1;
    this.send({ eventVersion: this.version, resyncRequired: false, update });
  }

  private store(note: V2NoteMeta, text: string) {
    this.notes = [...this.notes.filter(({ noteId }) => noteId !== note.noteId), note];
    this.texts.set(note.noteId, text);
  }

  private answer(path: string, body: Record<string, unknown>): Response | undefined {
    if (!this.online) throw new TypeError("offline");
    this.bodies.push({ path, body });
    if (path === "/notes/contents") {
      const wanted = body["noteIds"] as string[];
      const found = this.notes.filter(({ noteId }) => wanted.includes(noteId));
      return json({
        documents: found.map((note) => ({ meta: note, content: this.texts.get(note.noteId) })),
        unavailable: [],
      });
    }
    const [, noteId, , draftId] = /^\/notes\/([^/]+)(\/conflicts\/(\d+))?/u.exec(path) ?? [];
    if (draftId !== undefined) return json({ draft: draft(noteId!, Number(draftId)), content: "mine" });
    const { mutationId, sourceHash, content } = body;
    if (typeof mutationId !== "string") {
      const note = this.notes.find((known) => known.noteId === noteId);
      return note === undefined ? undefined : json({ meta: note, content: this.texts.get(note.noteId) });
    }
    if (path.endsWith("/restore")) return json({ error: { code: "not_implemented" } }, 501);
    const id = noteId ?? String(body["noteId"]);
    if (typeof content !== "string" || typeof sourceHash !== "string") {
      this.notes = this.notes.filter((note) => note.noteId !== id);
      return json({ mutationId, outcome: { state: "accepted", result: null } });
    }
    const old = this.notes.find((note) => note.noteId === id);
    if (this.conflict && old !== undefined) {
      const current = { meta: old, content: this.texts.get(id) };
      return json({ mutationId, outcome: { state: "conflict", current, draft: draft(id, 7) } });
    }
    const saved: V2NoteMeta = {
      noteId: id,
      path: typeof body["path"] === "string" ? body["path"] : old?.path ?? "a.md",
      title: "from the server",
      tags: [],
      revision: (old?.revision ?? 0) + 1,
      sourceHash,
      diskHash: sourceHash.replace("v3", "v2"),
      sourceHashFormatVersion: 3,
      diskHashFormatVersion: 2,
      updatedAtMs: 9,
    };
    this.store(saved, content);
    return json({ mutationId, outcome: { state: "accepted", result: saved } });
  }
}

function draft(noteId: string, draftId: number) {
  const hash = `blake3-v3:${"0".repeat(64)}`;
  return { draftId, noteId, baseRevision: 1, baseSourceHash: hash, sourceHash: hash, createdAtMs: 1 };
}

type Seen = { asides: string[]; continued: string[][]; events: string[]; conflicts: V2MutationOutcome[]; restarts: number; errors: unknown[]; sync: SyncStatus[] };

function follow(client: V2VaultClient): Seen {
  const seen: Seen = { asides: [], continued: [], events: [], conflicts: [], restarts: 0, errors: [], sync: [] };
  const handlers: V2EventHandlers = {
    onEvent: ({ update }) => {
      if (update.kind === "noteChanged") seen.events.push(`changed ${update.note.noteId} ${update.note.revision}`);
      else if (update.kind === "noteDeleted") seen.events.push(`deleted ${update.noteId}`);
      else seen.events.push(update.kind);
    },
    onResync: ({ notes }) => {
      seen.events.push(`resync ${notes.length}`);
    },
    onConflict: (outcome, aside) => {
      seen.events.push("conflict");
      seen.conflicts.push(outcome);
      seen.asides.push(aside);
    },
    onContinued: (deletedNoteId, successor) => {
      seen.continued.push([deletedNoteId, successor.noteId]);
    },
    onRestart: () => {
      seen.restarts += 1;
    },
    onError: (error) => {
      seen.errors.push(error);
    },
    onSyncStatus: (status) => {
      seen.sync.push(status);
    },
  };
  client.connectEvents(0, handlers);
  return seen;
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds < 10_000) return soon();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve());
  });
}

function openVault(server: FakeServer, tabs = NO_TABS, store = IndexedDbSyncStore.of(VAULT)): LocalVault {
  return new LocalVault({
    network: createV2ApiClient({ fetch: server.fetch }),
    vault: VAULT,
    store,
    tabs,
    wait,
    newId: () => crypto.randomUUID().replaceAll("-", ""),
    now: () => 5,
    keepHunt: () => undefined,
  });
}

/** Leaves a copy of the server's notes in this browser, as an earlier visit does. */
async function visit(server: NoteServer) {
  const vault = openVault(server);
  await vault.client.bootstrap();
  follow(vault.client);
  const store = IndexedDbSyncStore.of(VAULT);
  let complete = false;
  while (!complete) {
    await soon();
    const { notes } = await store.load();
    complete = server.notes.every(({ noteId }) => (notes.get(noteId)?.base ?? null) !== null);
  }
  await store.close();
  await vault.close();
}

async function saving(note: V2NoteMeta, content: string, mutationId = MUTATION) {
  const { revision, sourceHash, diskHash } = note;
  return {
    mutationId,
    content,
    sourceHash: await canonicalSourceHash(content),
    precondition: { baseRevision: revision, baseSourceHash: sourceHash, baseDiskHash: diskHash },
  };
}

describe("the offline copy of a vault", () => {
  let server = new NoteServer();
  const opened: LocalVault[] = [];

  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    server = new NoteServer();
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((vault) => vault.close()));
    vi.unstubAllGlobals();
  });

  function open(tabs = NO_TABS, store = IndexedDbSyncStore.of(VAULT)): V2VaultClient {
    const vault = openVault(server, tabs, store);
    opened.push(vault);
    return vault.client;
  }

  it("searches the copy while the server is unreachable, new text included", async () => {
    const one = await server.put("n1", 1, "Bloom the paprika");
    await server.put("n2", 1, "Salt the beans");
    await visit(server);
    server.online = false;
    const client = open();
    await client.bootstrap();
    const seen = follow(client);
    const find = async (words: string) => {
      const { candidates, offline } = await client.findClues({ fragments: [words], close: [], dropped: [], limit: 10 });
      return { found: candidates.map(({ noteId, phrase }) => [noteId, phrase?.text]), offline };
    };
    await expect(find("paprika")).resolves.toStrictEqual({ found: [["n1", "Bloom the paprika"]], offline: true });
    await until(() => seen.sync.at(-1)?.offline === true);
    await expect(find("beans")).resolves.toStrictEqual({ found: [["n2", "Salt the beans"]], offline: true });
    await client.saveNote("n1", await saving(one, "Bloom the cumin"));
    await expect(find("paprika")).resolves.toStrictEqual({ found: [], offline: true });
    await expect(find("cumin")).resolves.toStrictEqual({ found: [["n1", "Bloom the cumin"]], offline: true });
    const { mutationId, precondition } = await saving((await client.openNote("n2")).meta, "");
    await client.renameNote("n2", { mutationId, precondition, path: "chickpeas.md" });
    await expect(find("chickpeas")).resolves.toStrictEqual({ found: [["n2", "Salt the beans"]], offline: true });
  });

  it("leaves a search to the server while it answers", async () => {
    await server.put("n1", 1, "Bloom the paprika");
    await visit(server);
    const client = open();
    await client.bootstrap();
    await expect(client.findClues({ fragments: ["paprika"], close: [], dropped: [], limit: 10 })).rejects.toBeInstanceOf(Error);
    expect(server.bodies.some(({ path }) => path === "/search/clues")).toBeTruthy();
  });

  it("shows, saves and creates notes offline and delivers them later", async () => {
    const one = await server.put("n1", 1, "one");
    await visit(server);
    server.online = false;
    const client = open();
    const { notes, epoch } = await client.bootstrap();
    expect(epoch).toBe("epoch-1");
    expect(notes).toMatchObject([one]);
    await expect(client.openNote("n1")).resolves.toMatchObject({ content: "one" });

    const request = await saving(one, "# Two\n\n#idea");
    await expect(client.saveNote("n1", request)).resolves.toMatchObject({
      mutationId: MUTATION,
      outcome: { state: "accepted", result: { noteId: "n1", title: "Two", sourceHash: request.sourceHash } },
    });
    const create = { mutationId: MUTATION, path: "new.md", content: "new", sourceHash: await canonicalSourceHash("new") };
    const first = await client.createNote(create);
    await expect(client.createNote(create)).resolves.toStrictEqual(first);
    expect(first).toMatchObject({ outcome: { result: { path: "new.md", title: "new", revision: 0 } } });

    follow(client);
    server.online = true;
    await until(() => server.notes.length === 2 && server.texts.get("n1") === "# Two\n\n#idea");
    expect([...server.texts.values()].toSorted()).toStrictEqual(["# Two\n\n#idea", "new"]);
  });

  it("tells the app how many notes the server is behind and whether it answers", async () => {
    const one = await server.put("n1", 1, "one");
    const two = await server.put("n2", 1, "two");
    await visit(server);
    server.online = false;
    const client = open();
    await client.bootstrap();
    await client.saveNote("n1", await saving(one, "unsent"));
    const seen = follow(client);
    expect(seen.sync).toStrictEqual([{ offline: false, unsentNotes: 1 }]);
    await until(() => seen.sync.at(-1)?.offline === true);
    const { mutationId, precondition } = await saving(two, "");
    await client.deleteNote("n2", { mutationId, precondition });
    expect(seen.sync.at(-1)).toStrictEqual({ offline: true, unsentNotes: 2 });
    server.online = true;
    await until(() => seen.sync.at(-1)?.unsentNotes === 0);
    expect(seen.sync.at(-1)).toStrictEqual({ offline: false, unsentNotes: 0 });
    expect(server.notes).toMatchObject([{ noteId: "n1" }]);
    expect(server.texts.get("n1")).toBe("unsent");
  });

  it("tells the app what changes on the server, and not what the app did itself", async () => {
    await server.put("n1", 1, "one");
    await server.put("n2", 1, "two");
    await server.put("n3", 1, "three");
    await visit(server);
    const client = open();
    const { notes } = await client.bootstrap();
    const seen = follow(client);
    await until(() => server.requests.filter((request) => request.includes("/events")).length === 2);
    const third = notes.find(({ noteId }) => noteId === "n3")!;
    const { mutationId, precondition } = await saving(third, "");
    await client.deleteNote("n3", { mutationId, precondition });
    server.change(await server.put("n1", 2, "one, changed"));
    server.remove("n2");
    await until(() => seen.events.length === 2 && server.notes.length === 1);
    await soon();
    expect(seen.events.toSorted()).toStrictEqual(["changed n1 2", "deleted n2"]);
    await expect(client.openNote("n1")).resolves.toMatchObject({ content: "one, changed" });
  });

  it("deletes a note only while the tab shows its latest text", async () => {
    const one = await server.put("n1", 1, "one");
    await visit(server);
    const client = open();
    await client.bootstrap();
    const seen = follow(client);
    await until(() => server.requests.filter((request) => request.includes("/events")).length === 2);
    const two = await server.put("n1", 2, "two, from another device");
    server.change(two);
    await until(() => seen.events.includes("changed n1 2"));
    const older = await saving(one, "");
    await expect(client.deleteNote("n1", older)).rejects.toMatchObject({ kind: { code: "source_hash_mismatch" } });
    await expect(client.openNote("n1")).resolves.toMatchObject({ content: "two, from another device" });
    const current = await saving(two, "");
    await expect(client.deleteNote("n1", current)).resolves.toMatchObject({ outcome: { state: "accepted" } });
    await until(() => server.notes.length === 0);
  });

  it("keeps text saved over a note that was deleted elsewhere as a new note", async () => {
    const one = await server.put("n1", 1, "one");
    await visit(server);
    const client = open();
    await client.bootstrap();
    const seen = follow(client);
    await until(() => server.requests.filter((request) => request.includes("/events")).length === 2);
    server.remove("n1");
    await until(() => seen.events.includes("deleted n1"));
    await client.saveNote("n1", await saving(one, "still typing"));
    await until(() => server.notes.length === 1);
    expect(server.notes[0]!.noteId).toBe(MUTATION.replaceAll("-", ""));
    expect([...server.texts.values()]).toContain("still typing");
    expect(seen.continued).toStrictEqual([["n1", MUTATION.replaceAll("-", "")]]);
  });

  it("reports a conflict once, and again after a restart until the person answers it", async () => {
    const one = await server.put("n1", 1, "one");
    await visit(server);
    server.conflict = true;
    const client = open();
    await client.bootstrap();
    const seen = follow(client);
    await until(() => server.requests.filter((request) => request.includes("/events")).length === 2);
    const theirs = await server.put("n1", 2, "theirs");
    await client.saveNote("n1", await saving(one, "mine"));
    await until(() => seen.conflicts.length === 1);
    expect(seen.conflicts[0]).toMatchObject({ current: { content: "theirs" }, draft: { draftId: 7 } });
    expect(seen.asides).toStrictEqual(["mine"]);
    expect(seen.events[0]).toBe("conflict");
    await opened.pop()!.close();

    server.conflict = false;
    const later = open();
    await later.bootstrap();
    const again = follow(later);
    await until(() => again.conflicts.length === 1);
    await later.saveNote("n1", await saving(theirs, "both"));
    await until(() => server.texts.get("n1") === "both");
    await opened.pop()!.close();
    await expect(IndexedDbSyncStore.of(VAULT).load()).resolves.toMatchObject({
      notes: new Map([["n1", { conflictDrafts: [] }]]),
    });
  });

  it("asks the app to start again when the server was restored from a backup", async () => {
    await server.put("n1", 1, "one");
    await visit(server);
    server.epoch = "epoch-2";
    const client = open();
    await client.bootstrap();
    const seen = follow(client);
    await until(() => seen.restarts > 0);
    server.change(await server.put("n1", 2, "two"));
    await soon();
    expect(seen).toMatchObject({ restarts: 1, events: [] });
    await expect(client.bootstrap()).resolves.toMatchObject({ epoch: "epoch-2" });
  });

  it("restores a revision over the version that the server made of the last save", async () => {
    const one = await server.put("n1", 1, "one");
    await visit(server);
    const client = open();
    await client.bootstrap();
    follow(client);
    const save = await saving(one, "two");
    await client.saveNote("n1", save);
    const precondition = { ...save.precondition, baseSourceHash: save.sourceHash };
    await expect(client.restoreRevision("n1", 1, { mutationId: MUTATION, precondition })).rejects.toMatchObject({ status: 501 });
    expect(server.bodies.find(({ path }) => path.endsWith("/restore"))?.body).toMatchObject({
      precondition: { baseRevision: 2, baseSourceHash: save.sourceHash },
    });
  });

  it("shows in one tab what another tab wrote", async () => {
    const one = await server.put("n1", 1, "one");
    await visit(server);
    server.online = false;
    const listeners: ((noteIds: string[]) => void)[] = [];
    const tab = (other: number): TabChannel => ({
      send: (noteIds) => listeners[other]?.(noteIds),
      listen: (onWrite) => {
        listeners.push(onWrite);
      },
      close: () => undefined,
    });
    const first = open(tab(1));
    const second = open(tab(0));
    await first.bootstrap();
    await second.bootstrap();
    const seen = follow(second);
    await first.saveNote("n1", await saving(one, "typed in the first tab"));
    await until(() => seen.events.length > 0);
    await expect(second.openNote("n1")).resolves.toMatchObject({ content: "typed in the first tab" });
  });

  it("uses the server alone when the browser's storage fails", async () => {
    const one = await server.put("n1", 1, "one");
    const store = IndexedDbSyncStore.of(VAULT);
    const client = open(NO_TABS, store);
    await client.bootstrap();
    const seen = follow(client);
    await until(() => server.requests.some((request) => request.includes("/events")));
    vi.spyOn(store, "transact").mockRejectedValue(new ClientStorageFailureError("quota", "full"));
    await expect(client.saveNote("n1", await saving(one, "two"))).resolves.toMatchObject({
      outcome: { state: "accepted", result: { revision: 2 } },
    });
    expect(server.bodies.at(-1)?.body).toMatchObject({ merge: true });
    await until(() => server.requests.filter((request) => request.includes("/events")).length === 2);
    server.change(await server.put("n1", 3, "three"));
    await until(() => seen.events.includes("changed n1 3"));
    expect(seen.errors).toStrictEqual([]);
  });

  it("deletes the copy at logout only when the server has everything in it", async () => {
    const one = await server.put("n1", 1, "one");
    const logout = createV2ApiClient({ fetch: server.fetch });
    const local = createLocalApi({ ...logout, auth: { ...logout.auth, logout: () => Promise.resolve() } });
    await visit(server);
    server.online = false;
    const copies = async () => (await indexedDB.databases()).filter(({ name }) => name === IndexedDbSyncStore.of(VAULT).name);
    const client = local.forVault("server-1", "vault-1");
    await client.bootstrap();
    await client.saveNote("n1", await saving(one, "unsent"));
    await local.auth.logout();
    await expect(copies()).resolves.toHaveLength(1);

    server.online = true;
    const sender = openVault(server);
    await sender.client.bootstrap();
    follow(sender.client);
    await until(() => server.texts.get("n1") === "unsent");
    await soon();
    await sender.close();
    await local.auth.logout();
    await expect(copies()).resolves.toHaveLength(0);
  });
});

describe("the title of a note that the server has not seen", () => {
  it.each([
    ["a/b.md", "text\n  # First \n# Second", "First"],
    ["a/b.md", "#not a heading\n# \n", "b"],
    ["a/ .md", "", "Untitled"],
    ["a/x.y.md", "", "x.y"],
  ])("of %s with %j is %s", (path, content, title) => {
    expect(titleOf(path, content)).toBe(title);
  });
});
