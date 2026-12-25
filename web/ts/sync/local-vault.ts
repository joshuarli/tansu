import { ClientStorageFailureError } from "../app/browser-storage.ts";
import type { ServerIdentity } from "../app/identity.ts";
import {
  type FoundClues,
  isUnreachable,
  type SyncStatus,
  type V2ApiClient,
  V2ApiError,
  type V2EventHandlers,
  type V2EventSubscription,
  type V2VaultBootstrap,
  type V2VaultClient,
} from "../app/v2-api.ts";
import { readNoteTags } from "../editor/tags.ts";
import { HASH_PREFIXES } from "../source-hash.ts";
import type { ClueRequest, SearchHunt, V2MutationResponse, V2NoteDocument, V2NoteMeta, V2NotePrecondition } from "../types.generated.ts";
import { SyncEngine } from "./engine.ts";
import type { VaultDetails } from "./indexeddb-store.ts";
import { isVisible, nextStep, type Note, visiblePath, visibleText } from "./note.ts";
import { type CopiedNote, copiedNote, findInCopy } from "./offline-search.ts";
import type { StoredText, SyncStore } from "./store.ts";
import { SyncMeter } from "./sync-meter.ts";
import { errorCode } from "../telemetry/error-code.ts";
import { measure, measureFailure } from "../telemetry/measure.ts";

const MANY_CHANGES = 50;
const SETTLE_TIMEOUT_MS = 10_000;

/** Tells the other tabs of this browser which notes a tab wrote. */
export type TabChannel = {
  send: (noteIds: string[]) => void;
  listen: (onWrite: (noteIds: string[]) => void) => void;
  close: () => void;
};

export type VaultStore = SyncStore & {
  details: () => Promise<VaultDetails | null>;
  saveDetails: (details: VaultDetails) => Promise<void>;
  /** Every stored text, versions that no note shows included. */
  texts: () => Promise<StoredText[]>;
};

export type LocalVaultOptions = {
  network: V2ApiClient;
  vault: ServerIdentity;
  store: VaultStore;
  tabs: TabChannel;
  /** Resolves after the delay, and early when the signal aborts. */
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  newId: () => string;
  now: () => number;
  /** Keeps a hunt for the search journal until the server has it. */
  keepHunt: (hunt: SearchHunt) => void;
};

type Subscriber = {
  handlers: V2EventHandlers;
  stop: AbortController;
  network: V2EventSubscription | null;
  restarting: boolean;
};
type Described = { sourceHash: string; path: string; title: string; tags: string[] };

/**
 * Answers the web app from the offline copy of one vault, which a `SyncEngine` keeps in step with
 * the server. Without usable browser storage it passes every call to the server.
 */
export class LocalVault {
  readonly client: V2VaultClient;
  private readonly network: V2VaultClient;
  private readonly openedAt: number;
  private engine: SyncEngine | null = null;
  private opening: Promise<SyncEngine | null> | null = null;
  private running: Promise<void> = Promise.resolve();
  private subscriber: Subscriber | null = null;
  private connected = false;
  private syncStatus: SyncStatus = { offline: false, unsentNotes: 0 };
  private shown = new Map<string, V2NoteMeta>();
  private shownEpoch: string | null = null;
  private shownDetails: VaultDetails | null = null;
  private latestDetails: VaultDetails | null = null;
  private readonly changed = new Set<string>();
  private readonly asked = new Map<string, number>();
  private flushing = false;
  private readonly described = new Map<string, Described>();
  private readonly changedAt = new Map<string, number>();
  private readonly reportedDrafts = new Map<string, number>();
  private readonly reportedProblems = new Map<string, string>();
  private readonly settling = new Set<() => void>();
  /** What offline search reads, by note. Dropped once the server answers a search again. */
  private searchable: Map<string, CopiedNote> | null = null;
  private readonly meter: SyncMeter;

