import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  browserPids,
  descendantPids,
  parseCpuTime,
  parseProcIo,
  parseProcStatCpuTicks,
  parsePsTable,
  sumUsage,
} from "./resources.mjs";

const TABLE = [
  "    1     0   1000     0:01.50 /sbin/launchd",
  "  100     1   2000    10:00.00 /usr/bin/node",
  "  200   100   4000     0:02.25 /opt/tansu/target/debug/tansu",
  "  201   200   1000     0:00.75 /opt/tansu/target/debug/tansu helper",
  "  300   100  50000  1:02:03.50 /Applications/Chrome Beta.app/Contents/MacOS/Chrome",
  "  301   300  20000     0:10.00 /Applications/Chrome Beta.app/Contents/Helpers/Renderer",
  "  400   100    500     0:00.01 /bin/ps",
  "  900     1   7000     5:00.00 /usr/bin/unrelated",
].join("\n");

describe("cpu time parsing", () => {
  it("parses minutes, hours and days with fractional seconds", () => {
    assert.equal(parseCpuTime("0:01.50"), 1500);
    assert.equal(parseCpuTime("10:00.00"), 600_000);
    assert.equal(parseCpuTime("1:02:03.50"), 3_723_500);
    assert.equal(parseCpuTime("2-01:00:00"), 176_400_000);
    assert.equal(parseCpuTime("00:00:07"), 7000);
  });

  it("rejects text that is not a cpu time", () => {
    assert.throws(() => parseCpuTime("n/a"), /unrecognized cpu time/);
  });
});

describe("process table", () => {
  const rows = parsePsTable(TABLE);

  it("keeps command paths that contain spaces", () => {
    assert.equal(rows.length, 8);
    assert.equal(rows[4].command, "/Applications/Chrome Beta.app/Contents/MacOS/Chrome");
    assert.equal(rows[4].rssBytes, 50_000 * 1024);
  });

  it("sums the server tree without unrelated processes", () => {
    const usage = sumUsage(rows, descendantPids(rows, 200));
    assert.deepEqual(usage, { rssBytes: 5000 * 1024, cpuMs: 3000, processes: 2 });
  });

  it("attributes browser processes without the bench, server or ps processes", () => {
    const pids = browserPids(rows, 100, 200);
    assert.deepEqual([...pids].toSorted((a, b) => a - b), [300, 301]);
    assert.deepEqual(sumUsage(rows, pids), { rssBytes: 70_000 * 1024, cpuMs: 3_733_500, processes: 2 });
  });
});

describe("linux proc parsing", () => {
  it("reads io byte counters", () => {
    const text = "rchar: 10\nwchar: 20\nsyscr: 1\nsyscw: 2\nread_bytes: 4096\nwrite_bytes: 8192\ncancelled_write_bytes: 0\n";
    assert.deepEqual(parseProcIo(text), { readBytes: 4096, writeBytes: 8192 });
    assert.throws(() => parseProcIo("rchar: 1"), /unrecognized/);
  });

  it("sums user and system ticks when the command name contains spaces and parentheses", () => {
    const text = "42 (my (odd) name) S 1 42 42 0 -1 4194560 100 0 0 0 150 25 0 0 20 0 1 0 100 1000 10";
    assert.equal(parseProcStatCpuTicks(text), 175);
  });
});
