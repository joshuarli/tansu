import type { ServerIdentity } from "../app/identity.ts";
import type { V2ApiClient, V2VaultBootstrap, V2VaultClient } from "../app/v2-api.ts";
import { canonicalSourceHash } from "../source-hash.ts";
import type { V2ServerEvent } from "../types.generated.ts";
import {
  beginSending,
  canEdit,
  isSending,
  isVisible,
  newNote,
  nextStep,
  type Note,
  type NoteEvent,
  type Sending,
  sentHash,
  type ServerVersion,
  serverNote,
  visibleText,
} from "./note.js";
import { type Answer, deliver, failureOf, rejectionOf, SessionReplacedError, versionOf } from "./requests.js";
import { type Commit, Draft, type SyncStore } from "./store.js";
import { measureFailure } from "../telemetry/measure.ts";

const MAX_SENDS = 4;
const READ_BATCH = 100;
const FINISH_TIMEOUT_MS = 10_000;

export type SyncEnd = { reason: "stopped" | "signedOut" | "incompatible"; error: unknown };

export type SyncOptions = {
  store: SyncStore;
  api: V2ApiClient;
  vault: ServerIdentity;
  /** Resolves after the delay, and early when the signal aborts. */
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  newId: () => string;
  /** Reports the notes that changed in this engine, whichever engine wrote them. */
  onChange?: (noteIds: string[]) => void;
  /** Reports the notes that this engine wrote, so that other tabs can `refresh` them. */
  onWrite?: (noteIds: string[]) => void;
};

type Session = {
  epoch: string;
  client: V2VaultClient;
  signal: AbortSignal;
  fail: (error: unknown) => void;
  requests: Set<Promise<void>>;
  rests: Set<Promise<void>>;
};

/**
 * Keeps a local copy of one vault. Edits are stored locally first and reach the server when it
 * can be contacted. The engines of several tabs can share one store.
 */
export class SyncEngine {
  /** The epoch of the stored notes, or null before the first contact with the server. */
  epoch: string | null = null;
  private readonly notes = new Map<string, Note>();
  private readonly waiting = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly resting = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private sends = 0;
  private reading = false;
  private session: Session | null = null;

  private constructor(private readonly options: SyncOptions) {}

  static async open(options: SyncOptions): Promise<SyncEngine> {
    const engine = new SyncEngine(options);
    await engine.refresh("all");
    return engine;
  }

  /** Reads notes that another engine wrote to the store. */
  async refresh(noteIds: readonly string[] | "all"): Promise<void> {
    await this.change(noteIds, () => null);
  }

  note(noteId: string): Note | undefined {
    return this.notes.get(noteId);
  }

  visibleNotes(): Note[] {
    return [...this.notes.values()].filter(isVisible);
  }

  /** The text to show, or null when it has not been read from the server yet. */
  async text(noteId: string): Promise<string | null> {
    const note = this.notes.get(noteId);
    const hash = note === undefined ? null : visibleText(note);
    return hash === null ? null : this.options.store.text(noteId, hash);
  }

  /** The notes with a local change that waits for the server or a server change to read. */
  unsettled(): Note[] {
    return [...this.notes.values()].filter((note) => this.waiting.has(note.noteId) || this.busy.has(note.noteId));
  }

  /** Every note of the local copy, deleted notes that the server has not confirmed included. */
  storedNotes(): Iterable<Note> {
    return this.notes.values();
  }

  /** The number of notes with a change that the server has not confirmed, deleted notes included. */
  unsentNotes(): number {
    let count = 0;
    for (const { local, sending } of this.notes.values()) if (local !== null || sending !== null) count += 1;
    return count;
  }

  /** Creates a note. Repeating a call with the same `noteId` changes nothing. */
  async create(path: string, text: string, noteId = this.options.newId()): Promise<string> {
    const hash = await canonicalSourceHash(text);
    await this.change([noteId], (draft) => {
      if (draft.get(noteId) === undefined) draft.put(newNote(noteId, path, hash), { sourceHash: hash, text });
    });
    return noteId;
  }

  /**
   * Replaces the text whose hash is `from`. When the note shows a newer server text, the server
   * merges the edit or keeps it as a conflict draft. Returns the ID of the note with the edit,
   * which is a new one when the server has deleted the note, or null when the note has another
   * local edit.
   */
  async edit(noteId: string, from: string, text: string): Promise<string | null> {
    const hash = await canonicalSourceHash(text);
    return this.change([noteId], (draft) => {
      const note = draft.get(noteId);
      if (note === undefined || !canEdit(note, from)) return null;
      const kept = draft.apply(note, { kind: "edited", from, sourceHash: hash }, { sourceHash: hash, text });
      return (kept.find(isVisible) ?? kept[0])?.noteId ?? noteId;
    });
  }