  constructor(private readonly options: LocalVaultOptions) {
    const { network, vault, tabs, now, keepHunt } = options;
    this.network = network.forVault(vault.serverInstanceId, vault.vaultId);
    this.openedAt = now();
    this.meter = new SyncMeter(now);
    this.client = {
      ...this.network,
      bootstrap: (signal) => this.bootstrap(signal),
      openNote: (id, signal) => this.openNote(id, signal),
      createNote: (request, signal) => {
        const noteId = createdId(request.mutationId);
        return this.asking(noteId, () =>
          this.locally(async (engine) => {
            await this.create(engine, noteId, request.path, request.content);
            return this.accepted(engine, request.mutationId, noteId, { noteId, sourceHash: request.sourceHash });
          }, () => this.network.createNote(request, signal)));
      },
      saveNote: (id, request, signal) =>
        this.asking(id, () =>
          this.locally(
            (engine) => this.save(engine, id, request),
            () => this.network.saveNote(id, { ...request, merge: true }, signal),
          )),
      renameNote: (id, request, signal) =>
        this.asking(id, () =>
          this.locally(async (engine) => {
            if (!hasText(engine.note(id))) return undefined;
            this.changedAt.set(id, now());
            await engine.rename(id, request.path);
            const sourceHash = this.shown.get(id)?.sourceHash ?? request.precondition.baseSourceHash;
            return this.accepted(engine, request.mutationId, id, { noteId: id, sourceHash });
          }, () => this.network.renameNote(id, request, signal))),
      deleteNote: (id, request, signal) =>
        this.asking(id, () =>
          this.locally(async (engine) => {
            if (!hasText(engine.note(id))) return undefined;
            const received = request.precondition.baseSourceHash;
            if (!await engine.remove(id, received)) {
              const note = engine.note(id);
              const expected = (note === undefined ? null : visibleText(note)) ?? "";
              throw new V2ApiError(
                "The note has newer text than this tab shows. Read it, then delete the note again",
                409,
                { code: "source_hash_mismatch", expected, received },
              );
            }
            this.shown.delete(id);
            return { mutationId: request.mutationId, outcome: { state: "accepted", result: null } };
          }, () => this.network.deleteNote(id, request, signal))),
      restoreRevision: async (id, revision, request, signal) =>
        this.network.restoreRevision(
          id,
          revision,
          { ...request, precondition: await this.serverPrecondition(id, request.precondition) },
          signal,
        ),
      saveSettings: async (request, signal) => {
        const response = await this.network.saveSettings(request, signal);
        if (this.latestDetails !== null) {
          this.shownDetails = { ...this.latestDetails, settings: response.settings };
          await this.keepDetails(this.shownDetails);
        }
        return response;
      },
      findClues: (request, signal) => this.findClues(request, signal),
      recordHunt: async (hunt) => keepHunt(hunt),
      connectEvents: (after, handlers) => this.connectEvents(after, handlers),
    };
    tabs.listen((noteIds) => {
      this.engine?.refresh(noteIds).catch((error: unknown) => this.fail(error));
    });
  }

  /** Stops synchronizing. The offline copy stays. */
  async close(): Promise<void> {
    this.subscriber?.stop.abort();
    this.subscriber?.network?.close();
    this.subscriber = null;
    this.meter.stop();
    this.options.tabs.close();
    await Promise.allSettled([this.opening]);
    await this.running;
    this.engine = null;
  }

