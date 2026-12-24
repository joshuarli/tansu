import { fold } from "../app/recall-hunt.ts";
import type { ClueCandidate, CluePassage, ClueRequest, ClueResponse, V2NoteMeta } from "../types.generated.ts";

const WORDS = /[\p{L}\p{N}]+/gu;
const HAN = /\p{Script=Han}/u;
const LONGEST_PHRASE = 240;
const BEFORE_FIRST_WORD = 60;

/** One note of the offline copy, with its words ready to search. */
export type CopiedNote = {
  meta: V2NoteMeta;
  text: string;
  /** Folded words, each with a space on both sides. */
  titleWords: string;
  words: string;
};

export function copiedNote(meta: V2NoteMeta, text: string): CopiedNote {
  const titleWords = searchable(meta.title);
  return { meta, text, titleWords, words: titleWords + searchable(text) };
}

/**
 * Finds the notes that hold every word asked for, where the last word may be unfinished. It has
 * no index to rank by: whole words in short titles come first, then the newest notes.
 */
export function findInCopy(notes: readonly CopiedNote[], { fragments, dropped, limit }: ClueRequest): ClueResponse {
  const wanted = wordsOf(fragments.join(" "));
  const isHeld = (words: string) => (word: string, index: number) => holds(words, word, index === wanted.length - 1);
  const isWhole = (words: string) => (word: string) => holds(words, word, false);
  const found = wanted.length === 0 ? [] : notes
    .filter(({ meta, words }) => !dropped.includes(meta.noteId) && wanted.every(isHeld(words)))
    .map((note) => ({
      note,
      inTitle: wanted.filter(isHeld(note.titleWords)).length + wanted.filter(isWhole(note.titleWords)).length,
      titleLength: note.titleWords.length,
    }))
    .toSorted((left, right) => right.inTitle - left.inTitle ||
      (left.inTitle === 0 ? 0 : left.titleLength - right.titleLength) ||
      right.note.meta.updatedAtMs - left.note.meta.updatedAtMs)
    .slice(0, limit);
  return {
    candidates: found.map(({ note: { meta, text, titleWords } }): ClueCandidate => ({
      noteId: meta.noteId,
      title: meta.title,
      path: meta.path,
      updatedAtMs: meta.updatedAtMs,
      revision: meta.revision,
      image: null,
      phrase: phraseOf(text, titleWords, wanted),
      source: null,
      missing: [],
    })),
    words: [],
    probablyAbsent: false,
  };
}

function wordsOf(text: string): string[] {
  return fold(text).match(WORDS) ?? [];
}

function searchable(text: string): string {
  return ` ${wordsOf(text).join("  ")} `;
}

function holds(words: string, word: string, mayContinue: boolean): boolean {
  if (HAN.test(word)) return words.includes(word);
  return words.includes(mayContinue ? ` ${word}` : ` ${word} `);
}

/** The line that holds the most of the words, or the first line of prose when only the title holds them. */
function phraseOf(text: string, titleWords: string, wanted: readonly string[]): CluePassage | null {
  const body = bodyStart(text);
  let best: { held: number; start: number; line: string } | null = null;
  let start = 0;
  for (const line of text.split("\n")) {
    const words = searchable(line);
    if (start >= body && words !== titleWords) {
      const held = wanted.filter((word, index) => holds(words, word, index === wanted.length - 1)).length;
      if (held > (best?.held ?? 0) || (best === null && isProse(line))) best = { held, start, line };
    }
    start += line.length + 1;
  }
  if (best === null) return null;
  const [from, to] = cut(best.line, wanted);
  const shown = plain(best.line.slice(from, to));
  if (shown === "") return null;
  return {
    text: `${from > 0 ? "…" : ""}${shown}${to < best.line.length ? "…" : ""}`,
    sourceRange: { startUtf16: best.start + from, endUtf16: best.start + to },
  };
}

function bodyStart(text: string): number {
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 3) : -1;
  return end === -1 ? 0 : end + "\n---\n".length;
}

function isProse(line: string): boolean {
  return !/^\s*(?:#|```|\||$)/.test(line) && plain(line) !== "";
}

/** Shortens a long line around its first wanted word, between words. */
function cut(line: string, wanted: readonly string[]): [number, number] {
  if (line.length <= LONGEST_PHRASE) return [0, line.length];
  const first = [...line.matchAll(WORDS)].flatMap((match) => {
    const word = fold(match[0]);
    const places = wanted.map((want) => HAN.test(want) ? word.indexOf(want) : word.startsWith(want) ? 0 : -1);
    const place = places.find((at) => at !== -1);
    return place === undefined ? [] : [match.index + place];
  })[0] ?? 0;
  const early = first - BEFORE_FIRST_WORD;
  const space = line.indexOf(" ", Math.max(early, 0));
  const from = early <= 0 ? 0 : space === -1 || space >= first ? early : space + 1;
  if (from + LONGEST_PHRASE >= line.length) return [from, line.length];
  const lastSpace = line.lastIndexOf(" ", from + LONGEST_PHRASE);
  return [from, lastSpace > first ? lastSpace : from + LONGEST_PHRASE];
}

function plain(markdown: string): string {
  return markdown
    .replaceAll(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, "")
    .replaceAll(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[\s>]*(?:#+\s+|[-*+]\s+(?:\[[ x]\]\s+)?|\d+[.)]\s+)?/i, "")
    .replaceAll(/\*\*|__|==|~~|`/g, "")
    .trim();
}
