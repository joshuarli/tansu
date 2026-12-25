import * as nodeBuffer from "node:buffer";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { V2NoteMeta } from "../types.generated.ts";
import { ClientStorageFailureError } from "./browser-storage.ts";
import { serverInstanceId, vaultId } from "./identity.ts";
import { photoPath, PhotoQueue, type PhotoQueueOptions } from "./photo-queue.ts";
import { IndexedDbPhotoStore } from "./photo-store.ts";
import { V2ApiError, type V2VaultClient } from "./v2-api.ts";
import { SharedLockManager } from "./workspace-ownership.ts";

const IDENTITY = { serverInstanceId: serverInstanceId("server"), vaultId: vaultId("vault") };
const TAKEN = new Date(2026, 11, 24, 9, 5).getTime();
const queues: PhotoQueue[] = [];

type CreateRequest = Parameters<V2VaultClient["createNote"]>[0];

function photo(name: string, type = "image/jpeg"): File {
  return new File([name], name, { type, lastModified: TAKEN });
}

function meta({ mutationId, path, sourceHash }: CreateRequest): V2NoteMeta {
  return { noteId: mutationId, path, title: path, tags: [], revision: 1, sourceHash, diskHash: sourceHash, updatedAtMs: 1 } as unknown as V2NoteMeta;
}

function server() {
  const notes = new Map<string, CreateRequest>();
  return {
    notes,
    uploadImage: vi.fn(async (mutationId: string, _image: Blob) => ({
      mutationId, name: `z-images/${mutationId}.webp`, markdown: `![[z-images/${mutationId}.webp]]`,
    })),
    createNote: vi.fn(async (request: CreateRequest) => {
      notes.set(request.mutationId, request);
      return { mutationId: request.mutationId, outcome: { state: "accepted" as const, result: meta(request) } };
    }),
  };
}

function open(client: ReturnType<typeof server>, change: Partial<PhotoQueueOptions> = {}): PhotoQueue {
  const queue = new PhotoQueue({
    store: new IndexedDbPhotoStore(IDENTITY),
    client,
    lock: null,
    toWebp: async (image) => new Blob([await image.text(), " as webp"], { type: "image/webp" }),
    newId: () => crypto.randomUUID(),
    usedPaths: () => [...client.notes.values()].map(({ path }) => path),
    onChange: () => undefined,
    onNotStored: () => undefined,
    onSaved: () => undefined,
    onFailure: (error) => {
      throw error;
    },
    ...change,
  });
  queues.push(queue);
  return queue;
}

const states = (queue: PhotoQueue) => queue.shown.map(({ name, state }) => `${name} ${state}`);
const settled = (queue: PhotoQueue, expected: string[]) => vi.waitFor(() => expect(states(queue)).toStrictEqual(expected));