  private async open(): Promise<SyncEngine | null> {
    if (this.engine !== null) return this.engine;
    this.opening ??= this.load().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async load(): Promise<SyncEngine | null> {
    const { store, tabs, vault, wait, newId } = this.options;
    try {
      const engine = await SyncEngine.open({
        store,
        api: this.observedApi(),
        vault,
        wait,
        newId,
        onChange: (noteIds) => this.receive(noteIds),
        onWrite: (noteIds) => tabs.send(noteIds),
      });
      this.latestDetails ??= await store.details();
      this.engine = engine;
      this.reportSync(this.syncStatus.offline);
      return engine;
    } catch (error) {
      if (!(error instanceof ClientStorageFailureError)) throw error;
      measureFailure("web.storage", errorCode(error));
      return null;
    }
  }

  /** Holds back events about a note while the app waits for an answer about it. */
  private async asking<T>(noteId: string, request: () => Promise<T>): Promise<T> {
    this.asked.set(noteId, (this.asked.get(noteId) ?? 0) + 1);
    try {
      return await request();
    } finally {
      const others = this.asked.get(noteId)! - 1;
      if (others === 0) this.asked.delete(noteId);
      else this.asked.set(noteId, others);
      this.flush();
    }
  }

  private reportable(): string[] {
    return [...this.changed].filter((noteId) => !this.asked.has(noteId));
  }

  /** Runs `work` on the offline copy, or `remotely` when `work` returns undefined or storage fails. */
  private async locally<T>(
    work: (engine: SyncEngine) => Promise<T | undefined>,
    remotely: () => Promise<T>,
  ): Promise<T> {
    const { engine } = this;
    if (engine === null) return remotely();
    try {
      const result = await work(engine);
      if (result !== undefined) return result;
    } catch (error) {
      if (!(error instanceof ClientStorageFailureError)) throw error;
      this.fail(error);
    }
    return remotely();
  }

  /** Follows the server directly once storage has failed. Other errors go to the app. */
  private fail(error: unknown) {
    const { subscriber } = this;
    if (!(error instanceof ClientStorageFailureError)) {
      subscriber?.handlers.onError?.(error);
      return;
    }
    if (this.engine === null) return;
    measureFailure("web.storage", errorCode(error));
    this.engine = null;
    this.reportSync(false);
    for (const settled of this.settling) settled();
    if (subscriber === null) return;
    subscriber.stop.abort();
    subscriber.network = this.network.connectEvents(0, subscriber.handlers);
  }

  private async bootstrap(signal?: AbortSignal): Promise<V2VaultBootstrap> {
    const engine = await this.open();
    if (engine === null) return this.network.bootstrap(signal);
    const fetched = engine.epoch === null || this.latestDetails === null ? await this.network.bootstrap(signal) : null;
    if (fetched !== null) await this.keepDetails(detailsOf(fetched));
    const details = this.latestDetails;
    const epoch = engine.epoch ?? fetched?.epoch;
    if (details === null || epoch === undefined) throw new Error("the vault has no details");
    this.changed.clear();
    const notes = new Map(engine.epoch === null ? fetched?.notes.map((meta) => [meta.noteId, meta]) : []);
    for (const note of engine.visibleNotes()) {
      const meta = await this.meta(engine, note.noteId);
      if (meta !== null) notes.set(note.noteId, meta);
    }
    this.shown = notes;
    this.shownEpoch = epoch;
    this.shownDetails = details;
    this.reportedDrafts.clear();
    this.reportedProblems.clear();
    return { ...details, epoch, eventVersion: 0, notes: [...notes.values()] };
  }

  private async openNote(id: string, signal?: AbortSignal): Promise<V2NoteDocument> {
    return this.locally(async (engine) => {
      const document = await this.document(engine, id);
      if (document === null) return undefined;
      if (this.connected) this.importFileChanges(id);
      return document;
    }, async () => {
      const startedAt = performance.now();
      const document = await this.network.openNote(id, signal);
      measure("web.note.fetch", performance.now() - startedAt);
      return document;
    });
  }

  private async findClues(request: ClueRequest, signal?: AbortSignal): Promise<FoundClues> {
    const { engine } = this;
    if (engine === null) return this.network.findClues(request, signal);
    if (!this.syncStatus.offline) {
      try {
        const found = await this.network.findClues(request, signal);
        this.searchable = null;
        return found;
      } catch (error) {
        if (signal?.aborted === true || !isUnreachable(error)) throw error;
      }
    }
    return this.locally(
      async (copy) => {
        const notes = await this.copiedNotes(copy);
        signal?.throwIfAborted();
        return { ...findInCopy(notes, request), offline: true };
      },
      () => this.network.findClues(request, signal),
    );
  }

  private async copiedNotes(engine: SyncEngine): Promise<CopiedNote[]> {
    let known = this.searchable;
    if (known === null) {
      const texts = await this.options.store.texts();
      known = new Map(texts.flatMap(({ noteId, sourceHash, text }) => {
        const note = engine.note(noteId);
        return note !== undefined && visibleText(note) === sourceHash ? [[noteId, copiedNote(this.describe(note, text), text)]] : [];
      }));
      this.searchable = known;
    }
    const notes: CopiedNote[] = [];
    for (const note of engine.visibleNotes()) {
      const { noteId } = note;
      const hash = visibleText(note);
      let copied = known.get(noteId);
      if (hash !== null && (copied?.meta.sourceHash !== hash || copied.meta.path !== visiblePath(note))) {
        const text = copied?.meta.sourceHash === hash ? copied.text : await this.options.store.text(noteId, hash);
        copied = text === null ? undefined : copiedNote(this.describe(note, text), text);
        if (copied !== undefined) known.set(noteId, copied);
      }
      if (hash !== null && copied !== undefined) notes.push(copied);
    }
    return notes;
  }

  /**
   * The server reads the note's file when a client opens it, and reports a change as an event.
   * After a failure, the next opening of the note tries again.
   */
  private importFileChanges(id: string) {
    this.network.openNote(id).catch(() => undefined);
  }

  private async create(engine: SyncEngine, noteId: string, path: string, text: string): Promise<string> {
    this.changedAt.set(noteId, this.options.now());
    return engine.create(path, text, noteId);
  }

  private async save(
    engine: SyncEngine,
    id: string,
    { mutationId, content, precondition, sourceHash }: Parameters<V2VaultClient["saveNote"]>[1],
  ): Promise<V2MutationResponse | undefined> {
    const note = engine.note(id);
    if (note === undefined) return undefined;
    const answered = this.reportedDrafts.get(id);
    this.changedAt.set(id, this.options.now());
    let savedId: string | null = id;
    if (!isVisible(note)) savedId = await this.create(engine, createdId(mutationId), visiblePath(note), content);
    else if (visibleText(note) !== sourceHash) savedId = await engine.edit(id, precondition.baseSourceHash, content);
    if (savedId === null) throw new V2ApiError("Another tab is still saving this note", 503, null);
    if (answered !== undefined) await engine.dismissDrafts(id, new Set([answered]));
    return this.accepted(engine, mutationId, savedId, { noteId: id, sourceHash });
  }

  /**
   * Answers with the note and the text that the app knows. Another text, and a note that the app
   * did not ask about, reach it as events.
   */
  private async accepted(
    engine: SyncEngine,
    mutationId: string,
    noteId: string,
    asked: { noteId: string; sourceHash: string },
  ): Promise<V2MutationResponse> {
    const meta = await this.meta(engine, noteId);
    if (meta === null) throw new V2ApiError("The note was deleted", 404, { code: "note_not_found", noteId });
    const result = { ...meta, ...asked };
    if (noteId === asked.noteId) this.shown.set(noteId, result);
    else this.subscriber?.handlers.onContinued?.(asked.noteId, meta);
    return { mutationId, outcome: { state: "accepted", result } };
  }

  /**
   * What the server must still have for a request that bypasses the offline copy. Waits until the
   * server has every local change of the note.
   */
  private async serverPrecondition(id: string, precondition: V2NotePrecondition): Promise<V2NotePrecondition> {
    const settled = () => {
      const note = this.engine?.note(id);
      return note === undefined || nextStep(note) === "idle";
    };
    if (!settled()) await this.untilSettled(settled);
    const server = this.engine?.note(id)?.server;
    if (server?.state !== "live" || server.version.sourceHash !== precondition.baseSourceHash) return precondition;
    const { revision, sourceHash, diskHash } = server.version;
    return { baseRevision: revision, baseSourceHash: sourceHash, baseDiskHash: diskHash };
  }

  private async untilSettled(settled: () => boolean): Promise<void> {
    const timeout = new AbortController();
    const { promise, resolve } = Promise.withResolvers<null>();
    const check = () => {
      if (settled()) resolve(null);
    };
    this.settling.add(check);
    try {
      await Promise.race([promise, this.options.wait(SETTLE_TIMEOUT_MS, timeout.signal)]);
    } finally {
      this.settling.delete(check);
      timeout.abort();
    }
    if (!settled()) throw new V2ApiError("This note has changes that have not reached the server", 503, null);
  }

  private connectEvents(after: number, handlers: V2EventHandlers): V2EventSubscription {
    this.subscriber?.stop.abort();
    this.subscriber?.network?.close();
    const subscriber: Subscriber = { handlers, stop: new AbortController(), network: null, restarting: false };
    this.subscriber = subscriber;
    handlers.onSyncStatus?.(this.syncStatus);
    const { engine } = this;
    if (engine === null) subscriber.network = this.network.connectEvents(after, handlers);
    else {
      this.running = this.running.then(async () => {
        const { reason, error } = await engine.run(subscriber.stop.signal);
        if (reason !== "stopped" && this.subscriber === subscriber) this.fail(error);
      });
      this.flush();
    }
    return {
      close: () => {
        subscriber.stop.abort();
        subscriber.network?.close();
        if (this.subscriber === subscriber) this.subscriber = null;
      },
    };
  }

  /** The engine's connection to the server, from which the app also learns what is not about notes. */
  private observedApi(): V2ApiClient {
    const { network } = this.options;
    return {
      ...network,
      forVault: (serverInstanceId, vaultId, epoch) => {
        const client = network.forVault(serverInstanceId, vaultId, epoch);
        return {
          ...client,
          bootstrap: async (signal) => {
            let bootstrap;
            try {
              bootstrap = await client.bootstrap(signal);
            } catch (error) {
              if (signal?.aborted !== true) this.reportSync(true);
              throw error;
            }
            this.reportSync(false);
            await this.keepDetails(detailsOf(bootstrap));
            return bootstrap;
          },
          readEvents: async (after, onEvent, signal) => {
            this.connected = true;
            this.receive(this.troubled());
            try {
              await client.readEvents(after, async (event) => {
                await onEvent(event);
                if (event.update.kind === "searchChanged") this.receiveSearchStatus(event.update);
              }, signal);
            } finally {
              this.connected = false;
            }
          },
        };
      },
    };
  }

  /** The notes whose problem or conflict the app may not have heard of. */
  private troubled(): string[] {
    const notes = this.engine?.visibleNotes() ?? [];
    return notes.filter((note) => note.problem !== null || note.conflictDrafts.length > 0).map((note) => note.noteId);
  }

  private async keepDetails(details: VaultDetails): Promise<void> {
    this.latestDetails = details;
    await this.options.store.saveDetails(details);
  }

  private receiveSearchStatus({ dirty, degraded }: { dirty: boolean; degraded: boolean }) {
    if (this.latestDetails === null) return;
    const same = sameDetails(this.shownDetails, this.latestDetails);
    const searchStatus = { ...this.latestDetails.searchStatus, dirty, degraded };
    this.latestDetails = { ...this.latestDetails, searchStatus };
    if (same) this.shownDetails = this.latestDetails;
    this.subscriber?.handlers.onEvent({
      eventVersion: 0,
      resyncRequired: false,
      update: { kind: "searchChanged", dirty, degraded },
    });
  }

  /** Without usable storage, the count stays what it was when the storage failed. */
  private reportSync(offline: boolean) {
    if (this.engine !== null) this.meter.observe(this.engine.storedNotes(), offline);
    const unsentNotes = this.engine?.unsentNotes() ?? this.syncStatus.unsentNotes;
    if (offline === this.syncStatus.offline && unsentNotes === this.syncStatus.unsentNotes) return;
    this.syncStatus = { offline, unsentNotes };
    this.subscriber?.handlers.onSyncStatus?.(this.syncStatus);
  }

  private receive(noteIds: string[]) {
    this.reportSync(this.syncStatus.offline);
    for (const noteId of noteIds) this.changed.add(noteId);
    for (const check of this.settling) check();
    this.flush();
  }

  private flush() {
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => {
      this.report()
        .finally(() => {
          this.flushing = false;
          const { engine, shownEpoch, subscriber } = this;
          if (subscriber !== null && engine !== null && shownEpoch !== null && this.reportable().length > 0) {
            this.flush();
          }
        })
        .catch((error: unknown) => this.fail(error));
    });
  }

