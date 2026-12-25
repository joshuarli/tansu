import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createReportSender, V2ApiError } from "../app/v2-api.ts";
import { SharedLockManager } from "../app/workspace-ownership.ts";
import type { BrowserReport } from "../types.generated.ts";
import { assetNumber } from "./asset-number.ts";
import { errorCode, errorPlace } from "./error-code.ts";
import { measure, measureFailure } from "./measure.ts";
import { isNetworkFailure, measuredFetch } from "./requests.ts";
import { browserKind, startTelemetry } from "./telemetry.ts";

const RELEASE = "0123456789ab";
const SECRET = "The combination of the safe is 4711";

describe("telemetry", () => {
  let stop = () => {};
  let reports: BrowserReport[] = [];
  let isServerUp = true;

  async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!isServerUp) throw new TypeError("no connection");
    if (String(input) !== "/api/v2/telemetry") return new Response(SECRET, { status: String(input).includes("missing") ? 404 : 200 });
    reports.push(JSON.parse(String(init?.body)) as BrowserReport);
    return Response.json({ accepted: true }, { headers: { "X-Tansu-Api-Version": "2", "X-Tansu-Build-Id": "test" } });
  }

  const request = vi.fn(serve);
  const start = (release = RELEASE) => {
    stop = startTelemetry(release, createReportSender(request as typeof fetch));
  };
  const reported = () => reports.flatMap(({ events }) => events);
  /** Runs the timers that send, then lets storage and requests finish. */
  const settle = async () => {
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(reported().length).toBeGreaterThan(0));
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  };

  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    Object.defineProperty(navigator, "locks", { configurable: true, value: new SharedLockManager() });
    reports = [];
    isServerUp = true;
    request.mockClear();
  });

  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
  });

  it("sends nothing of what an error, an address or a request says", async () => {
    history.replaceState(null, "", "/#The%20combination%20of%20the%20safe");
    start();
    const error = new TypeError(SECRET);
    error.stack = `TypeError: ${SECRET}\n    at ${SECRET} (https://notes.example/assets/app-1a2b.js:12:345)`;
    window.dispatchEvent(new ErrorEvent("error", { error, message: SECRET }));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: SECRET }));
    const secretKind = new Error(SECRET);
    secretKind.name = SECRET;
    measureFailure("web.action", errorCode(secretKind), 0, errorPlace(secretKind));
    const traced = measuredFetch(request as typeof fetch);
    await traced(`/api/v2/vaults/v/notes/missing?q=${encodeURIComponent(SECRET)}`, { method: "POST", body: SECRET });
    await settle();

    expect(reported().map(({ operation, code }) => [operation, code])).toStrictEqual(expect.arrayContaining([
      ["web.error", "client.type_error"], ["web.error", "client.other"], ["web.action", "client.error"], ["web.request", "api.refused"],
    ]));
    expect(reported().find(({ code }) => code === "client.type_error")?.work).toStrictEqual([
      ["asset", assetNumber("app-1a2b.js")], ["line", 12], ["column", 345],
    ]);
    const sent = JSON.stringify(reports);
    for (const word of ["combination", "safe", "4711", "notes.example", "missing", "app-1a2b", "/api"]) expect(sent).not.toContain(word);
    history.replaceState(null, "", "/");
  });

  it("keeps the release that measured something through a time offline and an update", async () => {
    isServerUp = false;
    start("aaaaaaaaaaaa");
    measure("web.sync", 12.6);
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    stop();
    isServerUp = true;
    start("bbbbbbbbbbbb");
    measure("web.sync", 7);
    await settle();
    const synced = reports.flatMap(({ release, events }) =>
      events.filter(({ operation }) => operation === "web.sync").map(({ durationMs }) => [release, durationMs]));
    expect(synced).toStrictEqual([["aaaaaaaaaaaa", 13], ["bbbbbbbbbbbb", 7]]);
  });

  it("limits an error that repeats and counts the rest", async () => {
    start();
    for (let index = 0; index < 100; index += 1) measureFailure("web.error", "client.error");
    await settle();
    expect(reported().filter(({ operation }) => operation === "web.error")).toHaveLength(60);
    expect(reports.flatMap(({ lost }) => lost?.count ?? [])).toStrictEqual([40]);
    expect(reports.every(({ events }) => events.length <= 64)).toBeTruthy();
  });

  it("names each answered request for the server and leaves event streams alone", async () => {
    start();
    const traced = measuredFetch(request as typeof fetch);
    await traced("/api/v2/vaults/v/search", { method: "POST" });
    await traced("/api/v2/vaults/v/events?after=1");
    await settle();
    const headers = request.mock.calls.slice(0, 2).map(([, init]) => new Headers(init?.headers).get("traceparent"));
    const measured = reported().find(({ operation }) => operation === "web.request");
    expect(headers).toStrictEqual([`00-${measured?.trace?.traceId}-${measured?.trace?.spanId}-00`, null]);
  });

  it("tells a lost connection from a mistake in the code", async () => {
    isServerUp = false;
    const error: unknown = await measuredFetch(request as typeof fetch)("/api/v2/session").catch((error_: unknown) => error_);
    expect([isNetworkFailure(error), errorCode(error), errorCode(new TypeError("x is undefined"))]).toStrictEqual([
      true, "api.unreachable", "client.type_error",
    ]);
    expect(errorCode(Object.assign(new Error(SECRET), { name: "constructor" }))).toBe("client.error");
    expect(errorCode(new V2ApiError(SECRET, 502, null))).toBe("api.unreachable");
    expect(errorCode(new DOMException(SECRET, "QuotaExceededError"))).toBe("storage.quota");
  });

  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1", 5, "web-webkit-phone"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/19.0 Safari/605.1.15", 0, "web-webkit-desktop"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", 0, "web-chromium-desktop"],
    ["Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36", 5, "web-chromium-phone"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", 0, "web-gecko-desktop"],
  ])("calls %s with %i touch points %s", (userAgent, maxTouchPoints, kind) => {
    expect(browserKind({ userAgent, maxTouchPoints })).toBe(kind);
  });
});
