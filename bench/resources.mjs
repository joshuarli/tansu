import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

export function parseCpuTime(text) {
  const match = /^(?:(\d+)-)?([\d:]+(?:\.\d+)?)$/.exec(text);
  if (match === null) throw new Error(`unrecognized cpu time: ${text}`);
  const parts = match[2].split(":").map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return Math.round((Number(match[1] ?? 0) * 86_400 + seconds) * 1000);
}

export function parsePsTable(output) {
  const rows = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      cpuMs: parseCpuTime(match[4]),
      command: match[5],
    });
  }
  return rows;
}

export function readProcessTable() {
  return parsePsTable(execFileSync("ps", ["-Ao", "pid=,ppid=,rss=,time=,comm="], { encoding: "utf8" }));
}

export function descendantPids(rows, rootPid) {
  const children = new Map();
  for (const row of rows) {
    const siblings = children.get(row.parentPid) ?? [];
    siblings.push(row.pid);
    children.set(row.parentPid, siblings);
  }
  const seen = new Set();
  const pending = [rootPid];
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    pending.push(...(children.get(pid) ?? []));
  }
  return seen;
}

export function sumUsage(rows, pids) {
  let rssBytes = 0;
  let cpuMs = 0;
  let processes = 0;
  for (const row of rows) {
    if (!pids.has(row.pid)) continue;
    rssBytes += row.rssBytes;
    cpuMs += row.cpuMs;
    processes += 1;
  }
  return { rssBytes, cpuMs, processes };
}

export function browserPids(rows, benchPid, serverPid) {
  const pids = descendantPids(rows, benchPid);
  pids.delete(benchPid);
  for (const pid of descendantPids(rows, serverPid)) pids.delete(pid);
  for (const row of rows) {
    if (row.command === "ps" || row.command.endsWith("/ps")) pids.delete(row.pid);
  }
  return pids;
}

export function parseProcIo(text) {
  const fields = new Map(text.split("\n").map((line) => line.split(": ")));
  const readBytes = Number(fields.get("read_bytes"));
  const writeBytes = Number(fields.get("write_bytes"));
  if (!Number.isFinite(readBytes) || !Number.isFinite(writeBytes)) throw new Error("unrecognized /proc io format");
  return { readBytes, writeBytes };
}

export function parseProcStatCpuTicks(text) {
  const afterName = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(afterName[11]) + Number(afterName[12]);
  if (!Number.isFinite(ticks)) throw new Error("unrecognized /proc stat format");
  return ticks;
}

export function createResourceSampler(platform = process.platform) {
  const linux = platform === "linux";
  const ticksPerSecond = linux ? Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })) : 0;
  return {
    ioAvailable: linux,
    async sample(rows, pids) {
      const usage = sumUsage(rows, pids);
      if (!linux) return { ...usage, io: null };
      let cpuMs = 0;
      const io = { readBytes: 0, writeBytes: 0 };
      for (const pid of pids) {
        const stat = await readIfPresent(`/proc/${pid}/stat`);
        if (stat === undefined) continue;
        cpuMs += (parseProcStatCpuTicks(stat) * 1000) / ticksPerSecond;
        const counters = await readIfPresent(`/proc/${pid}/io`);
        if (counters === undefined) continue;
        const parsed = parseProcIo(counters);
        io.readBytes += parsed.readBytes;
        io.writeBytes += parsed.writeBytes;
      }
      return { ...usage, cpuMs: Math.round(cpuMs), io };
    },
  };
}

async function readIfPresent(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return undefined;
    throw error;
  }
}
