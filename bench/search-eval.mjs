import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

import { REPO_ROOT, withVaultServer } from "./eval-server.mjs";
import { parseHunts, rankOf, summarize } from "./search-metrics.mjs";

const { values } = parseArgs({
  options: {
    vault: { type: "string" },
    catalog: { type: "string" },
    hunts: { type: "string" },
    binary: { type: "string", default: join(REPO_ROOT, "target", "debug", "tansu") },
    "baseline-binary": { type: "string" },
    misses: { type: "boolean", default: false },
  },
});
if (values.vault === undefined || values.hunts === undefined) {
  throw new Error("usage: node bench/search-eval.mjs --vault DIR --hunts FILE [--catalog PATH] [--binary PATH] [--baseline-binary PATH] [--misses]");
}

const hunts = parseHunts(await readFile(values.hunts, "utf8"), notePaths(values.catalog));
if (hunts.length === 0) throw new Error("no hunt in the file ends in a note this vault still has");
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
      console.log(`rank ${show(candidate.ranks[index])}\t${hunt.query}\twanted ${hunt.target}; first was ${candidate.first[index]}`);
    }
  });
}

function notePaths(catalog) {
  if (catalog === undefined) return new Map();
  const database = new DatabaseSync(catalog, { readOnly: true });
  try {
    const rows = database.prepare("SELECT note_id, path FROM notes WHERE tombstoned = 0").all();
    return new Map(rows.map((row) => [row.note_id, row.path]));
  } finally {
    database.close();
  }
}

function show(rank) {
  return rank === null ? "-" : String(rank);
}

function evaluate(binary) {
  return withVaultServer({ binary, vault: values.vault }, async ({ search }) => {
    await search("warm up", 10);
    const ranks = [];
    const durations = [];
    const first = [];
    for (const hunt of hunts) {
      const start = performance.now();
      const hits = await search(hunt.query, 10);
      durations.push(performance.now() - start);
      ranks.push(rankOf(hits, hunt.target));
      first.push(hits[0]?.path ?? "nothing");
    }
    return { ranks, first, summary: summarize(ranks, durations) };
  });
}
