import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function noteStatistics(vault) {
  const files = await readdir(vault, { recursive: true });
  const notes = files.filter((path) => path.endsWith(".md") && !path.split("/").some((part) => part.startsWith(".")));
  const texts = await Promise.all(notes.map(async (path) => [path, `${path} ${await readFile(join(vault, path), "utf8")}`]));
  return statistics(new Map(texts));
}

export function statistics(texts) {
  const counts = new Map([...texts].map(([path, text]) => [path, countWords(text)]));
  const holding = new Map();
  for (const words of counts.values()) {
    for (const word of words.keys()) holding.set(word, (holding.get(word) ?? 0) + 1);
  }
  const share = (word) => (holding.get(word) ?? 0) / counts.size;
  const vectors = new Map();
  const vector = (path) => {
    if (!vectors.has(path)) {
      const weights = new Map(
        [...(counts.get(path) ?? [])].map(([word, count]) => [word, (1 + Math.log(count)) * -Math.log(share(word))]),
      );
      vectors.set(path, { weights, length: Math.hypot(...weights.values()) });
    }
    return vectors.get(path);
  };
  return {
    share,
    likeness: (left, right) => {
      const [one, other] = [vector(left), vector(right)];
      let shared = 0;
      for (const [word, weight] of one.weights) shared += weight * (other.weights.get(word) ?? 0);
      return shared === 0 ? 0 : shared / (one.length * other.length);
    },
  };
}

export function hazyWords(query, { share }) {
  const words = [...countWords(query).keys()];
  const known = words.filter((word) => share(word) > 0 && share(word) < 0.2);
  const byCommonness = known.toSorted((left, right) => share(right) - share(left));
  const kept = new Set(byCommonness.slice(0, Math.max(1, Math.floor(byCommonness.length / 2))));
  return kept.size === 0 ? words : words.filter((word) => kept.has(word));
}

export function roundsSummary(rounds, limit) {
  const found = rounds.filter((round) => round !== null);
  const within = (last) => found.filter((round) => round <= last).length / rounds.length;
  return {
    hunts: rounds.length,
    round1: within(1),
    round2: within(2),
    round3: within(3),
    found: within(limit),
    meanRounds: rounds.reduce((sum, round) => sum + (round ?? limit + 1), 0) / rounds.length,
  };
}

function countWords(text) {
  const counts = new Map();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}
