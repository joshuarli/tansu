import { describe, expect, it } from "vitest";

import { createV2ApiClient } from "../app/v2-api.ts";
import { serverInstanceId, vaultId } from "../app/identity.ts";
import { canonicalSourceHash } from "../source-hash.ts";
import type { V2NoteMeta, V2ServerEvent } from "../types.generated.ts";
import { SyncEngine, type SyncEnd } from "./engine.ts";
import { MemorySyncStore, type SyncStore } from "./store.ts";

const HEADERS = { "X-Tansu-Api-Version": "2", "X-Tansu-Build-Id": "test" };

type Reply = (path: string, body: Record<string, unknown>) => Response | undefined;

/** A vault without notes that answers with `reply` first and keeps its event stream open. */
class FakeServer {
  notes: V2NoteMeta[] = [];
  epoch = "epoch-1";
  readonly requests: string[] = [];
  private events: ReadableStreamDefaultController<Uint8Array> | null = null;

  constructor(private readonly reply: Reply) {}

  send(event: V2ServerEvent) {
    this.events?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^.*\/vaults\/vault-1/u, "");
    this.requests.push(`${init?.method ?? "GET"} ${path}`);
    const reply = this.reply(path, typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {});
    if (reply !== undefined) return reply;
    if (!path.startsWith("/events")) return json(bootstrap(this.notes, this.epoch));
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.events = controller;
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("stopped", "AbortError")));
      },
    });
    return new Response(stream, { headers: { ...HEADERS, "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

function bootstrap(notes: V2NoteMeta[], epoch: string) {
  return {
    vault: { vaultId: "vault-1", name: "Notes", error: null },
    epoch,
    eventVersion: 0,
    notes,
    settings: {
      excludedFolders: [],
      searchTitleWeight: 3,
      searchHeadingWeight: 2,
      searchTagWeight: 2,
      searchContentWeight: 1,
      recencyBoost: 0,
      autosaveDelayMs: 900,
      undoStackMax: 100,
      imageWebpQuality: 0.8,
      searchJournal: false,
    },
    searchStatus: { dirty: false, degraded: false, unindexedOversizeNotes: 0 },
    skippedEntries: [],
  };
}

async function meta(noteId: string, revision: number, text: string): Promise<V2NoteMeta> {
  const sourceHash = await canonicalSourceHash(text);
  return {
    noteId,
    path: "a.md",
    title: "a",
    tags: [],
    revision,
    sourceHash,
    diskHash: sourceHash.replace("v3", "v2"),
    sourceHashFormatVersion: 3,
    diskHashFormatVersion: 2,
    updatedAtMs: revision,
  };
}

const soon = () => new Promise<void>((resolve) => { setTimeout(resolve, 1); });

async function running(
  server: FakeServer,
  use: (engine: SyncEngine, end: Promise<SyncEnd>) => Promise<void>,
  wait: () => Promise<void> = soon,
  store: SyncStore = new MemorySyncStore(),
) {
  let ids = 0;
  const engine = await SyncEngine.open({
    store,
    api: createV2ApiClient({ fetch: server.fetch }),
    vault: { serverInstanceId: serverInstanceId("server-1"), vaultId: vaultId("vault-1") },
    wait,
    newId: () => {
      ids += 1;
      return `id-${ids}`;
    },
  });
  const stop = new AbortController();
  const end = engine.run(stop.signal);
  try {
    await use(engine, end);
  } finally {
    stop.abort();
    await end;
  }
}

async function until(done: () => boolean) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (done()) return;
    await new Promise((resolve) => { setTimeout(resolve, 2); });
  }
  throw new Error("the engine did not get there");
}

describe("the sync engine", () => {
  it("asks the server to merge an edit of a text that a newer server version replaced", async () => {
    const texts = ["one", "two"];
    const saves: Record<string, unknown>[] = [];
    const server = new FakeServer((path, body) => {
      if (path === "/notes/contents") {
        return json({ documents: [{ meta: server.notes[0], content: texts[server.notes[0]!.revision - 1] }], unavailable: [] });
      }
      if (path !== "/notes/n1") return undefined;
      saves.push(body);
      return json({ error: { code: "internal", requestId: "r1" } }, 500);
    });
    server.notes = [await meta("n1", 1, "one")];
    await running(server, async (engine) => {
      const shown = await canonicalSourceHash("one");
      await until(() => engine.unsettled().length === 0 && engine.visibleNotes().length === 1);
      const newer = await meta("n1", 2, "two");
      server.notes = [newer];
      server.send({ eventVersion: 1, resyncRequired: false, update: { kind: "noteChanged", note: newer } });
      await until(() => engine.note("n1")?.base?.revision === 2);
      await expect(engine.edit("n1", shown, "one, edited")).resolves.toBe("n1");
      await until(() => saves.length > 0);
      expect(saves[0]).toMatchObject({ content: "one, edited", merge: true, precondition: { baseSourceHash: shown } });
      await expect(engine.edit("n1", shown, "one, edited elsewhere")).resolves.toBeNull();
      await expect(engine.text("n1")).resolves.toBe("one, edited");
    });
  });

  it("takes the file's text when a create conflicts with another program", async () => {
    const found = await meta("id-1", 2, "from elsewhere");
    const server = new FakeServer((path, body) => {
      if (path !== "/notes") return undefined;
      const { mutationId, sourceHash } = body;
      server.notes = [found];
      return json({
        mutationId,
        outcome: {
          state: "conflict",
          current: { meta: found, content: "from elsewhere" },
          draft: { draftId: 3, noteId: "id-1", baseRevision: 1, baseSourceHash: sourceHash, sourceHash, createdAtMs: 1 },
        },
      });
    });
    await running(server, async (engine) => {
      const noteId = await engine.create("a.md", "mine");
      await until(() => engine.unsettled().length === 0);
      await expect(engine.text(noteId)).resolves.toBe("from elsewhere");
      expect(engine.note(noteId)?.conflictDrafts).toStrictEqual([3]);
    });
  });

  it("keeps trying while a proxy answers for a restarting server", async () => {
    let failures = 2;
    const server = new FakeServer(() => {
      failures -= 1;
      return failures < 0 ? undefined : new Response("<h1>Bad gateway</h1>", { status: 502 });
    });
    await running(server, async () => {
      await until(() => server.requests.some((request) => request.includes("/events")));
      expect(failures).toBeLessThan(0);
    });
  });

  it("reports a retry timer that fails", async () => {
    const server = new FakeServer((path) =>
      path === "/notes" ? json({ error: { code: "internal", requestId: "r1" } }, 500) : undefined);
    await running(server, async (engine, end) => {
      await engine.create("a.md", "mine");
      await expect(end).resolves.toMatchObject({ reason: "incompatible", error: new Error("no timer") });
    }, () => Promise.reject(new Error("no timer")));
  });

  it("leaves a change alone that another tab has delivered", async () => {
    const store = new MemorySyncStore();
    const created = await meta("id-1", 1, "mine");
    let creates = 0;
    const server = new FakeServer((path, body) => {
      if (path !== "/notes") return undefined;
      creates += 1;
      if (creates === 1) return json({ error: { code: "internal", requestId: "r1" } }, 500);
      server.notes = [created];
      return json({ mutationId: body["mutationId"], outcome: { state: "accepted", result: created } });
    });
    const retry = Promise.withResolvers<null>();
    await running(server, async (first) => {
      await first.create("a.md", "mine");
      await until(() => creates === 1);
      await running(server, async (second) => {
        await until(() => second.unsettled().length === 0);
      }, soon, store);
      expect(first.unsettled()).toHaveLength(1);
      retry.resolve(null);
      await until(() => first.unsettled().length === 0);
      expect(first.note("id-1")).toMatchObject({ sending: null, local: null, server: { state: "live" } });
      expect(creates).toBe(2);
    }, async () => { await retry.promise; }, store);
  });

  it("starts a new session when another tab has entered a new epoch", async () => {
    const store = new MemorySyncStore();
    const server = new FakeServer((path, body) => {
      if (path !== "/notes") return undefined;
      return json({ mutationId: body["mutationId"], outcome: { state: "accepted", result: server.notes[0] } });
    });
    const sessions = () => server.requests.filter((request) => request.includes("/events")).length;
    await running(server, async (first) => {
      await until(() => sessions() === 1);
      server.epoch = "epoch-2";
      await running(server, () => until(() => sessions() === 2), soon, store);
      server.notes = [await meta("id-1", 1, "mine")];
      await first.create("a.md", "mine");
      await until(() => first.unsettled().length === 0);
      expect(sessions()).toBe(3);
      await expect(store.load()).resolves.toMatchObject({ epoch: "epoch-2" });
    }, soon, store);
  });

  it("stops when the session has ended", async () => {
    const server = new FakeServer(() => json({ error: { code: "auth_required" } }, 401));
    await running(server, async (_engine, end) => {
      await expect(end).resolves.toMatchObject({ reason: "signedOut" });
    });
  });
});
