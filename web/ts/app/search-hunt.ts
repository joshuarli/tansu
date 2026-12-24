import type { HuntQuery, V2SearchHit } from "../types.generated.ts";

const MAX_QUERIES = 64;
const MAX_SHOWN = 20;

export function savedNoteIds(hits: V2SearchHit[]): string[] {
  return hits.flatMap(({ identity }) => identity.kind === "newLocalDraft" ? [] : [identity.noteId]);
}

export function withShownResults(queries: HuntQuery[], query: string, noteIds: string[], atMs: number): HuntQuery[] {
  const earlier = queries.at(-1)?.query === query ? queries.slice(0, -1) : queries;
  return [...earlier, { query, atMs, shown: noteIds.slice(0, MAX_SHOWN) }].slice(-MAX_QUERIES);
}
