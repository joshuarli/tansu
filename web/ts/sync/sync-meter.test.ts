import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Measurement, runProbes, sendMeasurementsTo } from "../telemetry/measure.ts";
import type { Note } from "./note.ts";
import { SyncMeter } from "./sync-meter.ts";

type State = Pick<Note, "noteId" | "local" | "sending" | "problem">;

const settled: State = { noteId: "a", local: null, sending: null, problem: null };
const changed = { ...settled, local: {} } as State;
const refused = { ...changed, problem: {} } as State;

describe("the measure of synchronization", () => {
  let measured: Measurement[] = [];
  let now = 0;
  let meter = new SyncMeter(() => now);
  const seen = () => measured.splice(0).map(({ operation, outcome, durationMs }) => [operation, outcome, durationMs]);

  beforeEach(() => {
    measured = [];
    now = 0;
    meter = new SyncMeter(() => now);
    sendMeasurementsTo((measurement) => measured.push(measurement));
    meter.observe([settled], false);
  });

  afterEach(() => {
    meter.stop();
    sendMeasurementsTo(null);
  });

  function at(time: number, notes: State[], isOffline = false) {
    now = time;
    meter.observe(notes, isOffline);
  }

  it("times a change from when it is made until the server has it", () => {
    at(100, [changed]);
    at(200, [changed]);
    at(350, [settled]);
    at(400, [settled]);
    expect(seen()).toStrictEqual([["web.sync", "ok", 250]]);
  });

  it("keeps changes that waited for a connection apart", () => {
    at(100, [changed]);
    at(200, [changed], true);
    at(5000, [changed]);
    at(5100, [settled]);
    expect(seen()).toStrictEqual([["web.reconnect", "ok", 4800], ["web.sync.offline", "ok", 5000]]);
  });

  it("does not call a refused change delivered", () => {
    at(100, [changed]);
    at(200, [refused]);
    expect(seen()).toStrictEqual([]);
  });

  it("reports a change that waits too long as a failure only while online", () => {
    at(100, [changed]);
    now = 50_000;
    runProbes();
    expect(seen()).toStrictEqual([]);
    now = 70_100;
    runProbes();
    at(80_000, [changed], true);
    runProbes();
    expect(seen()).toStrictEqual([["web.sync.waiting", "failed", 70_000], ["web.sync.waiting", "ok", 79_900]]);
  });
});
