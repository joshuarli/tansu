import { afterEach, expect, test, vi } from "vitest";
import {
  focusTansuTab,
  runFocusTansuTab,
  runSendToTansu,
} from "../src/tansu-send.ts";

const ORIGIN = "https://notes.example.com";

interface FakeTab {
  id?: number;
  windowId: number;
  url?: string;
  status?: string;
}

interface ChromeMocks {
  chrome: {
    storage: { local: { get: ReturnType<typeof vi.fn> } };
    tabs: {
      query: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      get: ReturnType<typeof vi.fn>;
      onUpdated: {
        addListener: ReturnType<typeof vi.fn>;
        removeListener: ReturnType<typeof vi.fn>;
      };
    };
    windows: { update: ReturnType<typeof vi.fn> };
    scripting: { executeScript: ReturnType<typeof vi.fn> };
    runtime: { getPlatformInfo: ReturnType<typeof vi.fn> };
  };
  listeners: Array<(tabId: number, changeInfo: { status?: string }) => void>;
  pageResults: Map<string, unknown[]>;
}

function installChrome(storageValues: Record<string, unknown> = {}): ChromeMocks {
  const listeners: Array<(tabId: number, changeInfo: { status?: string }) => void> = [];
  const pageResults = new Map<string, unknown[]>();
  const chrome = {
    storage: {
      local: {
        get: vi.fn(async (key: string) =>
          key in storageValues ? { [key]: storageValues[key] } : {},
        ),
      },
    },
    tabs: {
      query: vi.fn(async () => [] as FakeTab[]),
      create: vi.fn(async (options: { url: string }) => ({
        id: 7,
        windowId: 1,
        url: options.url,
        status: "complete",
      })),
      update: vi.fn(async () => ({})),
      get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, status: "complete" })),
      onUpdated: {
        addListener: vi.fn((listener: (tabId: number, changeInfo: { status?: string }) => void) => {
          listeners.push(listener);
        }),
        removeListener: vi.fn((listener: (tabId: number, changeInfo: { status?: string }) => void) => {
          const index = listeners.indexOf(listener);
          if (index !== -1) listeners.splice(index, 1);
        }),
      },
    },
    windows: { update: vi.fn(async () => ({})) },
    scripting: {
      executeScript: vi.fn(async (call: { args?: [string]; files?: string[] }) => {
        if (call.files) return [{}];
        const [, method] = JSON.parse(call.args?.[0] ?? "") as [string, string, unknown[]];
        const queue = pageResults.get(method) ?? [];
        const next = queue.shift();
        if (next instanceof Error) throw next;
        return [{ result: next }];
      }),
    },
    runtime: { getPlatformInfo: vi.fn(async () => ({})) },
  };
  vi.stubGlobal("chrome", chrome);
  return { chrome, listeners, pageResults };
}

function configured(): ChromeMocks {
  const mocks = installChrome({ tansuOrigin: ORIGIN });
  mocks.chrome.tabs.query.mockResolvedValue([
    { id: 3, windowId: 1, url: `${ORIGIN}/vaults/notes`, status: "complete" },
  ]);
  mocks.pageResults.set("waitForReady", [true]);
  mocks.pageResults.set("requestImport", [
    {
      kind: "message",
      message: {
        channel: "tansu",
        version: 1,
        type: "import.result",
        requestId: "r1",
        ok: true,
        noteId: "note-1",
        path: "Inbox/hello.md",
        imagesLocalized: 0,
        imagesFailed: 0,
      },
    },
  ]);
  return mocks;
}

function validRequest() {
  return {
    action: "sendToTansu",
    title: "Hello",
    markdown: "# Hello\n",
    sourceUrl: "https://example.com/hello",
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("invalid import requests fail without touching the browser", async () => {
  installChrome();
  const response = await runSendToTansu({ action: "sendToTansu" });
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Loupe sent an invalid Tansu import request.",
  });
});

test("missing Tansu URL reports not-configured", async () => {
  installChrome({});
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "not-configured",
    error: "Set the Tansu URL in Loupe settings.",
  });
});

test("unreadable settings fail with a settings hint", async () => {
  const mocks = installChrome({});
  mocks.chrome.storage.local.get.mockRejectedValue(new Error("denied"));
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Loupe could not read the saved Tansu URL. Open Loupe settings. denied",
  });
});

test("malformed settings fail with a settings hint", async () => {
  installChrome({ tansuOrigin: 42 });
  const response = await runSendToTansu(validRequest());
  expect(response.ok).toBeFalsy();
  if (response.ok) return;
  expect(response.reason).toBe("failed");
  expect(response.error).toContain("Loupe could not read the saved Tansu URL");
});

test("a ready background tab imports without activation", async () => {
  const mocks = configured();
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: true,
    noteId: "note-1",
    path: "Inbox/hello.md",
    imagesLocalized: 0,
    imagesFailed: 0,
  });
  expect(mocks.chrome.tabs.create).not.toHaveBeenCalled();
  expect(mocks.chrome.tabs.update).not.toHaveBeenCalled();
});

test("a tab that becomes ready after activation still imports", async () => {
  const mocks = configured();
  mocks.pageResults.set("waitForReady", ["warming up", true]);
  const response = await runSendToTansu(validRequest());
  expect(response.ok).toBeTruthy();
  expect(mocks.chrome.tabs.update).toHaveBeenCalledWith(3, { active: true });
});

test("a tab that never becomes ready fails with a sign-in hint", async () => {
  const mocks = configured();
  mocks.pageResults.set("waitForReady", [false, false]);
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Tansu was not ready in time. Sign in on the Tansu tab and try again.",
  });
});

