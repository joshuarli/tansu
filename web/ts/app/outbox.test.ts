import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BrowserLoss } from "../types.generated.ts";
import { Outbox } from "./outbox.ts";
import { SharedLockManager } from "./workspace-ownership.ts";

type Delivery = { items: number[]; loss: BrowserLoss | null };

const opened: Outbox<number>[] = [];
let deliveries: Delivery[] = [];
let isServerUp = true;
let isAnswerHeard = true;

function open(limit = 10): Outbox<number> {
  const outbox = new Outbox<number>({
    name: "test-outbox",
    limit,
    batch: 2,
    deliver: async (items, loss) => {
      if (!isServerUp) throw new TypeError("no connection");
      deliveries.push({ items, loss });
      if (!isAnswerHeard) throw new TypeError("connection lost");
    },
  });
  opened.push(outbox);
  return outbox;
}

describe("the outbox", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    Object.defineProperty(navigator, "locks", { configurable: true, value: new SharedLockManager() });
    deliveries = [];
    isServerUp = true;
    isAnswerHeard = true;
  });

  afterEach(() => {
    for (const outbox of opened.splice(0)) outbox.close();
    vi.unstubAllGlobals();
  });

  it("keeps what the server did not take for the next visit, in order", async () => {
    isServerUp = false;
    const first = open();
    for (const item of [1, 2, 3]) first.add(item);
    await first.send();
    first.close();
    isServerUp = true;
    const second = open();
    await second.send();
    await second.send();
    expect(deliveries).toStrictEqual([{ items: [1, 2], loss: null }, { items: [3], loss: null }]);
  });

  it("loses the oldest beyond its limit and says how many, once", async () => {
    isServerUp = false;
    const outbox = open(3);
    for (const item of [1, 2]) outbox.add(item);
    await outbox.send();
    for (const item of [3, 4, 5, 6, 7]) outbox.add(item);
    outbox.lose();
    await outbox.send();
    isServerUp = true;
    await outbox.send();
    expect(deliveries.flatMap(({ items }) => items)).toStrictEqual([5, 6, 7]);
    expect(deliveries.map(({ loss }) => loss?.count)).toStrictEqual([5, undefined]);
  });

  it("repeats a loss under the same id when the answer got lost, and counts later ones apart", async () => {
    const outbox = open();
    outbox.lose();
    isAnswerHeard = false;
    await outbox.send();
    outbox.lose();
    outbox.lose();
    isAnswerHeard = true;
    await outbox.send();
    const [first, again, later] = deliveries.map(({ loss }) => loss);
    expect(first).toStrictEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), count: 1 });
    expect(again).toMatchObject({ ...first });
    expect(later?.count).toBe(2);
    expect(later?.id).not.toBe(first?.id);
    expect(deliveries).toHaveLength(3);
  });

  it("sends from memory while storage refuses", async () => {
    vi.stubGlobal("indexedDB", { open: () => {
      throw new DOMException("blocked", "SecurityError");
    } });
    const outbox = open();
    isServerUp = false;
    outbox.add(1);
    outbox.lose();
    await outbox.send();
    isServerUp = true;
    await outbox.send();
    expect(deliveries).toStrictEqual([{ items: [1], loss: { id: expect.any(String), count: 1 } }]);
  });

  it("forgets everything when it is cleared", async () => {
    isServerUp = false;
    const outbox = open();
    outbox.add(1);
    await outbox.send();
    outbox.add(2);
    const sending = outbox.send();
    await outbox.clear();
    await sending;
    isServerUp = true;
    await outbox.send();
    expect(deliveries).toStrictEqual([]);
  });

  it("does not claim to be cleared when storage fails", async () => {
    vi.stubGlobal("indexedDB", { open: () => {
      throw new DOMException("blocked", "SecurityError");
    } });
    await expect(open().clear()).rejects.toThrow("blocked");
  });
});
