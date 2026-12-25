import { addProbe, isMeasuring, measure, measureFailure } from "../telemetry/measure.ts";
import type { Note } from "./note.ts";

const STALLED_MS = 60_000;

type Wait = { sinceMs: number; wasOffline: boolean };

/** Measures how long the changes of this browser wait for the server. */
export class SyncMeter {
  private readonly waits = new Map<string, Wait>();
  private offlineSinceMs: number | null = null;
  private isFirst = true;
  private readonly stopProbing: () => void;

  constructor(private readonly now: () => number) {
    this.stopProbing = addProbe(() => this.reportOldest());
  }

  /** Takes in the current notes after any of them, or the connection, changed. */
  observe(notes: Iterable<Pick<Note, "noteId" | "local" | "sending" | "problem">>, isOffline: boolean): void {
    if (!isMeasuring()) return;
    const now = this.now();
    if (isOffline) {
      this.offlineSinceMs ??= now;
      for (const wait of this.waits.values()) wait.wasOffline = true;
    } else if (this.offlineSinceMs !== null) {
      measure("web.reconnect", now - this.offlineSinceMs);
      this.offlineSinceMs = null;
    }
    const waiting = new Set<string>();
    const refused = new Set<string>();
    for (const { noteId, local, sending, problem } of notes) {
      if (local === null && sending === null) continue;
      if (problem === null) waiting.add(noteId);
      else refused.add(noteId);
    }
    for (const [noteId, { sinceMs, wasOffline }] of this.waits) {
      if (waiting.has(noteId)) continue;
      this.waits.delete(noteId);
      if (!refused.has(noteId)) measure(wasOffline ? "web.sync.offline" : "web.sync", now - sinceMs);
    }
    for (const noteId of waiting) {
      // A change left from an earlier visit has waited for a server that this page never saw.
      if (!this.waits.has(noteId)) this.waits.set(noteId, { sinceMs: now, wasOffline: isOffline || this.isFirst });
    }
    this.isFirst = false;
  }

  stop(): void {
    this.stopProbing();
  }

  private reportOldest(): void {
    if (this.waits.size === 0) return;
    const age = this.now() - Math.min(...[...this.waits.values()].map(({ sinceMs }) => sinceMs));
    const isOffline = this.offlineSinceMs !== null;
    const work = { notes: this.waits.size, offline: isOffline ? 1 : 0 };
    if (isOffline) measure("web.sync.waiting", age, work);
    else if (age > STALLED_MS) measureFailure("web.sync.waiting", "sync.stalled", age, work);
  }
}
