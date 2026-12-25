import type { BrowserErrorCode, BrowserMeasure, BrowserOperation, BrowserOutcome, BrowserTrace } from "../types.generated.ts";

export type Work = Partial<Record<BrowserMeasure, number>>;

export type Measurement = {
  operation: BrowserOperation;
  outcome: BrowserOutcome;
  code: BrowserErrorCode | null;
  durationMs: number;
  work: Work;
  trace: BrowserTrace | null;
};

type Sink = (measurement: Measurement) => void;

let sink: Sink | null = null;
let hiddenAt = Number.NEGATIVE_INFINITY;
const probes = new Set<() => void>();

/** Measurements go nowhere until something receives them. */
export function sendMeasurementsTo(next: Sink | null): void {
  sink = next;
}

export function isMeasuring(): boolean {
  return sink !== null;
}

export function measure(operation: BrowserOperation, durationMs: number, work: Work = {}, trace: BrowserTrace | null = null): void {
  sink?.({ operation, outcome: "ok", code: null, durationMs, work, trace });
}

export function measureCancelled(operation: BrowserOperation, durationMs: number, work: Work = {}): void {
  sink?.({ operation, outcome: "cancelled", code: null, durationMs, work, trace: null });
}

export function measureFailure(
  operation: BrowserOperation,
  code: BrowserErrorCode,
  durationMs = 0,
  work: Work = {},
  trace: BrowserTrace | null = null,
): void {
  sink?.({ operation, outcome: "failed", code, durationMs, work, trace });
}

/**
 * Measures from `startedAt`, on the clock of `performance.now()`, until the current state of the page
 * is on screen. A page that was hidden meanwhile paints late for no fault of its own, so it is left out.
 */
export function measurePainted(operation: BrowserOperation, startedAt: number, work: Work = {}): void {
  if (sink === null) return;
  requestAnimationFrame(() => {
    setTimeout(() => {
      if (document.visibilityState === "visible" && hiddenAt < startedAt) measure(operation, performance.now() - startedAt, work);
    }, 0);
  });
}

export function notePageHidden(): void {
  hiddenAt = performance.now();
}

/** Runs `probe` every few minutes while measurements are received. Returns how to stop it. */
export function addProbe(probe: () => void): () => void {
  probes.add(probe);
  return () => probes.delete(probe);
}

export function runProbes(): void {
  for (const probe of probes) probe();
}