  /** Tells the app what differs from what it was told before. */
  private async report(): Promise<void> {
    const { engine, subscriber } = this;
    if (engine === null || subscriber === null || this.shownEpoch === null) return;
    const { handlers } = subscriber;
    const noteIds = this.reportable();
    for (const noteId of noteIds) this.changed.delete(noteId);
    if (engine.epoch !== null && engine.epoch !== this.shownEpoch) {
      if (!subscriber.restarting) handlers.onRestart?.();
      subscriber.restarting = true;
      return;
    }
    const metas: V2NoteMeta[] = [];
    const deleted: string[] = [];
    for (const noteId of noteIds) {
      const meta = await this.meta(engine, noteId);
      if (meta === null) {
        if (this.shown.has(noteId)) deleted.push(noteId);
        continue;
      }
      await this.reportTrouble(engine, meta, handlers);
      if (!sameMeta(this.shown.get(noteId), meta)) metas.push(meta);
    }
    if (this.subscriber !== subscriber) {
      for (const noteId of noteIds) this.changed.add(noteId);
      return;
    }
    const current = metas.filter(({ noteId }) => !this.changed.has(noteId));
    for (const noteId of deleted) {
      if (this.changed.has(noteId)) continue;
      this.shown.delete(noteId);
      handlers.onEvent({ eventVersion: 0, resyncRequired: false, update: { kind: "noteDeleted", noteId } });
    }
    for (const meta of current) this.shown.set(meta.noteId, meta);
    const details = this.latestDetails;
    if (details !== null && (current.length > MANY_CHANGES || !sameDetails(this.shownDetails, details))) {
      this.shownDetails = details;
      const notes = [...this.shown.values()];
      await handlers.onResync({
        bootstrap: { ...details, epoch: this.shownEpoch, eventVersion: 0, notes },
        notes,
        eventVersion: 0,
      });
      return;
    }
    for (const note of current) {
      handlers.onEvent({ eventVersion: 0, resyncRequired: false, update: { kind: "noteChanged", note } });
    }
  }

