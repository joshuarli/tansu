import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { V2ApiError } from "../app/v2-api.ts";
import type { V2BootstrapResponse } from "../types.generated.ts";
import { forgettingFetch, forgetVaults, listVaults } from "./known-vaults.ts";

const VAULTS: V2BootstrapResponse = {
  apiVersion: 2,
  serverInstanceId: "server-1",
  vaults: [{ vaultId: "vault-1", name: "Notes", error: null }],
};
const silent = (signal?: AbortSignal) => new Promise<V2BootstrapResponse>((_, reject) => {
  signal?.addEventListener("abort", () => reject(signal.reason as Error));
});
const offline = () => Promise.reject(new TypeError("offline"));

describe("known vaults", () => {
  beforeEach(async () => {
    localStorage.clear();
    await listVaults(() => Promise.resolve(VAULTS));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists the last vaults when the server cannot be reached", async () => {
    await expect(listVaults(offline)).resolves.toStrictEqual(VAULTS);
  });

  it("lists the last vaults when the server is too slow", async () => {
    vi.useFakeTimers();
    const listed = listVaults(silent);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(listed).resolves.toStrictEqual(VAULTS);
  });

  it("fails when its caller stops waiting", async () => {
    const caller = new AbortController();
    const listed = listVaults(silent, caller.signal);
    caller.abort();
    await expect(listed).rejects.toMatchObject({ name: "AbortError" });
  });

  it("prefers the server's answer and remembers it", async () => {
    const renamed = { ...VAULTS, vaults: [{ vaultId: "vault-1", name: "Renamed", error: null }] };
    await expect(listVaults(() => Promise.resolve(renamed))).resolves.toStrictEqual(renamed);
    await expect(listVaults(offline)).resolves.toStrictEqual(renamed);
  });

  it("reports a refused session instead of the last vaults", async () => {
    const refused = new V2ApiError("sign in", 401, { code: "auth_required" });
    await expect(listVaults(() => Promise.reject(refused))).rejects.toBe(refused);
  });

  it("fails without the server once the vaults are forgotten", async () => {
    forgetVaults();
    await expect(listVaults(offline)).rejects.toBeInstanceOf(TypeError);
  });

  it("forgets the vaults when any request is refused for its session", async () => {
    await forgettingFetch(() => Promise.resolve(new Response("", { status: 503 })))("/api");
    await expect(listVaults(offline)).resolves.toStrictEqual(VAULTS);
    await forgettingFetch(() => Promise.resolve(new Response("", { status: 401 })))("/api");
    await expect(listVaults(offline)).rejects.toBeInstanceOf(TypeError);
  });

  it("ignores a stored list that it cannot read", async () => {
    localStorage.setItem("tansu:known-vaults", "{");
    await expect(listVaults(offline)).rejects.toBeInstanceOf(TypeError);
  });
});
