export function parseHunts(text, notePaths) {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const hunt = JSON.parse(line);
      if (typeof hunt.query === "string" && typeof hunt.target === "string") {
        return { query: hunt.query, target: hunt.target };
      }
      if (Array.isArray(hunt.queries) && hunt.queries.length > 0 && hunt.opened !== undefined) {
        if (hunt.opened !== null && notePaths.size === 0) {
          throw new Error(`hunt ${index + 1} names its note by id: pass --catalog`);
        }
        const target = notePaths.get(hunt.opened?.noteId);
        return target === undefined ? null : { query: firstAttempt(hunt.queries.map((item) => item.query)), target };
      }
      throw new Error(`hunt ${index + 1} is neither a journal entry nor {"query", "target"}`);
    })
    .filter((hunt) => hunt !== null);
}

export function firstAttempt(queries) {
  const end = queries.findIndex((query, index) => index + 1 < queries.length && !queries[index + 1].startsWith(query));
  return queries[end === -1 ? queries.length - 1 : end];
}

export function rankOf(hits, target) {
  const index = hits.findIndex((hit) => hit.path === target);
  return index === -1 ? null : index + 1;
}

export function summarize(ranks, durations) {
  const within = (limit) => ranks.filter((rank) => rank !== null && rank <= limit).length / ranks.length;
  return {
    hunts: ranks.length,
    mrr: ranks.reduce((sum, rank) => sum + (rank === null ? 0 : 1 / rank), 0) / ranks.length,
    recallAt1: within(1),
    recallAt5: within(5),
    recallAt10: within(10),
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
  };
}

function percentile(values, fraction) {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}