  async rename(noteId: string, path: string): Promise<void> {
    await this.changeLocally(noteId, { kind: "renamed", path });
  }

  /** Deletes the note that this engine shows. The note stays when another tab has changed its text. */
  async remove(noteId: string): Promise<void> {
    const shown = this.notes.get(noteId);
    const text = shown === undefined ? null : visibleText(shown);
    await this.changeLocally(noteId, { kind: "removed" }, (note) => visibleText(note) === text);
  }

  /** Forgets conflict drafts that the person has dealt with. The server keeps them. */
  async dismissDrafts(noteId: string, draftIds: ReadonlySet<number>): Promise<void> {
    await this.change([noteId], (draft) => {
      const note = draft.get(noteId);
      if (note === undefined || !note.conflictDrafts.some((draftId) => draftIds.has(draftId))) return;
      draft.put({ ...note, conflictDrafts: note.conflictDrafts.filter((draftId) => !draftIds.has(draftId)) });
    });
  }

  /** Synchronizes until `signal` aborts, the session ends or the client is out of date. */
  async run(signal: AbortSignal): Promise<SyncEnd> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        await this.runSession(signal, () => {
          attempt = 0;
        });
      } catch (error) {
        const failure = failureOf(error);
        if (!signal.aborted && (failure === "signedOut" || failure === "incompatible")) {
          return { reason: failure, error };
        }
      }
      attempt += 1;
      if (!signal.aborted) await this.options.wait(retryDelay(attempt), signal);
    }
    return { reason: "stopped", error: null };
  }

  private async runSession(signal: AbortSignal, onConnected: () => void): Promise<void> {
    const { api, vault } = this.options;
    const { serverInstanceId, vaultId } = vault;
    const knownEpoch = await this.change("all", (draft) => draft.epoch);
    const known = new Map(this.notes);
    const bootstrap = await api.forVault(serverInstanceId, vaultId).bootstrap(signal);
    await this.enter(bootstrap, known, knownEpoch);
    onConnected();
    const scope = new AbortController();
    const end = () => scope.abort();
    signal.addEventListener("abort", end);
    const { promise: failed, reject: fail } = Promise.withResolvers<never>();
    const session: Session = {
      epoch: bootstrap.epoch,
      client: api.forVault(serverInstanceId, vaultId, bootstrap.epoch),
      signal: scope.signal,
      fail,
      requests: new Set(),
      rests: new Set(),
    };
    this.session = session;
    if (signal.aborted) end();
    try {
      this.pump();
      const events = session.client.readEvents(
        bootstrap.eventVersion,
        async (event) => {
          if (event.resyncRequired) end();
          else await this.receive(session, event);
        },
        scope.signal,
      );
      await Promise.race([events, failed]);
    } finally {
      this.session = null;
      try {
        await this.finishRequests(session);
      } finally {
        signal.removeEventListener("abort", end);
        end();
        await Promise.allSettled([...session.requests, ...session.rests]);
      }
    }
  }

  /** Changes still reach the server on a network where every event stream breaks. */
  private async finishRequests({ requests, signal }: Session): Promise<void> {
    if (requests.size === 0) return;
    await Promise.race([Promise.allSettled(requests), this.options.wait(FINISH_TIMEOUT_MS, signal)]);
  }

  /**
   * Applies a complete note list. An unlisted note is deleted when it is the one in `known`,
   * which was read before the list. Otherwise another tab has written a later version. Revisions
   * of two epochs do not compare, so another tab must not have entered a new epoch since that read.
   */
  private async enter(
    { epoch, notes }: V2VaultBootstrap,
    known: ReadonlyMap<string, Note>,
    knownEpoch: string | null,
  ): Promise<void> {
    const listed = new Map(notes.map((meta) => [meta.noteId, versionOf(meta)]));
    await this.change("all", (draft) => {
      const from = draft.epoch;
      if (from !== knownEpoch) throw new SessionReplacedError("another tab entered a new epoch");
      const entered = from !== null && from !== epoch;
      draft.epoch = epoch;
      for (const note of draft.all()) {
        const version = listed.get(note.noteId) ?? null;
        if (entered) draft.apply(note, { kind: "epochChanged", from, listed: version });
        else if (version !== null) receiveVersion(draft, note, version);
        else if (hasSameVersion(note, known.get(note.noteId))) draft.apply(note, { kind: "serverDeleted" });
      }
      for (const [noteId, version] of listed) {
        if (draft.get(noteId) === undefined) draft.put(serverNote(noteId, version));
      }
    });
  }

  private async receive(session: Session, { update }: V2ServerEvent): Promise<void> {
    if (update.kind === "noteDeleted") {
      await this.changeIn(session, [update.noteId], (draft) => {
        const note = draft.get(update.noteId);
        if (note !== undefined) draft.apply(note, { kind: "serverDeleted" });
      });
      return;
    }
    if (update.kind !== "noteChanged" && update.kind !== "vaultChanged") return;
    const metas = update.kind === "noteChanged" ? [update.note] : update.notes;
    await this.changeIn(session, metas.map((meta) => meta.noteId), (draft) => {
      for (const meta of metas) {
        const note = draft.get(meta.noteId);
        if (note === undefined) draft.put(serverNote(meta.noteId, versionOf(meta)));
        else receiveVersion(draft, note, versionOf(meta));
      }
    });
  }

  /** Starts the requests that the notes need, up to the limits. */
  private pump() {
    const { session } = this;
    if (session === null || session.signal.aborted) return;
    const reads: string[] = [];
    for (const noteId of this.waiting) {
      const note = this.notes.get(noteId);
      if (note === undefined || this.busy.has(noteId) || this.resting.has(noteId)) continue;
      if (nextStep(note) === "read") {
        if (!this.reading && reads.length < READ_BATCH) reads.push(noteId);
      } else if (this.sends < MAX_SENDS) {
        this.sends += 1;
        this.start(session, [noteId], () =>
          this.send(session, noteId).finally(() => {
            this.sends -= 1;
          }),
        );
      }
    }
    if (reads.length === 0) return;
    this.reading = true;
    this.start(session, reads, () =>
      this.read(session, reads).finally(() => {
        this.reading = false;
      }),
    );
  }

  private start(session: Session, noteIds: string[], work: () => Promise<void>) {
    for (const noteId of noteIds) this.busy.add(noteId);
    const task = work()
      .catch((error: unknown) => {
        if (session.signal.aborted) return;
        if (failureOf(error) === "retryNote") for (const noteId of noteIds) this.rest(session, noteId);
        else session.fail(error);
      })
      .finally(() => {
        for (const noteId of noteIds) this.busy.delete(noteId);
        session.requests.delete(task);
        this.pump();
      });
    session.requests.add(task);
  }

  /** Tries the note again after a delay, so that one failing note does not hold up the others. */
  private rest(session: Session, noteId: string) {
    const attempt = (this.attempts.get(noteId) ?? 0) + 1;
    this.attempts.set(noteId, attempt);
    this.resting.add(noteId);
    const task = this.options
      .wait(retryDelay(attempt), session.signal)
      .catch(session.fail)
      .finally(() => {
        this.resting.delete(noteId);
        session.rests.delete(task);
        this.pump();
      });
    session.rests.add(task);
  }

  private async send(session: Session, noteId: string): Promise<void> {
    const sending = await this.changeIn(session, [noteId], (draft) => {
      const note = draft.get(noteId);
      if (note === undefined || nextStep(note) !== "send") return null;
      const begun = beginSending(note, this.options.newId());
      draft.put(begun);
      return begun.sending;
    });
    if (sending === null) return;
    const text = await this.sentText(noteId, sending);
    if (text === null) return;
    let answer: Answer | null;
    try {
      answer = await deliver(session.client, noteId, sending, text, session.signal);
    } catch (error) {
      const event = sending.kind === "recover" ? null : rejectionOf(error, sending.kind);
      if (event === null) throw error;
      answer = { event, texts: [] };
    }
    if (answer === null) {
      this.rest(session, noteId);
      return;
    }
    await this.settle(session, [[noteId, answer]], sending);
  }

  /** The text that the request carries, or null when another tab has the request's answer. */
  private async sentText(noteId: string, sending: Sending): Promise<string | null> {
    const hash = sentHash(sending);
    if (hash === null) return "";
    const text = await this.options.store.text(noteId, hash);
    if (text !== null) return text;
    await this.refresh([noteId]);
    const note = this.notes.get(noteId);
    if (note !== undefined && isSending(note, sending)) throw new Error(`the text of ${noteId} is missing`);
    return null;
  }

  private async read(session: Session, noteIds: string[]): Promise<void> {
    const { client, signal } = session;
    const { documents, unavailable } = await client.readNotes(noteIds, signal);
    const answers = documents.map(({ meta, content }): [string, Answer] => [
      meta.noteId,
      { event: { kind: "read", version: versionOf(meta) }, texts: [{ sourceHash: meta.sourceHash, text: content }] },
    ]);
    for (const noteId of unavailable) {
      try {
        const { meta, content } = await client.openNote(noteId, signal);
        answers.push([
          noteId,
          { event: { kind: "read", version: versionOf(meta) }, texts: [{ sourceHash: meta.sourceHash, text: content }] },
        ]);
      } catch (error) {
        const event = rejectionOf(error, "read");
        if (event !== null) answers.push([noteId, { event, texts: [] }]);
        else if (failureOf(error) === "retryNote") this.rest(session, noteId);
        else throw error;
      }
    }
    await this.settle(session, answers);
  }

  /** Ignores an answer when another tab has already moved the note past it. */
  private async settle(session: Session, answers: [string, Answer][], request?: Sending): Promise<void> {
    await this.changeIn(session, answers.map(([noteId]) => noteId), (draft) => {
      for (const [noteId, { event, texts }] of answers) {
        const note = draft.get(noteId);
        if (note === undefined || (request !== undefined && !isSending(note, request))) continue;
        if (event.kind === "read" && isOlder(event.version, note)) continue;
        draft.apply(note, event, ...texts);
      }
    });
    for (const [noteId, { event }] of answers) {
      this.attempts.delete(noteId);
      if (event.kind === "conflicted") measureFailure("web.sync.conflict", "sync.conflict");
      else if (event.kind === "blocked") measureFailure("web.sync.refused", "sync.refused");
    }
  }

  private async changeLocally(
    noteId: string,
    event: NoteEvent,
    applies: (note: Note) => boolean = () => true,
  ): Promise<void> {
    await this.change([noteId], (draft) => {
      const note = draft.get(noteId);
      if (note === undefined) throw new Error(`there is no note ${noteId}`);
      if (note.server.state === "live" && visibleText(note) === null) {
        throw new Error(`the text of ${noteId} has not been read yet`);
      }
      if (applies(note)) draft.apply(note, event);
    });
  }

  /** Edits the stored notes, and takes over what another engine wrote to them. */
  private async change<T>(noteIds: readonly string[] | "all", edit: (draft: Draft) => T): Promise<T> {
    const { newId, onWrite, store } = this.options;
    const { promise, resolve } = Promise.withResolvers<{ commit: Commit; notes: Map<string, Note>; result: T }>();
    await store.transact(noteIds, (state) => {
      const draft = new Draft(state, newId);
      const result = edit(draft);
      const commit = draft.commit();
      resolve({ commit, notes: new Map(state.notes), result });
      return commit.epoch === state.epoch && writtenIds(commit).length === 0 ? null : commit;
    });
    const { commit, notes, result } = await promise;
    this.epoch = commit.epoch;
    const read = noteIds === "all" ? [...this.notes.keys()] : noteIds;
    for (const note of commit.put) notes.set(note.noteId, note);
    for (const noteId of commit.removed) notes.delete(noteId);
    this.absorb([...notes.values()], [...new Set([...read, ...commit.removed])].filter((noteId) => !notes.has(noteId)));
    const written = writtenIds(commit);
    if (written.length > 0) onWrite?.(written);
    return result;
  }

  private async changeIn<T>(session: Session, noteIds: string[], edit: (draft: Draft) => T): Promise<T> {
    return this.change(noteIds, (draft) => {
      if (draft.epoch !== session.epoch) throw new SessionReplacedError("another tab entered a new epoch");
      return edit(draft);
    });
  }

  private absorb(notes: Note[], missing: string[]) {
    for (const noteId of missing) {
      this.notes.delete(noteId);
      this.waiting.delete(noteId);
    }
    for (const note of notes) {
      this.notes.set(note.noteId, note);
      if (nextStep(note) === "idle") this.waiting.delete(note.noteId);
      else this.waiting.add(note.noteId);
    }
    this.options.onChange?.([...missing, ...notes.map((note) => note.noteId)]);
    this.pump();
  }
}

function writtenIds({ put, removed }: Commit): string[] {
  return [...removed, ...put.map((note) => note.noteId)];
}

/** Skips a version the note already has, so that a repeated list does not clear a problem. */
function receiveVersion(draft: Draft, note: Note, version: ServerVersion) {
  if (note.server.state === "live" && note.server.version.revision >= version.revision) return;
  draft.apply(note, { kind: "serverChanged", version });
}

/** Compares with the listed version, because a base can keep its revision from an earlier epoch. */
function isOlder(version: ServerVersion, { server }: Note): boolean {
  return server.state === "live" && server.version.revision > version.revision;
}

/** Revision 0 stands for a note that the server may not have, so a list without it says nothing new. */
function hasSameVersion(note: Note, earlier: Note | undefined): boolean {
  return note.server.state === "live" && earlier?.server.state === "live" && note.server.version.revision > 0 &&
    note.server.version.revision === earlier.server.version.revision;
}

function retryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15_000);
}
