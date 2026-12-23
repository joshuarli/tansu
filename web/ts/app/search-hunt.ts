import type { HuntQuery, V2SearchHit } from "../types.generated.ts";

const MAX_QUERIES = 64;
const MAX_SHOWN = 20;

export function withShownResults(queries: HuntQuery[], query: string, hits: V2SearchHit[], atMs: number): HuntQuery[] {
  const shown = hits
    .flatMap(({ identity }) => identity.kind === "newLocalDraft" ? [] : [identity.noteId])
    .slice(0, MAX_SHOWN);
  const earlier = queries.at(-1)?.query === query ? queries.slice(0, -1) : queries;
  return [...earlier, { query, atMs, shown }].slice(-MAX_QUERIES);
}