test("a missing tab is created in the background", async () => {
  const mocks = configured();
  mocks.chrome.tabs.query.mockResolvedValue([]);
  const response = await runSendToTansu(validRequest());
  expect(response.ok).toBeTruthy();
  expect(mocks.chrome.tabs.create).toHaveBeenCalledWith({ url: `${ORIGIN}/`, active: false });
});

test("a created tab without an id fails", async () => {
  const mocks = configured();
  mocks.chrome.tabs.query.mockResolvedValue([]);
  mocks.chrome.tabs.create.mockResolvedValue({ windowId: 1 });
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Loupe could not open Tansu.",
  });
});

test("a tab that disappears while loading fails", async () => {
  const mocks = configured();
  mocks.chrome.tabs.get.mockRejectedValue(new Error("no such tab"));
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Tansu did not load. no such tab",
  });
});

test("a tab that finishes loading after the first check still imports", async () => {
  const mocks = configured();
  mocks.chrome.tabs.get.mockResolvedValue({ id: 3, windowId: 1, status: "loading" });
  const pending = runSendToTansu(validRequest());
  await vi.waitFor(() => expect(mocks.listeners).toHaveLength(1));
  for (const listener of [...mocks.listeners]) listener(3, { status: "complete" });
  const response = await pending;
  expect(response.ok).toBeTruthy();
  expect(mocks.listeners).toHaveLength(0);
});

test("an unreadable page response fails", async () => {
  const mocks = configured();
  mocks.pageResults.set("requestImport", [{ kind: "mystery" }]);
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Tansu returned an unreadable response.",
  });
});

test("a page timeout fails", async () => {
  const mocks = configured();
  mocks.pageResults.set("requestImport", [{ kind: "timeout", phase: "result" }]);
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Tansu did not answer the import in time.",
  });
});

test("a failed import reports the page error", async () => {
  const mocks = configured();
  mocks.pageResults.set("requestImport", [
    {
      kind: "message",
      message: {
        channel: "tansu",
        version: 1,
        type: "import.result",
        requestId: "r1",
        ok: false,
        error: "vault is read-only",
      },
    },
  ]);
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({ ok: false, reason: "failed", error: "vault is read-only" });
});

test("an unreadable import result fails", async () => {
  const mocks = configured();
  mocks.pageResults.set("requestImport", [{ kind: "message", message: { ok: true } }]);
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Tansu returned an unreadable import result.",
  });
});

test("an unprepared page call fails", async () => {
  const mocks = configured();
  mocks.pageResults.set("waitForReady", [new Error("no api")]);
  const response = await runSendToTansu(validRequest());
  expect(response).toStrictEqual({
    ok: false,
    reason: "failed",
    error: "Loupe could not talk to the Tansu tab. no api",
  });
});

test("unfetchable images are sent through as null placeholders", async () => {
  const mocks = configured();
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  const response = await runSendToTansu({
    ...validRequest(),
    markdown: "![a](https://example.com/a.png)\n",
  });
  expect(response.ok).toBeTruthy();
  const importCall = mocks.chrome.scripting.executeScript.mock.calls.find(([call]) =>
    (call.args?.[0] as string | undefined)?.includes("requestImport") ?? false,
  );
  const decoded = JSON.parse(importCall?.[0].args?.[0] ?? "") as [string, string, unknown[]];
  const callArguments = decoded[2];
  const [payload] = callArguments as [{ images: Array<{ base64: string | null }> }];
  expect(payload.images).toStrictEqual([
    { id: 0, url: "https://example.com/a.png", contentType: "", base64: null },
  ]);
});



test("tabs without an id, a url, or a matching origin are skipped", async () => {
  const mocks = configured();
  mocks.chrome.tabs.query.mockResolvedValue([
    { windowId: 1, url: `${ORIGIN}/` },
    { id: 4, windowId: 1 },
    { id: 5, windowId: 1, url: "https://other.example/" },
    { id: 6, windowId: 2, url: `${ORIGIN}/other` },
  ]);
  await focusTansuTab(ORIGIN);
  expect(mocks.chrome.tabs.update).toHaveBeenCalledWith(6, { active: true });
  expect(mocks.chrome.windows.update).toHaveBeenCalledWith(2, { focused: true });
});

test("an invalid tab url fails the lookup", async () => {
  const mocks = installChrome({ tansuOrigin: ORIGIN });
  mocks.chrome.tabs.query.mockResolvedValue([{ id: 9, windowId: 1, url: "http://exa mple" }]);
  await expect(focusTansuTab(ORIGIN)).rejects.toThrow("Invalid URL");
});

test("a missing tab is opened in the foreground", async () => {
  const mocks = installChrome({ tansuOrigin: ORIGIN });
  mocks.chrome.tabs.query.mockResolvedValue([]);
  await focusTansuTab(ORIGIN);
  expect(mocks.chrome.tabs.create).toHaveBeenCalledWith({ url: `${ORIGIN}/`, active: true });
  expect(mocks.chrome.windows.update).toHaveBeenCalledWith(1, { focused: true });
});

test("focusing reports failures with the tab message", async () => {
  const mocks = installChrome({ tansuOrigin: ORIGIN });
  mocks.chrome.tabs.query.mockRejectedValue(new Error("denied"));
  await expect(runFocusTansuTab()).resolves.toStrictEqual({
    ok: false,
    error: "Loupe could not open the Tansu tab. denied",
  });
  expect(mocks.chrome.tabs.create).not.toHaveBeenCalled();
});

test("focusing an existing tab reports success", async () => {
  const mocks = installChrome({ tansuOrigin: ORIGIN });
  mocks.chrome.tabs.query.mockResolvedValue([
    { id: 3, windowId: 1, url: `${ORIGIN}/`, status: "complete" },
  ]);
  await expect(runFocusTansuTab()).resolves.toStrictEqual({ ok: true });
});
