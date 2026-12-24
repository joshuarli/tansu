import type { ServerIdentity } from "../../app/identity.ts";
import { createV2ApiClient } from "../../app/v2-api.ts";
import { SyncEngine, type SyncEnd } from "../engine.ts";
import { type Note, referencedTexts, visibleText } from "../note.ts";
import { MemorySyncStore } from "../store.ts";
import type { SimulatedServer } from "./server.ts";

const DELAY_SCALE = 1 / 50;

/** One browser tab: a store that survives restarts, an engine, and a connection that can fail. */
export class Device {
  engine!: SyncEngine;
  private otherTab: Device | null = null;
  private store = new MemorySyncStore();
  private stopping = new AbortController();
  private running: Promise<SyncEnd> = Promise.resolve({ reason: "stopped", error: null });
  private end: SyncEnd | null = null;
  private line = new AbortController();
  private loss = 0;

  constructor(
    readonly name: string,
    private readonly server: SimulatedServer,
    private readonly vault: ServerIdentity,
    private readonly random: () => number,
  ) {}

  /** Makes this device a second tab of `device`. Call it before either starts. */
  shareStore(device: Device) {
    this.store = device.store;
    this.otherTab = device;
  }

  async start(): Promise<void> {
    this.stopping = new AbortController();
    this.engine = await SyncEngine.open({
      store: this.store,
      api: createV2ApiClient({ fetch: this.fetch }),
      vault: this.vault,
      newId: () => crypto.randomUUID().replaceAll("-", ""),
      onWrite: (noteIds) => this.otherTab?.changedElsewhere(noteIds),
      wait: (milliseconds, signal) => delay(milliseconds * DELAY_SCALE, signal),
    });
    if (this.otherTab !== null) this.otherTab.otherTab = this;
    this.end = null;
    this.running = this.engine.run(this.stopping.signal).then((end) => {
      this.end = end;
      return end;
    });
  }

  /** Throws when the engine has given up. */
  check() {
    if (this.end === null || this.end.reason === "stopped") return;
    throw new Error(`${this.name} ended as ${this.end.reason}: ${String(this.end.error)}`, { cause: this.end.error });
  }

  /** Ends the engine. Its store stays. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.running;
  }

  get isOnline(): boolean {
    return !this.line.signal.aborted;
  }

  disconnect() {
    this.line.abort(new TypeError("the connection is down"));
  }

  connect(loss: number) {
    this.loss = loss;
    if (!this.isOnline) this.line = new AbortController();
  }

  async text(note: Note): Promise<string | null> {
    const hash = visibleText(note);
    return hash === null ? null : this.store.text(note.noteId, hash);
  }

  /** Every text the device could send back to the server. */
  async heldTexts(): Promise<string[]> {
    const { notes } = await this.store.load();
    const texts = await Promise.all([...notes.values()].flatMap((note) =>
      [...referencedTexts(note)].map((hash) => this.store.text(note.noteId, hash)),
    ));
    return texts.filter((text) => text !== null);
  }

  private changedElsewhere(noteIds: string[]) {
    setTimeout(() => void this.engine.refresh(noteIds), this.random() * 20);
  }

  private readonly fetch: typeof fetch = async (input, init) => {
    const { line } = this;
    line.signal.throwIfAborted();
    if (this.random() < this.loss) throw new TypeError("the request was lost");
    const signals = init?.signal ? [init.signal, line.signal] : [line.signal];
    const response = await this.server.fetch(input, { ...init, signal: AbortSignal.any(signals) });
    if (this.random() < this.loss) {
      await response.body?.cancel();
      throw new TypeError("the response was lost");
    }
    return response;
  };
}

export function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", finish);
  });
}
