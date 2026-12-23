import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { stopProcessGroup } from "./process-group.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRATCH = join(REPO_ROOT, ".work", "tmp");

const SHARED_OPTIONS = {
  vault: { type: "string", value: "DIR", about: "vault to copy and search (required)" },
  hunts: { type: "string", value: "FILE", about: "hunts to replay, one JSON object per line (required)" },
  catalog: { type: "string", value: "PATH", about: "vault.db the hunts were recorded against" },
  binary: { type: "string", value: "PATH", about: "tansu to run (default target/debug/tansu)" },
  misses: { type: "boolean", about: "also print the hunts that missed, with their text" },
  help: { type: "boolean", short: "h", about: "print this help" },
};

export function evalOptions(script, purpose, extra = {}) {
  const options = { ...extra, ...SHARED_OPTIONS };
  const command = `node bench/${script}`;
  const usageError = (message) => {
    console.error(`${command}: ${message}\nRun '${command} --help' for usage.`);
    process.exit(2);
  };
  let values;
  try {
    ({ values } = parseArgs({ options }));
  } catch (error) {
    usageError(error.message);
  }
  if (values.help || Object.keys(values).length === 0) {
    const lines = Object.entries(options).map(
      ([name, { value, about }]) => `  ${`--${name}${value === undefined ? "" : ` ${value}`}`.padEnd(24)}${about}`,
    );
    console.log(
      `${purpose}\n\nUsage: ${command} --vault DIR --hunts FILE [OPTIONS]\n\nOptions:\n${lines.join("\n")}\n\nExample:\n  ${command} --vault .work/tmp/vault --hunts .work/tmp/hunts.jsonl`,
    );
    process.exit(0);
  }
  for (const name of ["vault", "hunts"]) {
    if (values[name] === undefined) usageError(`--${name} is required`);
  }
  return { ...values, binary: resolve(values.binary ?? join(REPO_ROOT, "target", "debug", "tansu")) };
}

export async function withVaultServer({ binary, vault }, use) {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(join(SCRATCH, "search-eval-"));
  let server;
  const cleanUp = async () => {
    if (server !== undefined) await stopProcessGroup(server);
    await rm(root, { recursive: true, force: true });
  };
  const signals = ["SIGINT", "SIGTERM"];
  const interrupted = async (signal) => {
    signals.forEach((name) => process.removeListener(name, interrupted));
    await cleanUp().catch((error) => console.error(error));
    process.kill(process.pid, signal);
  };
  signals.forEach((name) => process.on(name, interrupted));
  try {
    const copy = join(root, "vault");
    await cp(resolve(vault), copy, { recursive: true });
    const env = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data") };
    execFileSync(binary, ["config", "init", "--vault", "Eval", copy], { cwd: REPO_ROOT, env, stdio: "pipe" });
    const base = `http://127.0.0.1:${await freePort()}`;
    server = spawn(binary, ["--port", new URL(base).port], { cwd: REPO_ROOT, env, stdio: "ignore", detached: true });
    await once(server, "spawn");
    return await use(await connect(base, server, copy));
  } finally {
    signals.forEach((name) => process.removeListener(name, interrupted));
    await cleanUp();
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
