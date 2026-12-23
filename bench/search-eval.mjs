import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { evalOptions, notePaths, withVaultServer } from "./eval-server.mjs";
import { parseHunts, rankOf, summarize } from "./search-metrics.mjs";

const values = evalOptions("search-eval.mjs", "Replay hunts against search and report how high the wanted note ranks.", {
  "baseline-binary": { type: "string", value: "PATH", about: "older tansu to compare with" },
});

const hunts = parseHunts(await readFile(values.hunts, "utf8"), notePaths(values.catalog));
if (hunts.length === 0) throw new Error("no hunt in the file ends in a note this vault still has");
const candidate = await evaluate(values.binary);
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