  /** Reports a conflict before the server text that replaces the person's own. */
  private async reportTrouble(engine: SyncEngine, meta: V2NoteMeta, handlers: V2EventHandlers): Promise<void> {
    const note = engine.note(meta.noteId);
    if (note === undefined) return;
    const { conflictDrafts: [draftId], noteId, problem } = note;
    if (problem === null) this.reportedProblems.delete(noteId);
    else if (this.reportedProblems.get(noteId) !== problem) {
      this.reportedProblems.set(noteId, problem);
      handlers.onProblem?.(meta, problem);
    }
    if (draftId === undefined) this.reportedDrafts.delete(noteId);
    if (draftId === undefined || !this.connected || this.reportedDrafts.get(noteId) === draftId) return;
    let draft;
    let content;
    try {
      ({ draft, content } = await this.network.openConflictDraft(noteId, draftId));
    } catch (error) {
      if (error instanceof V2ApiError && error.kind?.code === "conflict_draft_not_found") {
        await engine.dismissDrafts(noteId, new Set([draftId]));
      } else handlers.onError?.(error);
      return;
    }
    const current = await this.document(engine, noteId);
    if (current === null) return;
    this.reportedDrafts.set(noteId, draftId);
    handlers.onConflict?.({ state: "conflict", current, draft }, content);
  }

