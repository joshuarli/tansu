import { afterEach, describe, expect, it, vi } from "vitest";

import { OtherBuildError, ShellCache, type ShellEnvironment } from "./shell-cache.ts";

const ORIGIN = "https://notes.example";
const SHELL = { id: "new", page: "<p>new</p>", assets: ["/assets/app.12345678.js"] };

class Browser {
  readonly stored = new Map<string, Map<string, Response>>();
  readonly requested: string[] = [];
  server: (path: string) => Promise<Response> = (path) => Promise.resolve(new Response(path === "/" ? SHELL.page : path));
  full = false;
  unreadable = false;
  undeletable = false;

  shell(shell = SHELL): ShellCache {
    return new ShellCache(shell, {
      caches: {
        open: (name: string) => Promise.resolve(this.cache(name)),
        keys: () => Promise.resolve([...this.stored.keys()]),
        delete: (name: string) =>
          this.undeletable ? Promise.reject(new DOMException("broken", "UnknownError")) : Promise.resolve(this.stored.delete(name)),
      },
      fetch: (input, init) => this.request(input, init?.signal),
      origin: ORIGIN,
    } as ShellEnvironment);
  }

  private request(input: RequestInfo | URL, signal?: AbortSignal | null): Promise<Response> {
    const path = input instanceof Request ? new URL(input.url).pathname : String(input);
    this.requested.push(path);
    return new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason as Error));
      this.server(path).then(resolve).catch(reject);
    });
  }

  private cache(name: string): Cache {
    const entries = this.stored.get(name) ?? new Map<string, Response>();
    this.stored.set(name, entries);
    return {
      match: (path: string) =>
        this.unreadable ? Promise.reject(new DOMException("broken", "UnknownError")) : Promise.resolve(entries.get(path)?.clone()),
      put: (path: string, response: Response) => {
        if (this.full) return Promise.reject(new DOMException("full", "QuotaExceededError"));
        entries.set(path, response);
        return Promise.resolve();
      },
      addAll: async (requests: Request[]) => {
        const paths = requests.map((request) => new URL(request.url).pathname);
        const responses = await Promise.all(requests.map((request) => this.request(request, request.signal)));
        if (responses.some((response) => !response.ok)) throw new TypeError("a file is missing");
        for (const [index, path] of paths.entries()) entries.set(path, responses[index]!);
      },
    } as unknown as Cache;
  }
}

function navigation(path: string): Request {
  const request = new Request(`${ORIGIN}${path}`);
  Object.defineProperty(request, "mode", { value: "navigate" });
  return request;
}

async function installed(): Promise<{ browser: Browser; shell: ShellCache }> {
  const browser = new Browser();
  const shell = browser.shell();
  await shell.install();
  browser.requested.length = 0;
  return { browser, shell };
}

async function bodyOf(response: Promise<Response> | null): Promise<string> {
  if (response === null) throw new Error("the shell did not answer");
  return (await response).text();
}

describe("page shell", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the server's page while the server answers", async () => {
    const { browser, shell } = await installed();
    browser.server = () => Promise.resolve(new Response("<p>next release</p>"));
    await expect(bodyOf(shell.answer(navigation("/")))).resolves.toBe("<p>next release</p>");
  });

  it.each([
    ["cannot be reached", () => Promise.reject(new TypeError("offline"))],
    ["is behind a failing proxy", () => Promise.resolve(new Response("bad gateway", { status: 502 }))],
  ])("shows the kept page when the server %s", async (_, server) => {
    const { browser, shell } = await installed();
    browser.server = server;
    await expect(bodyOf(shell.answer(navigation("/")))).resolves.toBe(SHELL.page);
  });

  it("shows the kept page when the server is too slow", async () => {
    vi.useFakeTimers();
    const { browser, shell } = await installed();
    browser.server = () => Promise.withResolvers<Response>().promise;
    const page = bodyOf(shell.answer(navigation("/")));
    await vi.advanceTimersByTimeAsync(3000);
    await expect(page).resolves.toBe(SHELL.page);
  });

  it("serves the files of its build without asking the server", async () => {
    const { browser, shell } = await installed();
    await expect(bodyOf(shell.answer(new Request(`${ORIGIN}${SHELL.assets[0]}`)))).resolves.toBe(SHELL.assets[0]);
    expect(browser.requested).toStrictEqual([]);
  });

  it("leaves every other request to the browser", async () => {
    const { shell } = await installed();
    const others = [
      new Request(`${ORIGIN}/api/v2/bootstrap`),
      new Request(`${ORIGIN}/assets/other.12345678.js`),
      new Request(`https://other.example${SHELL.assets[0]}`),
      new Request(`${ORIGIN}${SHELL.assets[0]}`, { method: "POST" }),
      navigation("/setup"),
      navigation("/api/v2/health"),
    ];
    expect(others.map((request) => shell.answer(request))).toStrictEqual(others.map(() => null));
  });

  it("does not install when the server has moved to another build", async () => {
    const browser = new Browser();
    browser.server = () => Promise.resolve(new Response("<p>newer</p>"));
    await expect(browser.shell().install()).rejects.toBeInstanceOf(OtherBuildError);
    expect([...browser.stored.keys()]).toStrictEqual([]);
  });

  it("keeps no page when one of its files is missing", async () => {
    const browser = new Browser();
    browser.server = (path) => Promise.resolve(path === "/" ? new Response(SHELL.page) : new Response("", { status: 404 }));
    await expect(browser.shell().install()).rejects.toBeInstanceOf(TypeError);
    expect([...browser.stored.keys()]).toStrictEqual([]);
  });

  it("keeps nothing when the page cannot be stored", async () => {
    const browser = new Browser();
    browser.full = true;
    await expect(browser.shell().install()).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect([...browser.stored.keys()]).toStrictEqual([]);
  });

  it("stops installing when the server stalls, and keeps nothing", async () => {
    vi.useFakeTimers();
    const browser = new Browser();
    browser.server = (path) => path === "/" ? Promise.resolve(new Response(SHELL.page)) : Promise.withResolvers<Response>().promise;
    const [outcome] = await Promise.all([
      browser.shell().install().catch((error: unknown) => error),
      vi.advanceTimersByTimeAsync(60_000),
    ]);
    expect(outcome).toMatchObject({ name: "AbortError" });
    expect([...browser.stored.keys()]).toStrictEqual([]);
  });

  it("reports why the install failed when its remains cannot be removed", async () => {
    const browser = new Browser();
    browser.full = true;
    browser.undeletable = true;
    await expect(browser.shell().install()).rejects.toMatchObject({
      errors: [{ name: "QuotaExceededError" }, { name: "UnknownError" }],
    });
  });

  it("asks the server when the browser cannot read its storage", async () => {
    const { browser, shell } = await installed();
    browser.unreadable = true;
    await expect(bodyOf(shell.answer(navigation("/")))).resolves.toBe(SHELL.page);
    await expect(bodyOf(shell.answer(new Request(`${ORIGIN}${SHELL.assets[0]}`)))).resolves.toBe(SHELL.assets[0]);
    expect(browser.requested).toStrictEqual(["/", SHELL.assets[0]]);
  });

  it("deletes older builds and no other cache", async () => {
    const { browser, shell } = await installed();
    browser.stored.set("tansu-shell-old", new Map());
    browser.stored.set("something-else", new Map());
    await shell.deleteOthers();
    expect([...browser.stored.keys()]).toStrictEqual(["tansu-shell-new", "something-else"]);
  });
});
