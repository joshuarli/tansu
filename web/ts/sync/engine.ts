import type { ServerIdentity } from "../app/identity.ts";
import type { V2ApiClient, V2VaultBootstrap, V2VaultClient } from "../app/v2-api.ts";
import { canonicalSourceHash } from "../source-hash.ts";
import type { V2ServerEvent } from "../types.generated.ts";
import {
  beginSending,
  canEdit,
  isVisible,
  newNote,
  nextStep,
  type Note,
  type NoteEvent,
  type ServerVersion,
  serverNote,
  visibleText,
} from "./note.js";
import { type Answer, deliver, failureOf, rejectionOf, versionOf } from "./requests.js";
import { type Commit, Draft, type SyncStore } from "./store.js";

const MAX_SENDS = 4;
const READ_BATCH = 100;

export type SyncEnd = { reason: "stopped" | "signedOut" | "incompatible"; error: unknown };

export type SyncOptions = {
  store: SyncStore;
  api: V2ApiClient;
  vault: ServerIdentity;
  /** Resolves after the delay, and early when the signal aborts. */
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  newId: () => string;
  onChange?: (noteIds: string[]) => void;
};

type Session = {
  epoch: string;
  client: V2VaultClient;
  signal: AbortSignal;
  fail: (error: unknown) => void;
  tasks: Set<Promise<void>>;
};

/**
 * Keeps a local copy of one vault. Edits are stored locally first and reach the server when it
 * can be contacted. One engine per vault and browser may run at a time.
 */
export class SyncEngine {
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
    const { notes } = await options.store.load();
    engine.absorb([...notes.values()], []);
    return engine;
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

  async create(path: string, text: string): Promise<string> {
    const noteId = this.options.newId();
    const hash = await canonicalSourceHash(text);
    await this.change([noteId], (draft) => {
      draft.put(newNote(noteId, path, hash), { sourceHash: hash, text });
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

  async remove(noteId: string): Promise<void> {
    await this.changeLocally(noteId, { kind: "removed" });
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
    const bootstrap = await api.forVault(serverInstanceId, vaultId).bootstrap(signal);
    await this.enter(bootstrap);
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
      tasks: new Set(),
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
      signal.removeEventListener("abort", end);
      end();
      await Promise.allSettled(session.tasks);
    }
  }

  /** Applies a complete note list. No request is in flight, so an unlisted note is deleted. */
  private async enter({ epoch, notes }: V2VaultBootstrap): Promise<void> {
    const listed = new Map(notes.map((meta) => [meta.noteId, versionOf(meta)]));
    await this.change("all", (draft) => {
      const from = draft.epoch;
      const entered = from !== null && from !== epoch;
      draft.epoch = epoch;
      for (const note of draft.all()) {
        const version = listed.get(note.noteId) ?? null;
        if (entered) draft.apply(note, { kind: "epochChanged", from, listed: version });
        else if (version === null && note.server.state === "live") draft.apply(note, { kind: "serverDeleted" });
        else if (version !== null) receiveVersion(draft, note, version);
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
        session.tasks.delete(task);
        this.pump();
      });
    session.tasks.add(task);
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
        session.tasks.delete(task);
        this.pump();
      });
    session.tasks.add(task);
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
    const text = async (hash: string) => {
      const stored = await this.options.store.text(noteId, hash);
      if (stored === null) throw new Error(`the text of ${noteId} is missing`);
      return stored;
    };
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
    await this.settle(session, [[noteId, answer]]);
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

  private async settle(session: Session, answers: [string, Answer][]): Promise<void> {
    await this.changeIn(session, answers.map(([noteId]) => noteId), (draft) => {
      for (const [noteId, { event, texts }] of answers) {
        const note = draft.get(noteId);
        if (note !== undefined) draft.apply(note, event, ...texts);
      }
    });
    for (const [noteId] of answers) this.attempts.delete(noteId);
  }

  private async changeLocally(noteId: string, event: NoteEvent): Promise<void> {
    await this.change([noteId], (draft) => {
      const note = draft.get(noteId);
      if (note === undefined) throw new Error(`there is no note ${noteId}`);
      if (note.server.state === "live" && visibleText(note) === null) {
        throw new Error(`the text of ${noteId} has not been read yet`);
      }
      draft.apply(note, event);
    });
  }

  private async change<T>(noteIds: readonly string[] | "all", edit: (draft: Draft) => T): Promise<T> {
    const { newId, store } = this.options;
    const { promise, resolve } = Promise.withResolvers<{ commit: Commit; result: T }>();
    await store.transact(noteIds, (state) => {
      const draft = new Draft(state, newId);
      const result = edit(draft);
      const commit = draft.commit();
      resolve({ commit, result });
      return commit;
    });
    const { commit, result } = await promise;
    this.absorb(commit.put, commit.removed);
    return result;
  }

  /** Makes no change when another epoch began, because `edit` belongs to the session's epoch. */
  private async changeIn<T>(session: Session, noteIds: string[], edit: (draft: Draft) => T): Promise<T | null> {
    return this.change(noteIds, (draft) => (draft.epoch === session.epoch ? edit(draft) : null));
  }

  private absorb(put: Note[], removed: string[]) {
    for (const noteId of removed) {
      this.notes.delete(noteId);
      this.waiting.delete(noteId);
    }
    for (const note of put) {
      this.notes.set(note.noteId, note);
      if (nextStep(note) === "idle") this.waiting.delete(note.noteId);
      else this.waiting.add(note.noteId);
    }
    this.options.onChange?.([...removed, ...put.map((note) => note.noteId)]);
    this.pump();
  }
}

/** Skips a version the note already has, so that a repeated list does not clear a problem. */
function receiveVersion(draft: Draft, note: Note, version: ServerVersion) {
  if (note.server.state === "live" && note.server.version.revision >= version.revision) return;
  draft.apply(note, { kind: "serverChanged", version });
}

function retryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15_000);
}
