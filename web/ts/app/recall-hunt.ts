import type { ClueCandidate, ClueRequest, ClueResponse, CluePassage } from "../types.generated.ts";

/** The most that the server accepts in one request. */
export const CLUE_LIMITS = { candidates: 10, close: 8, dropped: 512 } as const;
const MAX_FACES = 3;
const MAX_PICTURES = 4;
const WORDS_AFTER_FIRST_FACE = 4;

export type Hunt = {
  words: string;
  close: { noteId: string; title: string }[];
  dropped: string[];
  /** Null until something is typed. */
  startedAtMs: number | null;
  /** How many suggested words were tapped. */
  addedWords: number;
};

export type Scrap = { note: ClueCandidate; picture: CluePassage | null };

export type Wall = {
  faces: ClueCandidate[];
  narrowing: string[];
  scraps: Scrap[];
  looseWords: string[];
  absent: boolean;
};

export function newHunt(): Hunt {
  return { words: "", close: [], dropped: [], startedAtMs: null, addedWords: 0 };
}

/** Null until enough is typed to look for: two characters, or one that is a word by itself. */
export function clueRequest(hunt: Hunt): ClueRequest | null {
  const words = hunt.words.trim();
  if (words.length < 2 && !/\p{Script=Han}/u.test(words)) return null;
  return {
    fragments: [words],
    close: hunt.close.slice(-CLUE_LIMITS.close).map(({ noteId }) => noteId),
    dropped: hunt.dropped.slice(-CLUE_LIMITS.dropped),
    limit: CLUE_LIMITS.candidates,
  };
}

/**
 * The more a hunt says, the more of its notes show whole faces instead of scraps. A wide screen
 * has a row for all of them from the start, so that typing does not rearrange it.
 */
export function arrangeWall(hunt: Hunt, found: ClueResponse, wide: boolean): Wall {
  const said = wide ? MAX_FACES : hunt.words.trim().split(/\s+/).length + hunt.close.length;
  const faces = found.candidates.slice(0, Math.min(MAX_FACES, said));
  let pictures = 0;
  const scraps = found.candidates.slice(faces.length).map((note) => {
    const picture = pictures < MAX_PICTURES ? note.image : null;
    if (picture !== null) pictures += 1;
    return { note, picture };
  });
  return {
    faces,
    narrowing: found.words.slice(0, WORDS_AFTER_FIRST_FACE),
    scraps,
    looseWords: found.words.slice(WORDS_AFTER_FIRST_FACE),
    absent: found.probablyAbsent,
  };
}

/** Splits text into parts, marking the words that the hunt typed. */
export function markTyped(text: string, typed: string): { text: string; typed: boolean }[] {
  const wanted = fold(typed).match(/[\p{L}\p{N}]+/gu) ?? [];
  return text.split(/([\p{L}\p{N}]+)/u).filter((part) => part !== "").map((part) => {
    const word = fold(part);
    return { text: part, typed: wanted.some((want) => isTyped(word, want)) };
  });
}

function isTyped(word: string, want: string): boolean {
  if (/\p{Script=Han}/u.test(want)) return word.includes(want);
  return want.length > 2 && word.startsWith(want) || word.length > 3 && want.startsWith(word);
}

export function fold(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");
}
