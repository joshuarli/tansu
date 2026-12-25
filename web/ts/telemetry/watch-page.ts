import { errorCode, errorPlace } from "./error-code.ts";
import { measure, measureFailure, notePageHidden } from "./measure.ts";

const SLOW_MS = 200;

/** Reports errors that nothing caught, and moments in which the page did not respond. */
export function watchPage(): () => void {
  const stopping = new AbortController();
  const { signal } = stopping;
  if (document.visibilityState === "hidden") notePageHidden();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") notePageHidden();
  }, { signal });
  window.addEventListener("error", ({ error }) => {
    // Browsers also use this event, without an error, for notices such as a delayed ResizeObserver.
    if (error !== null && error !== undefined) reportError(error);
  }, { signal });
  window.addEventListener("unhandledrejection", ({ reason }) => reportError(reason), { signal });
  const observers = [
    observe("event", { durationThreshold: SLOW_MS }, reportInteractions),
    observe("longtask", {}, (entries) => {
      for (const { duration } of entries) if (duration >= SLOW_MS) measure("web.long_task", duration);
    }),
  ];
  void reportStorage();
  return () => {
    stopping.abort();
    for (const observer of observers) observer?.disconnect();
  };
}

function reportError(error: unknown): void {
  measureFailure("web.error", errorCode(error), 0, errorPlace(error));
}

function observe(
  type: string,
  options: { durationThreshold?: number },
  report: (entries: PerformanceEntry[]) => void,
): PerformanceObserver | null {
  if (typeof PerformanceObserver === "undefined" || !PerformanceObserver.supportedEntryTypes?.includes(type)) return null;
  const observer = new PerformanceObserver((list) => report(list.getEntries()));
  observer.observe({ type, ...options } as PerformanceObserverInit);
  return observer;
}

/** One tap makes several events, of which the slowest is what the person waited for. */
function reportInteractions(entries: PerformanceEntry[]): void {
  const slowest = new Map<number, PerformanceEventTiming>();
  for (const entry of entries as (PerformanceEventTiming & { interactionId: number })[]) {
    if (entry.interactionId === 0) continue;
    if ((slowest.get(entry.interactionId)?.duration ?? 0) < entry.duration) slowest.set(entry.interactionId, entry);
  }
  for (const { duration, startTime, processingStart, processingEnd } of slowest.values()) {
    measure("web.interaction", duration, { delay_ms: processingStart - startTime, busy_ms: processingEnd - processingStart });
  }
}

async function reportStorage(): Promise<void> {
  const startedAt = performance.now();
  try {
    const { usage = 0, quota = 0 } = await navigator.storage?.estimate() ?? {};
    const isPersisted = await navigator.storage?.persisted() ?? false;
    measure("web.storage", performance.now() - startedAt, { used_bytes: usage, quota_bytes: quota, persisted: isPersisted ? 1 : 0 });
  } catch (error) {
    measureFailure("web.storage", errorCode(error), performance.now() - startedAt);
  }
}
