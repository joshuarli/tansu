import { readFile } from "node:fs/promises";

import { evalOptions, notePaths, withVaultServer } from "./eval-server.mjs";
import { hazyWords, noteStatistics, roundsSummary } from "./clue-metrics.mjs";
import { parseHunts, rankOf } from "./search-metrics.mjs";

const FACES = 5;
const ROUNDS = 6;
const RESEMBLES = 0.15;

const values = evalOptions("clue-eval.mjs", "Play hunts through the clue API and report how many rounds each takes.");

const hunts = parseHunts(await readFile(values.hunts, "utf8"), notePaths(values.catalog));
if (hunts.length === 0) throw new Error("no hunt in the file ends in a note this vault still has");
await withVaultServer({ binary: values.binary, vault: values.vault }, async ({ vault, clues, search }) => {
  const notes = await noteStatistics(vault);
  const played = [];
  for (const hunt of hunts) {
    const fragments = hazyWords(hunt.query, notes);
    const rank = rankOf(await search(fragments.join(" "), FACES * ROUNDS), hunt.target);
    played.push({
      hunt,
      fragments,
      paging: rank === null ? null : Math.ceil(rank / FACES),
      withoutFeedback: await play(hunt.target, fragments, clues, () => 0),
      withFeedback: await play(hunt.target, fragments, clues, (path) => notes.likeness(path, hunt.target)),
    });
  }
  console.table({
    "search, five at a time": roundsSummary(played.map((hunt) => hunt.paging), ROUNDS),
    "clues, dropping only": roundsSummary(played.map((hunt) => hunt.withoutFeedback), ROUNDS),
    "clues, with close": roundsSummary(played.map((hunt) => hunt.withFeedback), ROUNDS),
  });
  if (values.misses) {
    for (const { hunt, fragments, paging, withFeedback } of played) {
      console.log(`paging ${paging ?? "-"}\tclues ${withFeedback ?? "-"}\t${fragments.join(" ")}\twanted ${hunt.target}`);
    }
  }
});

async function play(target, fragments, clues, likeness) {
  const close = [];
  const dropped = [];
  for (let round = 1; round <= ROUNDS; round += 1) {
    const { candidates } = await clues({ fragments, close, dropped, limit: FACES });
    if (candidates.some((candidate) => candidate.path === target)) return round;
    if (candidates.length === 0) return null;
    const [nearest] = candidates.toSorted((left, right) => likeness(right.path) - likeness(left.path));
    for (const candidate of candidates) {
      if (candidate === nearest && close.length < 8 && likeness(candidate.path) >= RESEMBLES) close.push(candidate.noteId);
      else dropped.push(candidate.noteId);
    }
  }
  return null;
}
