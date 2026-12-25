import type { BrowserTrace } from "../types.generated.ts";
import { isMeasuring, measure, measureFailure } from "./measure.ts";

const API = "/api/v2/";
export const TELEMETRY_PATH = `${API}telemetry`;

const networkFailures = new WeakSet<object>();

/** Whether `fetch` threw the error because no answer came. A `TypeError` alone can also be a bug. */
export function isNetworkFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && networkFailures.has(error);
}

/**
 * Measures the API requests that the server answers, and names each in a `traceparent` header, so
 * that the server's own measurement of the request joins the same trace.
 */
export function measuredFetch(request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const trace = typeof input === "string" && isMeasured(input) ? newTrace() : null;
    const startedAt = performance.now();
    let response: Response;
    try {
      response = await request(input, trace === null ? init : { ...init, headers: withTrace(init?.headers, trace) });
    } catch (error) {
      if (error instanceof TypeError) networkFailures.add(error);
      throw error;
    }
    if (trace !== null) {
      const duration = performance.now() - startedAt;
      const work = { status: response.status };
      if (response.status === 401) measureFailure("web.request", "api.signed_out", duration, work, trace);
      else if (response.ok) measure("web.request", duration, work, trace);
      else measureFailure("web.request", "api.refused", duration, work, trace);
    }
    return response;
  };
}

/** Event streams stay open for hours, and a search loads many pictures. */
function isMeasured(path: string): boolean {
  return isMeasuring() && path.startsWith(API) && path !== TELEMETRY_PATH && !/\/(?:events|assets)(?:\?|$)/.test(path);
}

function withTrace(headers: HeadersInit | undefined, { traceId, spanId }: BrowserTrace): Headers {
  const traced = new Headers(headers);
  traced.set("traceparent", `00-${traceId}-${spanId}-00`);
  return traced;
}

function newTrace(): BrowserTrace {
  return { traceId: newMeasurementId(), spanId: newMeasurementId().slice(0, 16) };
}

/** 32 random hexadecimal digits. Unlike `crypto.randomUUID`, this works on a page that was not loaded over HTTPS. */
export function newMeasurementId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
