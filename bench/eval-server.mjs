import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { stopProcessGroup } from "./process-group.mjs";

export const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRATCH = join(REPO_ROOT, ".work", "tmp");

export async function withVaultServer({ binary, vault }, use) {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(join(SCRATCH, "search-eval-"));
  try {
    const copy = join(root, "vault");
    await cp(resolve(vault), copy, { recursive: true });
    const env = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data") };
    execFileSync(binary, ["config", "init", "--vault", "Eval", copy], { cwd: REPO_ROOT, env, stdio: "pipe" });
    const base = `http://127.0.0.1:${await freePort()}`;
    const server = spawn(binary, ["--port", new URL(base).port], { cwd: REPO_ROOT, env, stdio: "ignore", detached: true });
    await once(server, "spawn");
    try {
      return await use(await connect(base, server, copy));
    } finally {
      await stopProcessGroup(server);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export function notePaths(catalog) {
  if (catalog === undefined) return new Map();
  const database = new DatabaseSync(catalog, { readOnly: true });
  try {
    const rows = database.prepare("SELECT note_id, path FROM notes WHERE tombstoned = 0").all();
    return new Map(rows.map((row) => [row.note_id, row.path]));
  } finally {
    database.close();
  }
}

async function connect(base, server, vault) {
  const bootstrap = await ready(base, server);
  const post = async (path, body) => {
    const response = await fetch(`${base}/api/v2/vaults/${bootstrap.vaults[0].vaultId}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: base,
        "x-tansu-server-instance": bootstrap.serverInstanceId,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
    return response.json();
  };
  return {
    vault,
    clues: (request) => post("/search/clues", request),
    search: async (query, limit) => (await post("/search", { query, mode: "default", limit, overlays: [] })).hits,
  };
}

async function ready(base, server) {
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`tansu exited with ${server.exitCode}`);
    const response = await fetch(`${base}/api/v2/bootstrap`, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    if (response?.ok) return response.json();
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("tansu did not become ready");
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}
