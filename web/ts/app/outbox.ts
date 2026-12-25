import { requestResult, transactionDone } from "./browser-storage.ts";
import { newMeasurementId } from "../telemetry/requests.ts";
import type { BrowserLoss } from "../types.generated.ts";
import { acquireWorkspaceLock, workspaceLocks } from "./workspace-ownership.ts";

const ITEMS = "items";
const STATE = "state";
const LOST = "lost";
const LOSS = "loss";
const SETTLE_MS = 5000;
const RETRY_MS = 60_000;

export type OutboxOptions<T> = {
  /** Names the database, which the tabs of this browser share. */
  name: string;
  /** Beyond this many waiting items, the oldest are lost. */
  limit: number;
  batch: number;
  /**
   * Rejects when the items should be sent again later. An answer can get lost, so the same items
   * may be delivered twice. So may `loss`, the items lost since the last loss was delivered,
   * under the same id and with the same count.
   */
  deliver: (items: T[], loss: BrowserLoss | null) => Promise<void>;
};

type Waiting<T> = { keys: IDBValidKey[]; items: T[]; loss: BrowserLoss | null };

/**
 * Holds items in this browser until the server has them. Nothing waits for it and it never throws,
 * because what it carries matters less than what the person is doing.
 */
export class Outbox<T> {
  private held: T[] = [];
  private lost = 0;
  /** A loss that was perhaps delivered from memory. */
  private loss: BrowserLoss | null = null;
  private storing: Promise<boolean> = Promise.resolve(true);
  private connection: Promise<IDBDatabase> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending: Promise<void> | null = null;
  private readonly closing = new AbortController();

  constructor(private readonly options: OutboxOptions<T>) {
    const { signal } = this.closing;
    window.addEventListener("online", () => void this.send(), { signal });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.store();
    }, { signal });
    this.sendIn(SETTLE_MS);
  }

  add(item: T): void {
    this.held.push(item);
    if (this.held.length > this.options.limit) {
      this.held.shift();
      this.lost += 1;
    }
    this.sendIn(SETTLE_MS);
  }

  /** Counts an item that was never added. */
  lose(): void {
    this.lost += 1;
  }

  /** Sends what waits, in every tab one after another. */
  async send(): Promise<void> {
    this.sending ??= this.sendAll().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  /** Forgets everything that waits. Unlike the rest, it rejects when storage fails, because then something is left. */
  async clear(): Promise<void> {
    await this.storing;
    this.held = [];
    this.lost = 0;
    this.loss = null;
    await this.transact((items, state) => {
      items.clear();
      state.clear();
    });
  }

  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.closing.abort();
    void this.connection?.then((database) => database.close()).catch(() => undefined);
  }

  private sendIn(delay: number): void {
    if (this.closing.signal.aborted) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.send();
    }, delay);
  }

  private async sendAll(): Promise<void> {
    if (!navigator.onLine) {
      await this.store();
      return;
    }
    try {
      const isStored = await this.store();
      if (isStored) await this.alone(() => this.deliverStored());
      else await this.deliverHeld();
    } catch {
      this.sendIn(RETRY_MS);
    }
  }

  private async alone(work: () => Promise<void>): Promise<void> {
    const manager = workspaceLocks();
    if (manager === null) return work();
    const lock = await acquireWorkspaceLock(manager, this.options.name, { ifAvailable: true });
    if (lock === null) {
      this.sendIn(RETRY_MS);
      return;
    }
    try {
      await work();
    } finally {
      lock.release();
    }
  }

  private async deliverStored(): Promise<void> {
    for (;;) {
      const waiting = await this.within((items, state) => readBatch<T>(items, state, this.options.batch));
      if (waiting === null || waiting.items.length === 0 && waiting.loss === null) return;
      await this.options.deliver(waiting.items, waiting.loss);
      const isRemoved = await this.within((items, state) => {
        for (const key of waiting.keys) items.delete(key);
        if (waiting.loss !== null) state.delete(LOSS);
        return true;
      });
      if (isRemoved === null) return;
    }
  }

  /** Without storage, the items go to the server from memory. */
  private async deliverHeld(): Promise<void> {
    while (this.held.length > 0 || this.lost > 0 || this.loss !== null) {
      const items = this.held.slice(0, this.options.batch);
      if (this.loss === null && this.lost > 0) {
        this.loss = { id: newMeasurementId(), count: this.lost };
        this.lost = 0;
      }
      await this.options.deliver(items, this.loss);
      this.held = this.held.filter((item) => !items.includes(item));
      this.loss = null;
    }
  }

  /** Moves the items from memory to storage. False when storage refuses. */
  private store(): Promise<boolean> {
    this.storing = this.storing.then(() => this.storeHeld());
    return this.storing;
  }

  private async storeHeld(): Promise<boolean> {
    const { held, lost } = this;
    if (held.length === 0 && lost === 0) return true;
    this.held = [];
    this.lost = 0;
    const isStored = await this.within(async (items, state) => {
      for (const item of held) items.add(item);
      const over = Math.max(0, await requestResult(items.count()) - this.options.limit);
      if (over > 0) for (const key of await requestResult(items.getAllKeys(null, over))) items.delete(key);
      const before = await requestResult<number | undefined>(state.get(LOST)) ?? 0;
      state.put(before + lost + over, LOST);
      return true;
    });
    if (isStored !== null) return true;
    const all = [...held, ...this.held];
    this.held = all.slice(-this.options.limit);
    this.lost += lost + all.length - this.held.length;
    return false;
  }

  /** Null when storage fails. */
  private async within<R>(work: (items: IDBObjectStore, state: IDBObjectStore) => R | Promise<R>): Promise<R | null> {
    try {
      return await this.transact(work);
    } catch {
      void this.connection?.then((database) => database.close()).catch(() => undefined);
      this.connection = null;
      return null;
    }
  }

  private async transact<R>(work: (items: IDBObjectStore, state: IDBObjectStore) => R | Promise<R>): Promise<R> {
    this.connection ??= this.connect();
    const transaction = (await this.connection).transaction([ITEMS, STATE], "readwrite");
    const done = transactionDone(transaction);
    const [result] = await Promise.all([work(transaction.objectStore(ITEMS), transaction.objectStore(STATE)), done]);
    return result;
  }

  private async connect(): Promise<IDBDatabase> {
    const request = indexedDB.open(this.options.name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ITEMS, { autoIncrement: true });
      request.result.createObjectStore(STATE);
    };
    const database = await requestResult(request);
    database.addEventListener("close", () => {
      this.connection = null;
    });
    return database;
  }
}

async function readBatch<T>(items: IDBObjectStore, state: IDBObjectStore, limit: number): Promise<Waiting<T>> {
  const [keys, found, lost = 0, undelivered = null] = await Promise.all([
    requestResult(items.getAllKeys(null, limit)),
    requestResult<T[]>(items.getAll(null, limit)),
    requestResult<number | undefined>(state.get(LOST)),
    requestResult<BrowserLoss | undefined>(state.get(LOSS)),
  ]);
  if (undelivered !== null || lost === 0) return { keys, items: found, loss: undelivered };
  const loss = { id: newMeasurementId(), count: lost };
  state.put(loss, LOSS);
  state.put(0, LOST);
  return { keys, items: found, loss };
}
