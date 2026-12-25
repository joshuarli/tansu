import { Outbox } from "../app/outbox.ts";
import { V2ApiError } from "../app/v2-api.ts";
import type { BrowserKind, BrowserMeasure, BrowserOperation, BrowserReport, BrowserReportResponse } from "../types.generated.ts";
import { type Measurement, runProbes, sendMeasurementsTo } from "./measure.ts";
import { newMeasurementId } from "./requests.ts";
import { watchPage } from "./watch-page.ts";

const MAX_WAITING = 500;
const MAX_REPORT_EVENTS = 64;
const MAX_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const PROBE_EVERY_MS = 5 * MINUTE_MS;

/** An updated page can send what an earlier release measured, so each measurement keeps its release. */
type Waiting = Measurement & { id: string; atMs: number; release: string };

export type SendReport = (report: BrowserReport) => Promise<BrowserReportResponse>;

/** Reports what this browser measures to the server. Returns how to stop. */
export function startTelemetry(release: string, sendReport: SendReport): () => void {
  const browser = browserKind(navigator);
  const allows = perMinute(MAX_PER_MINUTE);
  const outbox = new Outbox<Waiting>({
    name: "tansu-measurements",
    limit: MAX_WAITING,
    batch: MAX_REPORT_EVENTS,
    deliver: async (items, lost) => {
      const releases = Map.groupBy(items, (item) => item.release);
      if (releases.size === 0) releases.set(release, []);
      let unreported = lost;
      for (const [measuredBy, measured] of releases) {
        const report = { release: measuredBy, browser, lost: unreported, events: measured.map(eventOf) };
        try {
          const { accepted } = await sendReport(report);
          if (!accepted) sendMeasurementsTo(null);
        } catch (error) {
          if (!(error instanceof V2ApiError) || error.kind?.code !== "bad_request") throw error;
        }
        unreported = null;
      }
    },
  });
  sendMeasurementsTo((measurement) => {
    if (allows(measurement.operation)) outbox.add({ ...measurement, id: newMeasurementId(), atMs: Date.now(), release });
    else outbox.lose();
  });
  const stopWatching = watchPage();
  const timer = setInterval(runProbes, PROBE_EVERY_MS);
  return () => {
    clearInterval(timer);
    stopWatching();
    sendMeasurementsTo(null);
    outbox.close();
  };
}

function eventOf({ id, atMs, operation, outcome, code, durationMs, work, trace }: Waiting): BrowserReport["events"][number] {
  return {
    id,
    ageMs: count(Date.now() - atMs),
    operation,
    outcome,
    code,
    durationMs: count(durationMs),
    work: Object.entries(work).map(([measure, value]) => [measure as BrowserMeasure, count(value)]),
    trace,
  };
}

function count(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** Keeps an error that repeats on every frame from filling the queue. */
function perMinute(limit: number): (operation: BrowserOperation) => boolean {
  const recent = new Map<BrowserOperation, { sinceMs: number; count: number }>();
  return (operation) => {
    const now = Date.now();
    const known = recent.get(operation);
    if (known === undefined || Math.abs(now - known.sinceMs) >= MINUTE_MS) {
      recent.set(operation, { sinceMs: now, count: 1 });
      return true;
    }
    known.count += 1;
    return known.count <= limit;
  };
}

export function browserKind({ userAgent, maxTouchPoints }: Pick<Navigator, "userAgent" | "maxTouchPoints">): BrowserKind {
  const isApple = /iPhone|iPad|iPod/.test(userAgent) || (userAgent.includes("Macintosh") && maxTouchPoints > 1);
  if (isApple) return "web-webkit-phone";
  const isPhone = /Android|Mobile/.test(userAgent);
  if (userAgent.includes("Firefox/")) return isPhone ? "web-gecko-phone" : "web-gecko-desktop";
  if (/Chrom(?:e|ium)\//.test(userAgent)) return isPhone ? "web-chromium-phone" : "web-chromium-desktop";
  return userAgent.includes("AppleWebKit/") ? "web-webkit-desktop" : "web-other";
}