  /** The note as the app shows it, or null when it is not there or its text has not been read. */
  private async document(engine: SyncEngine, noteId: string): Promise<V2NoteDocument | null> {
    return this.settledRead(engine, noteId, async (note) => {
      const hash = visibleText(note);
      if (hash === null) return null;
      const content = await this.options.store.text(noteId, hash);
      return content === null ? undefined : { meta: this.describe(note, content), content };
    });
  }

  private async meta(engine: SyncEngine, noteId: string): Promise<V2NoteMeta | null> {
    return this.settledRead(engine, noteId, async (note) => {
      const known = this.describe(note, null);
      if (known !== null) return known;
      const hash = visibleText(note);
      const content = hash === null ? null : await this.options.store.text(noteId, hash);
      return content === null ? undefined : this.describe(note, content);
    });
  }

  /** Reads the note again when another change replaced its text during the read. */
  private async settledRead<T>(
    engine: SyncEngine,
    noteId: string,
    read: (note: Note) => Promise<T | undefined>,
  ): Promise<T | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const note = engine.note(noteId);
      if (note === undefined || !isVisible(note)) return null;
      const result = await read(note);
      if (result !== undefined) return result;
      await engine.refresh([noteId]);
    }
    throw new Error(`the text of ${noteId} is missing`);
  }

  /** The note's metadata, or null when that takes its text and `content` is null. */
  private describe(note: Note, content: string): V2NoteMeta;
  private describe(note: Note, content: string | null): V2NoteMeta | null;
  private describe(note: Note, content: string | null): V2NoteMeta | null {
    const { base, local, noteId, sending } = note;
    const version = note.server.state === "live" ? note.server.version : null;
    const path = visiblePath(note);
    const sourceHash = visibleText(note) ?? version?.sourceHash;
    if (sourceHash === undefined) throw new Error("a note without a server version has text");
    const formats = { sourceHashFormatVersion: 3, diskHashFormatVersion: 2 };
    if (version !== null && version.sourceHash === sourceHash && version.path === path) {
      return { noteId, ...version, ...formats };
    }
    let described = this.described.get(noteId);
    if (described?.sourceHash !== sourceHash || described.path !== path) {
      if (content === null) return null;
      described = { sourceHash, path, title: titleOf(path, content), tags: [...readNoteTags(content)] };
      this.described.set(noteId, described);
    }
    const isBase = base?.sourceHash === sourceHash;
    const serverRevision = version?.revision ?? 0;
    return {
      noteId,
      path,
      title: described.title,
      tags: described.tags,
      revision: sending?.kind === "recover" ? 0 : (isBase ? base.revision : null) ?? serverRevision,
      sourceHash,
      diskHash: (isBase ? base.diskHash : version?.diskHash) || predictedDiskHash(sourceHash),
      ...formats,
      updatedAtMs: local === null && version !== null
        ? version.updatedAtMs
        : this.changedAt.get(noteId) ?? this.openedAt,
    };
  }
}

