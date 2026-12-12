import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import { join, relative } from "node:path";
import { pipeline } from "node:stream/promises";

export async function fileIdentity(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return { path, bytes: (await stat(path)).size, sha256: hash.digest("hex") };
}

export async function treeIdentity(roots) {
  const entries = [];
  for (const root of roots) await collectFiles(root, root, entries);
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = createHash("sha256");
  let bytes = 0;
  for (const entry of entries) {
    hash.update(`${entry.key}\0${entry.sha256}\0`);
    bytes += entry.bytes;
  }
  return { files: entries.length, bytes, sha256: hash.digest("hex") };
}

async function collectFiles(base, directory, entries) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) {
      await collectFiles(base, path, entries);
    } else {
      const content = await readFile(path);
      entries.push({
        key: `${relative(join(base, ".."), path)}`,
        bytes: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
      });
    }
  }
}

export function collectHostContext() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemoryBytes: os.totalmem(),
    node: process.version,
  };
}

export function collectSourceContext(repoRoot) {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
  return { revision, dirty: status.trim() !== "" };
}

export function rustcVersion() {
  return execFileSync("rustc", ["--version"], { encoding: "utf8" }).trim();
}

export function loadAverage() {
  return os.loadavg().map((value) => Math.round(value * 100) / 100);
}

export function formatContext(context) {
  const { source, host, options, sessions } = context;
  const lines = [
    `revision: ${source.revision}${source.dirty ? " (dirty working tree)" : ""}`,
    `host: ${host.platform}/${host.arch} ${host.osRelease}, ${host.cpuCount} x ${host.cpuModel}, ${host.totalMemoryBytes} bytes memory, node ${host.node}`,
    `options: ${JSON.stringify(options)}`,
  ];
  const sides = [...new Set(sessions.map((session) => session.side))];
  for (const side of sides) {
    const group = sessions.filter((session) => session.side === side);
    const session = group[0];
    const loads = group.flatMap((item) => [item.loadAverage.start[0], item.loadAverage.end[0]]);
    lines.push(
      `${side ?? "session"} (${group.length} ${group.length === 1 ? "session" : "sessions"}): server ${session.server.path} profile=${session.server.profile} bytes=${session.server.bytes} sha256=${session.server.sha256.slice(0, 16)}`,
      `  fixture: files=${session.fixture.files} bytes=${session.fixture.bytes} sha256=${session.fixture.sha256.slice(0, 16)}; web manifest sha256=${session.webManifestSha256.slice(0, 16)}`,
      `  browsers: ${JSON.stringify(session.browserVersions)}; 1-minute load ${Math.min(...loads)}-${Math.max(...loads)}; io counters ${session.ioAvailable ? "available" : "unavailable on this platform"}`,
    );
  }
  return lines.join("\n");
}
