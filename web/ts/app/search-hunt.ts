import type { HuntNote, HuntQuery, SearchHunt, V2SearchHit } from "../types.generated.ts";
import { measure, measureCancelled } from "../telemetry/measure.ts";

/** The most that the server accepts in one hunt. */
export const HUNT_LIMITS = { queries: 64, shown: 20, judged: 64, looked: 64 } as const;

/** What one search showed. */
export type ShownNotes = {
  /** When the person began to look, before the first search of the hunt. */
  startedAtMs: number;
  query: string;
  noteIds: string[];
  /** The notes to find more like, and the notes to leave out. */
  close: string[];
  dropped: string[];
  offline: boolean;
  /** How many words of the query were suggestions that the person tapped. */
  addedWords: number;
};

export function savedNoteIds(hits: V2SearchHit[]): string[] {
  return hits.flatMap(({ identity }) => identity.kind === "newLocalDraft" ? [] : [identity.noteId]);
}

/** One attempt to find a note, from the first typed letter until a note is opened or the search is left. */
export class SearchHunting {
  readonly startedAtMs: number;
  private queries: HuntQuery[] = [];
  private looked: HuntNote[] = [];
  private addedWords = 0;

  constructor({ startedAtMs }: Pick<ShownNotes, "startedAtMs">) {
    this.startedAtMs = startedAtMs;
  }

  show({ query, noteIds, close, dropped, offline, addedWords }: ShownNotes, atMs: number): void {
    const next: HuntQuery = {
      query,
      atMs,
      shown: noteIds.slice(0, HUNT_LIMITS.shown),
      close: close.slice(-HUNT_LIMITS.judged),
      dropped: dropped.slice(-HUNT_LIMITS.judged),
      offline,
    };
    const last = this.queries.at(-1);
    const earlier = last !== undefined && asksTheSame(last, next) ? this.queries.slice(0, -1) : this.queries;
    this.queries = [...earlier, next].slice(-HUNT_LIMITS.queries);
    this.addedWords = addedWords;
  }

  look(noteId: string, atMs: number): void {
    this.looked = [...this.looked, { noteId, atMs }].slice(-HUNT_LIMITS.looked);
  }

  finish(opened: HuntNote | null): SearchHunt {
    const looked = this.looked.filter(({ noteId }) => noteId !== opened?.noteId);
    return { startedAtMs: this.startedAtMs, queries: this.queries, looked, opened };
  }

  /** Reports how the hunt went in numbers only. */
  measure(opened: HuntNote | null): void {
    const last = this.queries.at(-1);
    if (last === undefined) return;
    const { looked } = this.finish(opened);
    const work = {
      searches: this.queries.length,
      kept: last.close.length,
      dropped: last.dropped.length,
      added: this.addedWords,
      looks: looked.length,
      offline: last.offline ? 1 : 0,
    };
    if (opened === null) {
      measureCancelled("web.hunt", last.atMs - this.startedAtMs, work);
      return;
    }
    const position = last.shown.indexOf(opened.noteId);
    measure("web.hunt", opened.atMs - this.startedAtMs, position === -1 ? work : { ...work, rank: position + 1 });
  }
}

function asksTheSame(left: HuntQuery, right: HuntQuery): boolean {
  return left.query === right.query && isSameList(left.close, right.close) && isSameList(left.dropped, right.dropped);
}

function isSameList(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((noteId, index) => noteId === right[index]);
}
