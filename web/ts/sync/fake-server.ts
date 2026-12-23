import { canonicalSourceHash } from "../source-hash.ts";
import type { V2NoteMeta, V2ServerEvent } from "../types.generated.ts";

const HEADERS = { "X-Tansu-Api-Version": "2", "X-Tansu-Build-Id": "test" };

export type Reply = (path: string, body: Record<string, unknown>) => Response | undefined;

/** A vault without notes that answers with `reply` first and keeps its event stream open. */
export class FakeServer {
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

export function json(body: unknown, status = 200): Response {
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

export async function meta(noteId: string, revision: number, text: string): Promise<V2NoteMeta> {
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

export const soon = () => new Promise<void>((resolve) => { setTimeout(resolve, 1); });

export async function until(done: () => boolean) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (done()) return;
    await new Promise((resolve) => { setTimeout(resolve, 2); });
  }
  throw new Error("the condition was not met");
}
