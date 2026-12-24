import { canonicalSourceHash } from "../source-hash.ts";
import type { V2MutationResponse, V2NoteMeta } from "../types.generated.ts";
import { ClientStorageFailureError } from "./browser-storage.ts";
import type { PhotoProblem, PhotoStore, StoredPhoto } from "./photo-store.ts";
import { isRetryableV2Error, V2ApiError, type V2VaultClient } from "./v2-api.ts";
import { acquireWorkspaceLock, type WorkspaceLockManager } from "./workspace-ownership.ts";

const FIRST_RETRY_MS = 2_000;
const LONGEST_RETRY_MS = 60_000;

export type ShownPhoto = {
  id: string;
  name: string;
  /** Shows the chosen file. A photo from an earlier session has none until its turn. */
  url: string | null;
  state: "copying" | "waiting" | "saved" | PhotoProblem;
};

export type PhotoQueueOptions = {
  store: PhotoStore;
  client: Pick<V2VaultClient, "createNote" | "uploadImage">;
  /** Lets one tab at a time send the photos of a vault. */
  lock: { manager: WorkspaceLockManager; name: string } | null;
  toWebp: (image: Blob) => Promise<Blob>;
  newId: () => string;
  usedPaths: () => Iterable<string>;
  onChange: () => void;
  onSaved: (note: V2NoteMeta) => void;
  /** The queue stopped. It goes on after `start`, or in the next session. */
  onFailure: (error: unknown) => void;
};

/** Turns chosen photos into notes, one after another. The photos wait in this browser, so closing it loses none. */
export class PhotoQueue {
  private readonly photos = new Map<string, ShownPhoto>();
  private readonly stopping = new AbortController();
  private isRunning = false;
  private isAsked = false;
  private stalled = false;
  private wake: (() => void) | null = null;

