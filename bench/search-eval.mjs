import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { stopProcessGroup } from "./process-group.mjs";
import { parseHunts, rankOf, summarize } from "./search-metrics.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRATCH = join(REPO_ROOT, ".work", "tmp");

const { values } = parseArgs({
  options: {
    vault: { type: "string" },
    state: { type: "string" },
    hunts: { type: "string" },
    binary: { type: "string", default: join(REPO_ROOT, "target", "debug", "tansu") },
    "baseline-binary": { type: "string" },
    misses: { type: "boolean", default: false },
  },
});
if (values.vault === undefined || values.hunts === undefined) {
  throw new Error("usage: node bench/search-eval.mjs --vault DIR --hunts FILE [--state DIR] [--binary PATH] [--baseline-binary PATH] [--misses]");
}

const hunts = parseHunts(await readFile(values.hunts, "utf8"));
if (hunts.length === 0) throw new Error("no hunt in the file ends in an opened note");
const candidate = await evaluate(resolve(values.binary));
const baseline = values["baseline-binary"] === undefined ? undefined : await evaluate(resolve(values["baseline-binary"]));

const report = { candidate: candidate.summary };
if (baseline !== undefined) report.baseline = baseline.summary;
console.table(report);
if (baseline !== undefined) {
  hunts.forEach((hunt, index) => {
    if (candidate.ranks[index] !== baseline.ranks[index]) {
      console.log(`${show(baseline.ranks[index])} -> ${show(candidate.ranks[index])}\t${hunt.query}`);
    }
  });
}
if (values.misses) {
  hunts.forEach((hunt, index) => {
    if (candidate.ranks[index] !== 1) {
      console.log(`rank ${show(candidate.ranks[index])}\t${hunt.query}\twanted ${hunt.target.path ?? hunt.target.noteId}; first was ${candidate.first[index]}`);
    }
  });
}

function show(rank) {
  return rank === null ? "-" : String(rank);
}

async function evaluate(binary) {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(join(SCRATCH, "search-eval-"));
  let server;
  try {
    const vault = join(root, "vault");
    await cp(resolve(values.vault), vault, { recursive: true });
    if (values.state !== undefined) await cp(resolve(values.state), join(root, "data", "tansu"), { recursive: true });
    const env = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data") };
    execFileSync(binary, ["config", "init", "--vault", "Eval", vault], { cwd: REPO_ROOT, env, stdio: "pipe" });
    const base = `http://127.0.0.1:${await freePort()}`;
    server = spawn(binary, ["--port", new URL(base).port], { cwd: REPO_ROOT, env, stdio: "ignore", detached: true });
    const bootstrap = await ready(base, server);
    const search = async (query) => {
      const response = await fetch(`${base}/api/v2/vaults/${bootstrap.vaults[0].vaultId}/search`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: base,
          "x-tansu-server-instance": bootstrap.serverInstanceId,
        },
        body: JSON.stringify({ query, mode: "default", limit: 10, overlays: [] }),
      });
      if (!response.ok) throw new Error(`search returned ${response.status}: ${await response.text()}`);
      return (await response.json()).hits;
    };
    await search("warm up");
    const ranks = [];
    const durations = [];
    const first = [];
    for (const hunt of hunts) {
      const start = performance.now();
      const hits = await search(hunt.query);
      durations.push(performance.now() - start);
      ranks.push(rankOf(hits, hunt.target));
      first.push(hits[0]?.path ?? "nothing");
    }
    return { ranks, first, summary: summarize(ranks, durations) };
  } finally {
    if (server !== undefined) await stopProcessGroup(server);
    await rm(root, { recursive: true, force: true });
  }
}

async function ready(base, server) {
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`tansu exited with ${server.exitCode}`);
    const response = await fetch(`${base}/api/v2/bootstrap`).catch(() => undefined);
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
