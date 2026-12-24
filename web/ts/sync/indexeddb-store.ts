import { requestResult, storageFailure, transactionDone } from "../app/browser-storage.ts";
import type { ServerIdentity } from "../app/identity.ts";
import type { V2VaultBootstrap } from "../app/v2-api.ts";
import { type Note, referencedTexts } from "./note.ts";
import type { Commit, StoredText, SyncState, SyncStore } from "./store.ts";

const DATABASE_VERSION = 1;
const NAME_PREFIX = "tansu-vault-copy:";
const VAULT = "vault";
const NOTES = "notes";
const TEXTS = "texts";
const EPOCH = "epoch";
const DETAILS = "details";

/** What the server says about a vault besides its notes. */
export type VaultDetails = Omit<V2VaultBootstrap, "epoch" | "eventVersion" | "notes">;

/** The offline copy of one vault. Each server and vault has its own database. */
export class IndexedDbSyncStore implements SyncStore {
  private connection: Promise<IDBDatabase> | null = null;
  constructor(readonly name: string) {}

  static of({ serverInstanceId, vaultId }: ServerIdentity): IndexedDbSyncStore {
    return new IndexedDbSyncStore(`${NAME_PREFIX}${JSON.stringify([serverInstanceId, vaultId])}`);
  }

  async load(): Promise<SyncState> {
    return this.within("readonly", async (transaction) => readState(transaction, "all"));
  }

  async text(noteId: string, sourceHash: string): Promise<string | null> {
    return this.within("readonly", async (transaction) => {
      const text = await requestResult<string | undefined>(transaction.objectStore(TEXTS).get([noteId, sourceHash]));
      return text ?? null;
    });
  }

  async texts(): Promise<StoredText[]> {
    return this.within("readonly", async (transaction) => {
      const store = transaction.objectStore(TEXTS);
      const [keys, texts] = await Promise.all([
        requestResult<IDBValidKey[]>(store.getAllKeys()),
        requestResult<string[]>(store.getAll()),
      ]);
      return (keys as [string, string][]).flatMap(([noteId, sourceHash], index) => {
        const text = texts[index];
        return text === undefined ? [] : [{ noteId, sourceHash, text }];
      });
    });
  }

  async transact(noteIds: readonly string[] | "all", decide: (state: SyncState) => Commit | null): Promise<void> {
    await this.within("readwrite", async (transaction) => {
      const commit = decide(await readState(transaction, noteIds));
      if (commit !== null) await writeCommit(transaction, commit);
    });
  }

  async details(): Promise<VaultDetails | null> {
    return this.within("readonly", async (transaction) => {
      const details = await requestResult<VaultDetails | undefined>(transaction.objectStore(VAULT).get(DETAILS));
      return details ?? null;
    });
  }

  async saveDetails(details: VaultDetails): Promise<void> {
    await this.within("readwrite", async (transaction) => {
      transaction.objectStore(VAULT).put(details, DETAILS);
    });
  }

  async close(): Promise<void> {
    const connection = await this.connection?.catch(() => null);
    connection?.close();
    this.connection = null;
  }

  /** Deletes the copy, with every change that has not reached the server. */
  async delete(): Promise<void> {
    await this.close();
    try {
      await requestResult(indexedDB.deleteDatabase(this.name));
    } catch (error) {
      throw storageFailure(error);
    }
  }

  private async within<T>(mode: IDBTransactionMode, work: (transaction: IDBTransaction) => Promise<T>): Promise<T> {
    let transaction: IDBTransaction;
    try {
      this.connection ??= this.connect();
      transaction = (await this.connection).transaction([VAULT, NOTES, TEXTS], mode, { durability: "strict" });
    } catch (error) {
      this.connection = null;
      throw storageFailure(error);
    }
    const done = transactionDone(transaction);
    try {
      const result = await work(transaction);
      await done;
      return result;
    } catch (error) {
      done.catch(() => undefined);
      abort(transaction);
      throw error instanceof DOMException ? storageFailure(error) : error;
    }
  }

  private connect(): Promise<IDBDatabase> {
    const request = indexedDB.open(this.name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore(VAULT);
      database.createObjectStore(NOTES, { keyPath: "noteId" });
      database.createObjectStore(TEXTS);
    };
    return requestResult(request).then((database) => {
      const forget = () => {
        this.connection = null;
      };
      database.addEventListener("close", forget);
      database.addEventListener("versionchange", () => {
        database.close();
        forget();
      });
      return database;
    });
  }
}

function abort(transaction: IDBTransaction) {
  try {
    transaction.abort();
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
  }
}

/** Deletes the offline copies in this browser, except those with a change the server does not have. */
export async function deleteSentCopies(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  for (const { name } of await indexedDB.databases()) {
    if (name === undefined || !name.startsWith(NAME_PREFIX)) continue;
    const store = new IndexedDbSyncStore(name);
    const { notes } = await store.load();
    if ([...notes.values()].every((note) => note.local === null && note.sending === null)) await store.delete();
    else await store.close();
  }
}

async function readState(transaction: IDBTransaction, noteIds: readonly string[] | "all"): Promise<SyncState> {
  const store = transaction.objectStore(NOTES);
  const [epoch, notes] = await Promise.all([
    requestResult<string | undefined>(transaction.objectStore(VAULT).get(EPOCH)),
    noteIds === "all"
      ? requestResult<Note[]>(store.getAll())
      : Promise.all(noteIds.map((noteId) => requestResult<Note | undefined>(store.get(noteId)))),
  ]);
  const found = notes.filter((note) => note !== undefined);
  return { epoch: epoch ?? null, notes: new Map(found.map((note) => [note.noteId, note])) };
}

async function writeCommit(transaction: IDBTransaction, commit: Commit): Promise<void> {
  const notes = transaction.objectStore(NOTES);
  const texts = transaction.objectStore(TEXTS);
  const written: StoredText[] = [...commit.texts];
  for (const { from, to, sourceHash } of commit.copies) {
    const text = written.find((candidate) => candidate.noteId === from && candidate.sourceHash === sourceHash)?.text ??
      await requestResult<string | undefined>(texts.get([from, sourceHash]));
    if (text === undefined) throw new Error(`the text of ${from} is missing`);
    written.push({ noteId: to, sourceHash, text });
  }
  if (commit.epoch !== null) transaction.objectStore(VAULT).put(commit.epoch, EPOCH);
  for (const { noteId, sourceHash, text } of written) texts.put(text, [noteId, sourceHash]);
  for (const noteId of commit.removed) {
    notes.delete(noteId);
    texts.delete(textsOf(noteId));
  }
  await Promise.all(commit.put.map(async (note) => {
    notes.put(note);
    const referenced = referencedTexts(note);
    const keys = await requestResult(texts.getAllKeys(textsOf(note.noteId)));
    for (const key of keys as [string, string][]) {
      if (!referenced.has(key[1])) texts.delete(key);
    }
  }));
}

function textsOf(noteId: string): IDBKeyRange {
  return IDBKeyRange.bound([noteId], [noteId, []]);
}
