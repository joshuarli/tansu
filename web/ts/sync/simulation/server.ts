import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ServerIdentity } from "../../app/identity.ts";
import { createV2ApiClient, type V2ApiClient } from "../../app/v2-api.ts";

export const FAILURE_POINTS = [
  "IntentCommitted",
  "SnapshotWritePermissionDenied",
  "SnapshotWritten",
  "CatalogTransitionCommitted",
  "VisibleFileStorageFull",
  "VisibleFileReplaced",
  "DirectorySynced",
  "CompletionCommitted",
  "BeforeEventPublish",
  "AfterEventPublish",
  "ResponseReady",
] as const;

/** A real server with one vault, whose process, disk and clock the simulation controls. */
export class SimulatedServer {
  readonly url: string;
  /** Every process that ended without being told to, and what it printed. */
  readonly output: string[] = [];
  private process: ChildProcess | null = null;
  private clockOffset = 0;

  private constructor(
    private readonly binary: string,
    private readonly root: string,
    private readonly port: number,
  ) {
    this.url = `http://127.0.0.1:${port}`;
  }

  static async create(binary: string, root: string): Promise<SimulatedServer> {
    const server = new SimulatedServer(binary, root, await freePort());
    await Promise.all(["live/vault", "config", "home", "tmp"].map((path) => mkdir(join(root, path), { recursive: true })));
    execFileSync(binary, ["config", "init", "--vault", "Simulation", join(root, "live/vault")], {
      env: server.environment(),
      stdio: "pipe",
    });
    await server.start();
    return server;
  }

  get isRunning(): boolean {
    return this.process !== null && this.process.exitCode === null && this.process.signalCode === null;
  }

  /** Starts the server, again when an armed failure point ends it during its startup work. */
  async start(clockOffset = this.clockOffset): Promise<void> {
    this.clockOffset = clockOffset;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await this.launch()) return;
    }
    throw new Error(`the server did not start:\n${this.output.join("").slice(-4000)}`);
  }

  private async launch(): Promise<boolean> {
    if (this.isRunning) return true;
    const started = spawn(this.binary, ["--port", String(this.port)], {
      env: this.environment(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process = started;
    for (const stream of [started.stdout, started.stderr]) {
      stream.on("data", (chunk: Buffer) => this.output.push(chunk.toString("utf8")));
    }
    const deadline = Date.now() + 20_000;
    while (this.isRunning) {
      const ready = await fetch(`${this.url}/api/v2/health`).then((response) => response.ok).catch(() => false);
      if (ready) return true;
      if (Date.now() > deadline) throw new Error("the server does not answer");
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    return false;
  }

  async kill(): Promise<void> {
    const current = this.process;
    this.process = null;
    if (current === null || current.exitCode !== null || current.signalCode !== null) return;
    const exited = once(current, "exit");
    current.kill("SIGKILL");
    await exited;
  }

  async failAt(point: (typeof FAILURE_POINTS)[number] | null): Promise<void> {
    await (point === null
      ? rm(join(this.root, "failure-point"), { force: true })
      : writeFile(join(this.root, "failure-point"), point));
  }

  /** Copies the vault and the server's state. The server must be stopped. */
  async backUp(name = "backup"): Promise<void> {
    this.assertStopped();
    await rm(join(this.root, name), { recursive: true, force: true });
    await cp(join(this.root, "live"), join(this.root, name), { recursive: true });
  }

  async restore(name = "backup"): Promise<void> {
    this.assertStopped();
    await rename(join(this.root, "live"), join(this.root, "replaced"));
    await cp(join(this.root, name), join(this.root, "live"), { recursive: true });
    await rm(join(this.root, "replaced"), { recursive: true });
  }

  async files(): Promise<Map<string, string>> {
    const vault = join(this.root, "live/vault");
    const entries = await readdir(vault, { recursive: true });
    const paths = entries.filter((path) => path.endsWith(".md") && !path.startsWith("."));
    return new Map(await Promise.all(
      paths.map(async (path) => [path, await readFile(join(vault, path), "utf8")] as const),
    ));
  }

  /** Changes a file the way another program would. */
  async writeFile(path: string, text: string): Promise<void> {
    await writeFile(join(this.root, "live/vault", path), text);
  }

  async identity(): Promise<ServerIdentity> {
    const { serverInstanceId, vaults } = await this.client().bootstrap();
    const [vault] = vaults;
    if (vault === undefined) throw new Error("the server has no vault");
    return { serverInstanceId, vaultId: vault.vaultId } as ServerIdentity;
  }

  /** A client that waits while the server is busy with the devices, and starts it after a failure. */
  client(): V2ApiClient {
    return createV2ApiClient({
      fetch: async (input, init) => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const response = await this.fetch(input, init).catch((error: unknown) => new Error(String(error), { cause: error }));
          if (response instanceof Response && response.status !== 429 && response.status !== 503) return response;
          if (Date.now() > deadline) {
            const refusal = response instanceof Response ? `${response.status} ${await response.text()}` : String(response);
            throw new Error(`the server kept refusing ${input}: ${refusal}`);
          }
          await this.start();
          await new Promise((resolve) => {
            setTimeout(resolve, 50);
          });
        }
      },
    });
  }

  readonly fetch: typeof fetch = (input, init) => {
    if (typeof input !== "string") throw new TypeError("the client requests paths");
    const headers = new Headers(init?.headers);
    headers.set("Origin", this.url);
    return fetch(`${this.url}${input}`, { ...init, headers });
  };

  /** The texts of every conflict draft, which the API lists only one note at a time. */
  async drafts(identity: ServerIdentity): Promise<{ noteId: string; draftId: number; content: string }[]> {
    const tenants = join(this.root, "live/data/tansu/tenants");
    const [tenant = ""] = await readdir(tenants);
    const database = new DatabaseSync(join(tenants, tenant, "vaults", identity.vaultId, "vault.db"), { readOnly: true });
    const rows = database.prepare("SELECT note_id, draft_id FROM conflict_drafts").all();
    database.close();
    const vault = this.client().forVault(identity.serverInstanceId, identity.vaultId);
    return Promise.all(rows.map(async (row) => {
      const noteId = String(row["note_id"]);
      const draftId = Number(row["draft_id"]);
      const { content } = await vault.openConflictDraft(noteId, draftId);
      return { noteId, draftId, content };
    }));
  }

  private assertStopped() {
    if (this.isRunning) throw new Error("the server is running");
  }

  private environment(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HOME: join(this.root, "home"),
      XDG_CONFIG_HOME: join(this.root, "config"),
      XDG_DATA_HOME: join(this.root, "live/data"),
      XDG_CACHE_HOME: join(this.root, "home/cache"),
      TMPDIR: join(this.root, "tmp"),
      TANSU_LOGS: "buffer",
      TANSU_FAILURE_POINT_FILE: join(this.root, "failure-point"),
      TANSU_CLOCK_OFFSET_MS: String(this.clockOffset),
    };
  }
}

async function freePort(): Promise<number> {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  if (address === null || typeof address === "string") throw new Error("no free port");
  return address.port;
}