/** Repeating a create makes the same note. */
function createdId(mutationId: string): string {
  return mutationId.replaceAll("-", "").toLowerCase();
}

function hasText(note: Note | undefined): boolean {
  return note !== undefined && isVisible(note) && visibleText(note) !== null;
}

function detailsOf({ epoch: _epoch, eventVersion: _eventVersion, notes: _notes, ...details }: V2VaultBootstrap): VaultDetails {
  return details;
}

function sameDetails(left: VaultDetails | null, right: VaultDetails): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameMeta(left: V2NoteMeta | undefined, right: V2NoteMeta): boolean {
  return left !== undefined && left.revision === right.revision && left.sourceHash === right.sourceHash &&
    left.diskHash === right.diskHash && left.path === right.path && left.title === right.title &&
    JSON.stringify(left.tags) === JSON.stringify(right.tags);
}

/** The disk hash the server gives a text with LF line ends, as every text from the editor has. */
function predictedDiskHash(sourceHash: string): string {
  return sourceHash.replace(HASH_PREFIXES.source, HASH_PREFIXES.disk);
}

/** The title that `extract_title` in `src/tags.rs` gives the note. */
export function titleOf(path: string, content: string): string {
  for (const line of content.split("\n")) {
    const heading = line.trimStart();
    const title = heading.startsWith("# ") ? heading.slice(2).trim() : "";
    if (title !== "") return title;
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  const stem = name.lastIndexOf(".") > 0 ? name.slice(0, name.lastIndexOf(".")) : name;
  return stem.trim() === "" ? "Untitled" : stem.trim();
}
