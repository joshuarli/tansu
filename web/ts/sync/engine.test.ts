import { describe, expect, it } from "vitest";

import { createV2ApiClient } from "../app/v2-api.ts";
import { serverInstanceId, vaultId } from "../app/identity.ts";
import { canonicalSourceHash } from "../source-hash.ts";
import { SyncEngine, type SyncEnd } from "./engine.ts";
import { FakeServer, json, meta, soon, until } from "./fake-server.ts";
import { MemorySyncStore, type SyncStore } from "./store.ts";

async function running(
  server: Pick<FakeServer, "fetch">,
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

/** Holds the answer to a request until the gate with the last part of its path opens. */
function answering(server: FakeServer, gates: Record<string, Promise<null>>): typeof fetch {
  return async (input, init) => {
    const response = await server.fetch(input, init);
    const stopped = new Promise<null>((resolve) => { init?.signal?.addEventListener("abort", () => resolve(null)); });
    await Promise.race([gates[String(input).replace(/^.*\//u, "")], stopped]);
    return response;
  };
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

  it("delivers a change when every event stream breaks", async () => {
    const server = new FakeServer((path) =>
      path.startsWith("/events") ? new Response("<h1>Blocked</h1>", { status: 502 }) : undefined);
    const slow: typeof fetch = async (input, init) => {
      if (init?.method === "POST") {
        await soon();
        init.signal?.throwIfAborted();
        if (String(input).endsWith("/notes/contents")) {
          return json({ documents: [{ meta: server.notes[0], content: "mine" }], unavailable: [] });
        }
        const { mutationId } = JSON.parse(String(init.body)) as { mutationId: string };
        const created = await meta("id-1", 1, "mine");
        server.notes = [created];
        return json({ mutationId, outcome: { state: "accepted", result: created } });
      }
      return server.fetch(input, init);
    };
    await running({ fetch: slow }, async (engine) => {
      await engine.create("a.md", "mine");
      await until(() => engine.unsettled().length === 0);
      expect(engine.note("id-1")?.server.state).toBe("live");
    }, () => new Promise((resolve) => { setTimeout(resolve, 50); }));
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
      if (path === "/notes/contents") return json({ documents: [{ meta: created, content: "mine" }], unavailable: [] });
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

  it("keeps a note that another tab has edited since this tab showed it", async () => {
    const store = new MemorySyncStore();
    const server = new FakeServer(() => json({ error: { code: "internal", requestId: "r1" } }, 500));
    await running(server, async (first) => {
      await first.create("a.md", "one");
      await running(server, async (second) => {
        await first.edit("id-1", await canonicalSourceHash("one"), "one, edited");
        await expect(second.remove("id-1", await canonicalSourceHash("one"))).resolves.toBeFalsy();
        await expect(second.text("id-1")).resolves.toBe("one, edited");
        await expect(second.remove("id-1", await canonicalSourceHash("one, edited"))).resolves.toBeTruthy();
        expect(second.visibleNotes()).toHaveLength(0);
      }, soon, store);
    }, soon, store);
  });

  it("keeps a new note deleted when another tab renames it before it shows the delete", async () => {
    const store = new MemorySyncStore();
    let taken = false;
    const server = new FakeServer((path) => {
      if (path !== "/notes") return undefined;
      return taken
        ? json({ error: { code: "path_collision", path: "a.md" } }, 409)
        : json({ error: { code: "internal", requestId: "r1" } }, 500);
    });
    await running(server, async (first) => {
      await first.create("a.md", "one");
      await until(() => server.requests.includes("POST /notes"));
      await running(server, async (second) => {
        await first.remove("id-1", await canonicalSourceHash("one"));
        await second.rename("id-1", "b.md");
        taken = true;
        await until(() => first.unsettled().length === 0 && second.unsettled().length === 0);
        expect(second.visibleNotes()).toHaveLength(0);
      }, soon, store);
    }, soon, store);
  });

  it("starts a new session when another tab has entered a new epoch", async () => {
    const store = new MemorySyncStore();
    const server = new FakeServer((path, body) => {
      if (path === "/notes/contents") {
        return json({ documents: [{ meta: server.notes[0], content: "mine" }], unavailable: [] });
      }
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

  it("shows the restored text and keeps the draft of the lost text that conflicts with it", async () => {
    const store = new MemorySyncStore();
    let text = "lost";
    const server = new FakeServer((path) => {
      if (path === "/notes/n1/recover") {
        const { sourceHash } = server.notes[0]!;
        const draft = { draftId: 4, noteId: "n1", baseRevision: 0, baseSourceHash: sourceHash, sourceHash, createdAtMs: 1 };
        return json({ outcome: "conflict", current: { meta: server.notes[0], content: text }, draft });
      }
      if (path !== "/notes/contents") return undefined;
      return json({ documents: [{ meta: server.notes[0], content: text }], unavailable: [] });
    });
    server.notes = [await meta("n1", 5, text)];
    await running(server, (engine) => until(() => engine.note("n1")?.base?.revision === 5), soon, store);
    text = "restored";
    server.epoch = "epoch-2";
    server.notes = [await meta("n1", 2, text)];
    await running(server, async (engine) => {
      await until(() => engine.epoch === "epoch-2" && engine.unsettled().length === 0);
      await expect(engine.text("n1")).resolves.toBe("restored");
      expect(engine.note("n1")).toMatchObject({ conflictDrafts: [4], base: { revision: 2 }, local: null });
    }, soon, store);
  });

  it("keeps a note that another tab recovers while this tab reads an older note list", async () => {
    const store = new MemorySyncStore();
    const server = new FakeServer((path) => {
      if (path === "/notes/n1/recover") return json({ outcome: "recovered" });
      if (path !== "/notes/contents") return undefined;
      return json({ documents: [{ meta: server.notes[0], content: "kept" }], unavailable: [] });
    });
    server.notes = [await meta("n1", 5, "kept")];
    await running(server, (engine) => until(() => engine.note("n1")?.base?.revision === 5), soon, store);
    server.epoch = "epoch-2";
    server.notes = [];
    const recovery = Promise.withResolvers<null>();
    const read = Promise.withResolvers<null>();
    const list = Promise.withResolvers<null>();
    const slowly = answering(server, { recover: recovery.promise, contents: read.promise });
    await running({ fetch: slowly }, async (first) => {
      await until(() => server.requests.includes("POST /notes/n1/recover"));
      const lists = server.requests.length;
      await running({ fetch: answering(server, { bootstrap: list.promise, contents: read.promise }) }, async (second) => {
        await until(() => server.requests.length > lists);
        server.notes = [await meta("n1", 1, "kept")];
        recovery.resolve(null);
        await until(() => first.note("n1")?.sending === null);
        list.resolve(null);
        await until(() => second.epoch === "epoch-2" && server.requests.filter((path) => path.includes("/events")).length === 3);
        read.resolve(null);
        await until(() => second.unsettled().length === 0);
        await expect(second.text("n1")).resolves.toBe("kept");
        expect(second.visibleNotes()).toHaveLength(1);
      }, soon, store);
    }, soon, store);
  });

  it("keeps a note that another tab has recovered at the revision it had before the restore", async () => {
    const store = new MemorySyncStore();
    const server = new FakeServer((path) => {
      if (path === "/notes/n1/recover") return json({ outcome: "recovered" });
      if (path !== "/notes/contents") return undefined;
      return json({ documents: [{ meta: server.notes[0], content: "kept" }], unavailable: [] });
    });
    const kept = await meta("n1", 5, "kept");
    server.notes = [kept];
    await running(server, (engine) => until(() => engine.note("n1")?.base?.revision === 5), soon, store);
    server.epoch = "epoch-2";
    server.notes = [];
    const list = Promise.withResolvers<null>();
    const lists = server.requests.length;
    await running({ fetch: answering(server, { bootstrap: list.promise }) }, async (second) => {
      await until(() => server.requests.length > lists);
      server.notes = [kept];
      const recovering = new FakeServer(() => undefined);
      recovering.epoch = "epoch-2";
      const first: typeof fetch = async (input, init) =>
        String(input).endsWith("/bootstrap") ? recovering.fetch(input, init) : server.fetch(input, init);
      await running({ fetch: first }, async (engine) => {
        await until(() => engine.note("n1")?.base?.revision === 5 && engine.epoch === "epoch-2");
        list.resolve(null);
        await until(() => second.epoch === "epoch-2" && second.unsettled().length === 0);
        await until(() => server.requests.filter((path) => path.includes("/events")).length === 3);
        await expect(second.text("n1")).resolves.toBe("kept");
        expect(second.visibleNotes()).toHaveLength(1);
      }, soon, store);
    }, soon, store);
  });

  it("stops when the session has ended", async () => {
    const server = new FakeServer(() => json({ error: { code: "auth_required" } }, 401));
    await running(server, async (_engine, end) => {
      await expect(end).resolves.toMatchObject({ reason: "signedOut" });
    });
  });
});