describe("adding many photos", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("Blob", nodeBuffer.Blob);
    vi.stubGlobal("File", nodeBuffer.File);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:photo");
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
  });

  afterEach(() => {
    for (const queue of queues.splice(0)) queue.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("makes each photo a note of its own, in the order they were chosen", async () => {
    const client = server();
    const queue = open(client);
    const adding = queue.add([photo("a.jpg"), photo("b.jpg")]);
    expect(states(queue)).toStrictEqual(["a.jpg copying", "b.jpg copying"]);
    await adding;
    await settled(queue, ["a.jpg saved", "b.jpg saved"]);
    expect([...client.notes.values()].map(({ path }) => path)).toStrictEqual([
      "imports/Photo 2026-12-24 at 09.05.md",
      "imports/Photo 2026-12-24 at 09.05 2.md",
    ]);
    const [image] = client.uploadImage.mock.calls.map((call) => call[1]);
    expect(image?.type).toBe("image/webp");
    const [first] = client.notes.values();
    expect(first?.content).toMatch(/^!\[\[z-images\/.+\.webp\]\]\n$/u);
  });

  it("goes on after the app was closed, and repeats the same requests", async () => {
    const client = server();
    client.createNote.mockReturnValue(new Promise(() => undefined));
    const before = open(client);
    await before.add([photo("a.jpg"), photo("b.jpg")]);
    await vi.waitFor(() => expect(client.createNote).toHaveBeenCalledTimes(1));
    before.stop();
    const again = server();
    const after = open(again, { usedPaths: () => ["imports/photo 2026-12-24 at 09.05.md"] });
    after.start();
    await settled(after, ["a.jpg saved", "b.jpg saved"]);
    expect(again.createNote.mock.calls[0]).toStrictEqual([client.createNote.mock.calls[0]![0], expect.any(AbortSignal)]);
    expect(again.uploadImage).toHaveBeenCalledTimes(1);
    const later = open(server());
    later.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(states(later)).toStrictEqual([]);
  });

  it("waits while the server is away, and goes on once the connection returns", async () => {
    const client = server();
    client.uploadImage.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const queue = open(client);
    await queue.add([photo("a.jpg")]);
    await vi.waitFor(() => expect(queue.isStalled).toBeTruthy());
    expect(states(queue)).toStrictEqual(["a.jpg waiting"]);
    window.dispatchEvent(new Event("online"));
    await settled(queue, ["a.jpg saved"]);
    expect(queue.isStalled).toBeFalsy();
    expect(client.uploadImage.mock.calls[0]![0]).toBe(client.uploadImage.mock.calls[1]![0]);
  });

  it("sets a photo aside that cannot be opened or that the server refuses, and adds the others", async () => {
    const client = server();
    client.uploadImage.mockRejectedValueOnce(new V2ApiError("too large", 413, null));
    const toWebp = vi.fn(async (image: Blob) => {
      if (await image.text() === "b.heic") throw new DOMException("cannot decode", "InvalidStateError");
      return new Blob([image], { type: "image/webp" });
    });
    const queue = open(client, { toWebp });
    await queue.add([photo("a.jpg"), photo("b.heic"), photo("c.jpg")]);
    await settled(queue, ["a.jpg refused", "b.heic unreadable", "c.jpg saved"]);
    await queue.retryProblems();
    await settled(queue, ["a.jpg saved", "b.heic unreadable", "c.jpg saved"]);
    await queue.dropProblems();
    expect(states(queue)).toStrictEqual(["a.jpg saved", "c.jpg saved"]);
    queue.forgetSaved();
    expect(queue.shown).toStrictEqual([]);
  });

  it("lets the others pass a photo that the server keeps failing on", async () => {
    const client = server();
    const upload = client.uploadImage.getMockImplementation()!;
    let first: string | undefined;
    client.uploadImage.mockImplementation(async (mutationId, image) => {
      first ??= mutationId;
      if (mutationId === first) throw new V2ApiError("broken", 500, null);
      return upload(mutationId, image);
    });
    const queue = open(client);
    await queue.add([photo("a.jpg"), photo("b.jpg")]);
    await vi.waitFor(() => {
      queue.start();
      expect(states(queue)).toStrictEqual(["a.jpg refused", "b.jpg saved"]);
    });
    expect(queue.isStalled).toBeFalsy();
  });

  it("converts a chosen WebP photo too, and only once", async () => {
    const client = server();
    client.createNote.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const toWebp = vi.fn(async (image: Blob) => image);
    const queue = open(client, { toWebp });
    await queue.add([photo("a.webp", "image/webp")]);
    await vi.waitFor(() => expect(queue.isStalled).toBeTruthy());
    queue.start();
    await settled(queue, ["a.webp saved"]);
    expect(toWebp).toHaveBeenCalledTimes(1);
  });

  it("stops when the session has ended, and keeps the photos", async () => {
    const client = server();
    const ended = new V2ApiError("Sign in", 401, { code: "auth_required" });
    client.uploadImage.mockRejectedValueOnce(ended);
    const onFailure = vi.fn();
    const queue = open(client, { onFailure });
    await queue.add([photo("a.jpg")]);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledWith(ended));
    expect(states(queue)).toStrictEqual(["a.jpg waiting"]);
    queue.start();
    await settled(queue, ["a.jpg saved"]);
  });

  it("says how many photos the browser could not store", async () => {
    const client = server();
    const store = new IndexedDbPhotoStore(IDENTITY);
    const put = store.put.bind(store);
    vi.spyOn(store, "put").mockImplementation(async (stored, image) => {
      if (stored.name === "b.jpg") throw new ClientStorageFailureError("quota", "full");
      await put(stored, image);
    });
    const onNotStored = vi.fn();
    const queue = open(client, { store, onNotStored });
    await queue.add([photo("a.jpg"), photo("b.jpg"), photo("c.jpg")]);
    expect(onNotStored).toHaveBeenCalledWith(2, expect.any(ClientStorageFailureError));
    await settled(queue, ["a.jpg saved"]);
  });

  it("lets one tab send at a time, and shows in both what became a note", async () => {
    const client = server();
    const manager = new SharedLockManager();
    const lock = { manager, name: "photos" };
    const first = open(client, { lock });
    const second = open(client, { lock });
    await Promise.all([first.add([photo("a.jpg"), photo("b.jpg")]), second.add([photo("c.jpg")])]);
    await vi.waitFor(() => expect(client.notes.size).toBe(3));
    await vi.waitFor(() => expect([...states(first), ...states(second)].every((line) => line.endsWith("saved"))).toBeTruthy());
    expect(client.createNote).toHaveBeenCalledTimes(3);
  });
});

describe("the name of a photo's note", () => {
  it("skips the paths in use, whatever their case", () => {
    expect(photoPath(TAKEN, [])).toBe("imports/Photo 2026-12-24 at 09.05.md");
    expect(photoPath(TAKEN, ["Imports/photo 2026-12-24 at 09.05.md", "imports/Photo 2026-12-24 at 09.05 2.md"]))
      .toBe("imports/Photo 2026-12-24 at 09.05 3.md");
  });
});
