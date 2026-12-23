import { applyNoteEvent, type Note, type NoteEvent, referencedTexts } from "./note.js";

export type StoredText = { noteId: string; sourceHash: string; text: string };

export type SyncState = {
  /** The vault epoch that server versions belong to. Null before the first contact. */
  epoch: string | null;
  notes: ReadonlyMap<string, Note>;
};

export type Commit = {
  epoch: string | null;
  put: Note[];
  removed: string[];
  texts: StoredText[];
  /** Texts that a new note takes from the note it continues. */
  copies: { from: string; to: string; sourceHash: string }[];
};

/**
 * Durable sync state for one vault. A commit also deletes the texts of its notes that
 * `referencedTexts` no longer names.
 */
export interface SyncStore {
  load(): Promise<SyncState>;
  text(noteId: string, sourceHash: string): Promise<string | null>;
  /**
   * Calls `decide` with the epoch and the named notes, and writes its commit in the same
   * transaction. `decide` returns null to write nothing. A commit that fails writes nothing.
   */
  transact(noteIds: readonly string[] | "all", decide: (state: SyncState) => Commit | null): Promise<void>;
}

/** Collects changes to the notes read in one transaction. */
export class Draft {
  epoch: string | null;
  private readonly notes: Map<string, Note>;
  private readonly changed = new Set<string>();
  private readonly texts: StoredText[] = [];
  private readonly copies: Commit["copies"] = [];

  constructor(state: SyncState, private readonly newId: () => string) {
    this.epoch = state.epoch;
    this.notes = new Map(state.notes);
  }

  get(noteId: string): Note | undefined {
    return this.notes.get(noteId);
  }

  all(): Note[] {
    return [...this.notes.values()];
  }

  put(note: Note, ...texts: Omit<StoredText, "noteId">[]) {
    this.notes.set(note.noteId, note);
    this.changed.add(note.noteId);
    for (const text of texts) this.texts.push({ noteId: note.noteId, ...text });
  }

  apply(note: Note, event: NoteEvent, ...texts: Omit<StoredText, "noteId">[]): Note[] {
    const { noteId } = note;
    const newNoteId = this.newId();
    this.notes.delete(noteId);
    this.changed.add(noteId);
    for (const text of texts) this.texts.push({ noteId, ...text });
    const kept = applyNoteEvent(note, event, newNoteId);
    for (const next of kept) {
      this.put(next);
      if (next.noteId !== noteId) {
        for (const sourceHash of referencedTexts(next)) {
          this.copies.push({ from: noteId, to: next.noteId, sourceHash });
        }
      }
    }
    return kept;
  }

  commit(): Commit {
    const put: Note[] = [];
    const removed: string[] = [];
    for (const noteId of this.changed) {
      const note = this.notes.get(noteId);
      if (note === undefined) removed.push(noteId);
      else put.push(note);
    }
    return { epoch: this.epoch, put, removed, texts: this.texts, copies: this.copies };
  }
}

export class MemorySyncStore implements SyncStore {
  private epoch: string | null = null;
  private readonly notes = new Map<string, Note>();
  private readonly texts = new Map<string, Map<string, string>>();

  async load(): Promise<SyncState> {
    return { epoch: this.epoch, notes: new Map(this.notes) };
  }

  async text(noteId: string, sourceHash: string): Promise<string | null> {
    return this.texts.get(noteId)?.get(sourceHash) ?? null;
  }

  async transact(noteIds: readonly string[] | "all", decide: (state: SyncState) => Commit | null): Promise<void> {
    const selected = noteIds === "all" ? [...this.notes.keys()] : noteIds;
    const notes = new Map<string, Note>();
    for (const noteId of selected) {
      const note = this.notes.get(noteId);
      if (note !== undefined) notes.set(noteId, note);
    }
    const commit = decide({ epoch: this.epoch, notes });
    if (commit === null) return;
    const texts = [...commit.texts];
    for (const { from, to, sourceHash } of commit.copies) {
      const written = texts.find((text) => text.noteId === from && text.sourceHash === sourceHash);
      const text = written?.text ?? this.texts.get(from)?.get(sourceHash);
      if (text === undefined) throw new Error(`the text of ${from} is missing`);
      texts.push({ noteId: to, sourceHash, text });
    }
    this.epoch = commit.epoch;
    for (const { noteId, sourceHash, text } of texts) this.keep(noteId, sourceHash, text);
    for (const noteId of commit.removed) {
      this.notes.delete(noteId);
      this.texts.delete(noteId);
    }
    for (const note of commit.put) {
      this.notes.set(note.noteId, note);
      const referenced = referencedTexts(note);
      const kept = [...(this.texts.get(note.noteId) ?? [])].filter(([sourceHash]) => referenced.has(sourceHash));
      this.texts.set(note.noteId, new Map(kept));
    }
  }

  private keep(noteId: string, sourceHash: string, text: string) {
    const texts = this.texts.get(noteId) ?? new Map<string, string>();
    texts.set(sourceHash, text);
    this.texts.set(noteId, texts);
  }
}