  constructor(private readonly options: PhotoQueueOptions) {
    const { signal } = this.stopping;
    window.addEventListener("online", () => this.start(), { signal });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.start();
    }, { signal });
  }

  get shown(): ShownPhoto[] {
    return [...this.photos.values()];
  }

  /** True while the server does not answer. */
  get isStalled(): boolean {
    return this.stalled;
  }

  start(): void {
    this.isAsked = true;
    this.wake?.();
    if (!this.isRunning) void this.run();
  }

  stop(): void {
    this.stopping.abort();
    this.wake?.();
    for (const { id } of this.shown) this.forget(id);
    void this.options.store.close();
  }

  /** Returns how many photos this browser could not store. */
  async add(files: readonly File[]): Promise<number> {
    this.forgetSaved();
    const now = Date.now();
    const chosen = files.map((file, index) => ({
      file,
      photo: {
        id: this.options.newId(),
        order: now + index,
        name: file.name,
        takenAtMs: file.lastModified,
        imageMutationId: this.options.newId(),
        note: null,
        problem: null,
      } satisfies StoredPhoto,
    }));
    for (const { file, photo } of chosen) this.show(photo, "copying", URL.createObjectURL(file));
    this.options.onChange();
    let stored = 0;
    try {
      for (const { file, photo } of chosen) {
        await this.options.store.put(photo, file);
        stored += 1;
        this.mark(photo.id, "waiting");
        this.start();
      }
    } catch (error) {
      for (const { photo } of chosen.slice(stored)) this.forget(photo.id);
      this.options.onFailure(error);
    }
    this.options.onChange();
    return chosen.length - stored;
  }

  /** Forgets the photos that became notes, unless others still wait. */
  forgetSaved(): void {
    if (this.shown.some(({ state }) => state === "waiting" || state === "copying")) return;
    for (const { id, state } of this.shown) if (state === "saved") this.forget(id);
  }

  async retryProblems(): Promise<void> {
    for (const photo of await this.options.store.all()) {
      if (photo.problem === null) continue;
      const note = photo.note === null ? null : { ...photo.note, path: photoPath(photo.takenAtMs, this.options.usedPaths()) };
      await this.options.store.put({ ...photo, note, problem: null });
      this.mark(photo.id, "waiting");
    }
    this.options.onChange();
    this.start();
  }

  async dropProblems(): Promise<void> {
    for (const { id, problem } of await this.options.store.all()) {
      if (problem === null) continue;
      await this.options.store.remove(id);
      this.forget(id);
    }
    this.options.onChange();
  }

  private async run(): Promise<void> {
    this.isRunning = true;
    try {
      while (this.isAsked && !this.stopping.signal.aborted) {
        this.isAsked = false;
        await this.alone(() => this.sendAll());
      }
    } catch (error) {
      if (!this.stopping.signal.aborted) {
        this.stalled = true;
        this.options.onFailure(error);
        this.options.onChange();
      }
    }
    this.isRunning = false;
  }

  private async alone(work: () => Promise<void>): Promise<void> {
    const { lock } = this.options;
    const held = lock === null
      ? null
      : await acquireWorkspaceLock(lock.manager, lock.name, { ifAvailable: false, signal: this.stopping.signal });
    try {
      await work();
    } finally {
      held?.release();
    }
  }

  private async sendAll(): Promise<void> {
    let failures = 0;
    for (;;) {
      const next = await this.nextStored();
      if (next === undefined || this.stopping.signal.aborted) return;
      try {
        await this.send(next);
        failures = 0;
        this.stalled = false;
      } catch (error) {
        if (this.stopping.signal.aborted) return;
        if (isRetryableV2Error(error)) {
          this.stalled = true;
          this.options.onChange();
          await this.pause(Math.min(FIRST_RETRY_MS * 2 ** failures, LONGEST_RETRY_MS));
          failures += 1;
          continue;
        }
        if (error instanceof ClientStorageFailureError || isSignedOut(error)) throw error;
        await this.setAside(next.id, error instanceof DOMException ? "unreadable" : "refused");
      }
      this.options.onChange();
    }
  }

  /** Another tab may have sent or added photos, so the stored ones decide what is shown. */
  private async nextStored(): Promise<StoredPhoto | undefined> {
    const known = this.shown.filter(({ state }) => state !== "copying" && state !== "saved");
    const stored = await this.options.store.all();
    if (this.stopping.signal.aborted) return undefined;
    const ids = new Set(stored.map(({ id }) => id));
    for (const { id, state } of known) {
      if (ids.has(id)) continue;
      if (state === "waiting") this.mark(id, "saved");
      else this.forget(id);
    }
    for (const photo of stored) {
      if (!this.photos.has(photo.id)) this.show(photo, "waiting", null);
      this.mark(photo.id, photo.problem ?? "waiting");
    }
    this.options.onChange();
    return stored.find(({ problem }) => problem === null);
  }

  private async send(photo: StoredPhoto): Promise<void> {
    const { client, store, usedPaths } = this.options;
    let { note } = photo;
    if (note === null) {
      const { markdown } = await client.uploadImage(photo.imageMutationId, await this.webpOf(photo), this.stopping.signal);
      note = { path: photoPath(photo.takenAtMs, usedPaths()), content: `${markdown}\n` };
      await store.put({ ...photo, note });
    }
    const { path, content } = note;
    const answer = await client.createNote(
      { mutationId: photo.id, path, content, sourceHash: await canonicalSourceHash(content) },
      this.stopping.signal,
    );
    const created = createdNote(answer);
    await store.remove(photo.id);
    this.mark(photo.id, "saved");
    this.options.onSaved(created);
  }

  private async webpOf(photo: StoredPhoto): Promise<Blob> {
    const image = await this.options.store.image(photo.id);
    this.stopping.signal.throwIfAborted();
    const shown = this.photos.get(photo.id);
    if (shown?.url === null) {
      this.photos.set(photo.id, { ...shown, url: URL.createObjectURL(image) });
      this.options.onChange();
    }
    if (image.type === "image/webp") return image;
    const webp = await this.options.toWebp(image);
    this.stopping.signal.throwIfAborted();
    await this.options.store.put(photo, webp);
    return webp;
  }

  private async setAside(id: string, problem: PhotoProblem): Promise<void> {
    const photo = (await this.options.store.all()).find((stored) => stored.id === id);
    if (photo !== undefined) await this.options.store.put({ ...photo, problem });
    this.mark(id, problem);
  }

  private pause(time: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => this.wake?.(), time);
      this.wake = () => {
        window.clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private show({ id, name }: StoredPhoto, state: ShownPhoto["state"], url: string | null): void {
    this.photos.set(id, { id, name, url, state });
  }

  private mark(id: string, state: ShownPhoto["state"]): void {
    const photo = this.photos.get(id);
    if (photo !== undefined) this.photos.set(id, { ...photo, state });
  }

  private forget(id: string): void {
    const photo = this.photos.get(id);
    if (photo === undefined) return;
    if (photo.url !== null) URL.revokeObjectURL(photo.url);
    this.photos.delete(id);
  }
}

/** Names the note after the photo's own date, in the folder where imports go. */
export function photoPath(takenAtMs: number, usedPaths: Iterable<string>): string {
  const time = new Date(takenAtMs);
  const two = (part: number) => String(part).padStart(2, "0");
  const day = `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())}`;
  const base = `imports/Photo ${day} at ${two(time.getHours())}.${two(time.getMinutes())}`;
  const used = new Set([...usedPaths].map((path) => path.toLowerCase()));
  for (let number = 1; ; number += 1) {
    const path = `${base}${number === 1 ? "" : ` ${number}`}.md`;
    if (!used.has(path.toLowerCase())) return path;
  }
}

function isSignedOut(error: unknown): boolean {
  return error instanceof V2ApiError && error.kind?.code === "auth_required";
}

function createdNote({ outcome }: V2MutationResponse): V2NoteMeta {
  if (outcome.state === "accepted" && outcome.result !== null) return outcome.result;
  throw new V2ApiError("The server did not create the note", outcome.state === "pendingMaterialization" ? 503 : 409, null);
}
