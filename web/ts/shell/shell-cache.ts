const NAME_PREFIX = "tansu-shell-";
const PAGE = "/";
const PAGE_WAIT_MS = 3000;

export type Shell = {
  /** Names the cache. Differs for every build. */
  id: string;
  /** The exact page of this build. */
  page: string;
  /** Fingerprinted files that the page loads. */
  assets: readonly string[];
};

export type ShellEnvironment = {
  caches: Pick<CacheStorage, "open" | "keys" | "delete">;
  fetch: typeof fetch;
  origin: string;
};

export class OtherBuildError extends Error {
  override readonly name = "OtherBuildError";
}

/** Keeps the files of one build so that the page loads without the server. It never stores an API response. */
export class ShellCache {
  private readonly name: string;
  private readonly assets: ReadonlySet<string>;

  constructor(private readonly shell: Shell, private readonly environment: ShellEnvironment) {
    this.name = `${NAME_PREFIX}${shell.id}`;
    this.assets = new Set(shell.assets);
  }

  /** Stores the whole build or fails, so that a page is never kept without the files it needs. */
  async install(): Promise<void> {
    const page = await this.environment.fetch(PAGE, { cache: "no-store" });
    if (!page.ok || page.redirected || await page.clone().text() !== this.shell.page) {
      throw new OtherBuildError("the server has another build");
    }
    try {
      const cache = await this.environment.caches.open(this.name);
      await cache.addAll(this.shell.assets);
      await cache.put(PAGE, page);
    } catch (error) {
      await this.environment.caches.delete(this.name);
      throw error;
    }
  }

  async deleteOthers(): Promise<void> {
    const names = await this.environment.caches.keys();
    const others = names.filter((name) => name.startsWith(NAME_PREFIX) && name !== this.name);
    await Promise.all(others.map((name) => this.environment.caches.delete(name)));
  }

  /** Answers a request for the shell, or returns null to leave the request to the browser. */
  answer(request: Request): Promise<Response> | null {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.origin !== this.environment.origin) return null;
    if (request.mode === "navigate") return url.pathname === PAGE ? this.page(request) : null;
    return this.assets.has(url.pathname) ? this.asset(request, url.pathname) : null;
  }

  /** The server's page when it answers in time, so that a new release shows on the next load. */
  private async page(request: Request): Promise<Response> {
    const kept = await this.kept(PAGE);
    if (kept === undefined) return this.environment.fetch(request);
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), PAGE_WAIT_MS);
    try {
      const response = await this.environment.fetch(request, { signal: limit.signal });
      return response.status >= 500 ? kept : response;
    } catch {
      return kept;
    } finally {
      clearTimeout(timer);
    }
  }

  private async asset(request: Request, path: string): Promise<Response> {
    return await this.kept(path) ?? this.environment.fetch(request);
  }

  private async kept(path: string): Promise<Response | undefined> {
    const cache = await this.environment.caches.open(this.name);
    return cache.match(path);
  }
}
