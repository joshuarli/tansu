import type { RecoverNoteResponse } from "../types.generated.ts";
import type { NoteEvent, Precondition, Sending, ServerVersion } from "./note.js";

/**
 * A model of the server's per-note rules for the exhaustive check. `save-rules.json` holds the
 * cases that this model and the server both answer. The model differs from the server in these ways:
 * - A text is a list of regions and its own source and disk hash, so two edits merge exactly when
 *   they change different regions.
 * - The server remembers every epoch. A test removes one from `epochBases` to make it unknown.
 * - Draft IDs count up for the server and not for each note.
 * - No request waits for its file to be written. Only `interruptedCreate` and `interruptedSave`
 *   stand for crashes, and only `interruptedCreate` stands for a program that changes files.
 * - Titles, tags and times are empty, and limits on sizes and paths are missing.
 */
export type ModelServer = {
  epoch: number;
  revision: number;
  notes: Record<string, { revision: number; text: string; path: string; deleted: boolean }>;
  /** Every text kept for a note, also one whose save never finished. */
  snapshots: string[];
  /** The texts that were once a note's current version. */
  accepted: string[];
  drafts: string[];
  /** The answers to accepted and conflicting writes, by `requestKey`. */
  outcomes: Record<string, NoteEvent>;
  epochBases: Record<string, Record<string, EpochBase>>;
  events: ServerEvent[];
};

type EpochBase = { revision: number; text: string; path: string };

export type ServerEvent =
  | { kind: "changed"; noteId: string; version: ServerVersion }
  | { kind: "deleted"; noteId: string };

export function newServer(): ModelServer {
  return {
    epoch: 1,
    revision: 0,
    notes: {},
    snapshots: [],
    accepted: [],
    drafts: [],
    outcomes: {},
    epochBases: {},
    events: [],
  };
}

export function restored(backup: ModelServer, epoch: number): ModelServer {
  const server = structuredClone(backup);
  const bases: Record<string, EpochBase> = {};
  for (const [noteId, { revision, text, path }] of Object.entries(server.notes)) {
    bases[noteId] = { revision, text, path };
  }
  return { ...server, epoch, events: [], epochBases: { ...server.epochBases, [server.epoch]: bases } };
}

export function versionOf(server: ModelServer, noteId: string): ServerVersion | null {
  const note = server.notes[noteId];
  if (note === undefined || note.deleted) return null;
  const { path, revision, text } = note;
  return { revision, sourceHash: text, diskHash: text, path, title: "", tags: [], updatedAtMs: 0 };
}

export function read(server: ModelServer, noteId: string): NoteEvent {
  const version = versionOf(server, noteId);
  return version === null ? { kind: "rejected", reason: "notFound" } : { kind: "read", version };
}

/** Applies a request to `server` and returns the event that its response gives the client. */
export function handle(server: ModelServer, noteId: string, request: Sending): NoteEvent {
  if (request.kind === "recover") {
    const outcome = recover(server, noteId, request);
    return typeof outcome === "string" ? { kind: "recovered" } : outcome;
  }
  const key = requestKey(noteId, request);
  const repeated = server.outcomes[key];
  if (repeated !== undefined) return repeated;
  const outcome = write(server, noteId, request);
  if (outcome.kind !== "rejected") server.outcomes[key] = outcome;
  return outcome;
}

/** What the server recognizes a repeated request by. */
export function requestKey(noteId: string, request: Sending): string {
  if (request.kind !== "recover") return request.mutationId;
  const { epoch, live, revision } = request;
  return JSON.stringify([noteId, epoch, revision, live?.path, live?.sourceHash]);
}

/** A create that ends in a crash, after which another program replaces the file with `found`. */
export function interruptedCreate(
  server: ModelServer,
  noteId: string,
  request: Extract<Sending, { kind: "create" }>,
  found: string,
): NoteEvent {
  const { mutationId, path, sourceHash } = request;
  if (server.outcomes[mutationId] !== undefined || server.notes[noteId] !== undefined || pathTaken(server, path)) {
    return handle(server, noteId, request);
  }
  keep(server, noteId, sourceHash);
  server.drafts.push(sourceHash);
  const current = put(server, noteId, path, found);
  const outcome: NoteEvent = { kind: "conflicted", current, draftId: server.drafts.length };
  server.outcomes[mutationId] = outcome;
  return outcome;
}

/** A save that ends in a crash after the server keeps the text and before it records the request. */
export function interruptedSave(server: ModelServer, noteId: string, request: Extract<Sending, { kind: "save" }>) {
  if (server.outcomes[request.mutationId] === undefined) keep(server, noteId, request.sourceHash);
}

function write(
  server: ModelServer,
  noteId: string,
  request: Exclude<Sending, { kind: "recover" }>,
): NoteEvent {
  if (request.kind === "create") {
    if (server.notes[noteId] !== undefined) return { kind: "rejected", reason: "noteIdTaken" };
    if (pathTaken(server, request.path)) return { kind: "rejected", reason: "pathTaken" };
    return { kind: "accepted", version: put(server, noteId, request.path, request.sourceHash) };
  }
  const current = versionOf(server, noteId);
  if (current === null) return { kind: "rejected", reason: "notFound" };
  if (request.kind === "save") {
    return save(server, noteId, current, request.precondition, request.sourceHash, true);
  }
  if (!isCurrent(current, request.precondition)) return { kind: "rejected", reason: "stale" };
  if (request.kind === "delete") {
    remove(server, noteId);
    return { kind: "accepted", version: null };
  }
  if (request.path === current.path) return { kind: "accepted", version: current };
  if (pathTaken(server, request.path)) return { kind: "rejected", reason: "pathTaken" };
  return { kind: "accepted", version: put(server, noteId, request.path, current.sourceHash) };
}

function save(
  server: ModelServer,
  noteId: string,
  current: ServerVersion,
  precondition: Precondition,
  submitted: string,
  mayMerge: boolean,
): NoteEvent {
  const base = precondition.baseSourceHash;
  let merged: string | null = null;
  if (isCurrent(current, precondition)) merged = submitted;
  else if (mayMerge && base !== submitted && server.snapshots.includes(snapshot(noteId, base))) {
    merged = merge(base, submitted, current.sourceHash);
  }
  if (merged === null) {
    server.drafts.push(submitted);
    return { kind: "conflicted", current, draftId: server.drafts.length };
  }
  keep(server, noteId, submitted);
  if (merged === current.sourceHash) return { kind: "accepted", version: current };
  return { kind: "accepted", version: put(server, noteId, current.path, merged) };
}

type RecoverRequest = Extract<Sending, { kind: "recover" }>;
type Conflicted = Extract<NoteEvent, { kind: "conflicted" }>;

/** Answers with the server's outcome, or with the conflict that names the draft. */
export function recover(
  server: ModelServer,
  noteId: string,
  request: RecoverRequest,
): Exclude<RecoverNoteResponse["outcome"], "conflict"> | Conflicted {
  const bases = server.epochBases[request.epoch];
  const base = bases?.[noteId];
  if (request.live === null) {
    if (base !== undefined && base.revision > request.revision) return "superseded";
    const row = server.notes[noteId];
    if (row !== undefined && !row.deleted) {
      if (base === undefined || base.text !== row.text) return "superseded";
      remove(server, noteId);
    }
    if (bases !== undefined && base !== undefined) bases[noteId] = { ...base, revision: request.revision };
    return "deleted";
  }
  const earlier = server.outcomes[requestKey(noteId, request)];
  if (base !== undefined && base.revision >= request.revision) {
    return earlier?.kind === "conflicted" ? earlier : "superseded";
  }
  const { outcome, path } = recoverLive(server, noteId, request, request.live, earlier);
  if (bases !== undefined) bases[noteId] = { revision: request.revision, text: request.live.sourceHash, path };
  return outcome;
}

/** Also returns the path that a later copy's path is compared with. */
function recoverLive(
  server: ModelServer,
  noteId: string,
  request: RecoverRequest,
  { path, sourceHash }: NonNullable<RecoverRequest["live"]>,
  earlier: NoteEvent | undefined,
): { outcome: "superseded" | "recovered" | Conflicted; path: string } {
  const bases = server.epochBases[request.epoch];
  const base = bases?.[noteId];
  const row = server.notes[noteId];
  let answer = earlier;
  if (answer === undefined) {
    if (bases === undefined && server.accepted.includes(snapshot(noteId, sourceHash))) {
      return { outcome: "superseded", path };
    }
    if (row === undefined || row.deleted) {
      const hasTwin = Object.values(server.notes).some((note) =>
        !note.deleted && note.path === path && note.text === sourceHash);
      if (row === undefined && hasTwin) return { outcome: "superseded", path };
      const newId = row === undefined ? noteId : `${noteId}-again-${server.revision}`;
      answer = { kind: "accepted", version: put(server, newId, freePath(server, path), sourceHash) };
    } else if (row.text === sourceHash) answer = { kind: "accepted", version: null };
    else {
      const precondition = {
        baseRevision: base?.revision ?? 0,
        baseSourceHash: base?.text ?? row.text,
        baseDiskHash: row.text,
      };
      const current = versionOf(server, noteId) as ServerVersion;
      answer = save(server, noteId, current, precondition, sourceHash, base !== undefined);
    }
    if (row === undefined || row.text !== sourceHash) server.outcomes[requestKey(noteId, request)] = answer;
  }
  const outcome = answer.kind === "conflicted" ? answer : "recovered";
  if (base !== undefined) return { outcome, path: recoverRename(server, noteId, base, path) };
  return { outcome, path: answer.kind === "accepted" ? answer.version?.path ?? path : path };
}

function recoverRename(server: ModelServer, noteId: string, base: EpochBase, path: string): string {
  const note = server.notes[noteId];
  if (base.path === path || note === undefined || note.deleted || note.path !== base.path) return path;
  if (pathTaken(server, path)) return base.path;
  put(server, noteId, path, note.text);
  return path;
}

function isCurrent(current: ServerVersion, { baseRevision, baseSourceHash, baseDiskHash }: Precondition): boolean {
  return baseRevision === current.revision && baseSourceHash === current.sourceHash && baseDiskHash === current.diskHash;
}

export function merge(base: string, ours: string, theirs: string): string | null {
  const [baseRegions, ourRegions, theirRegions] = [base, ours, theirs].map((text) => text.split("|"));
  const merged = baseRegions?.map((region, index) => {
    const our = ourRegions?.[index];
    const their = theirRegions?.[index];
    if (our === region || our === their) return their;
    return their === region ? our : null;
  });
  return merged === undefined || merged.includes(null as never) ? null : merged.join("|");
}

function put(server: ModelServer, noteId: string, path: string, text: string): ServerVersion {
  server.revision += 1;
  server.notes[noteId] = { revision: server.revision, text, path, deleted: false };
  keep(server, noteId, text);
  const entry = snapshot(noteId, text);
  if (!server.accepted.includes(entry)) server.accepted.push(entry);
  const version = versionOf(server, noteId) as ServerVersion;
  server.events.push({ kind: "changed", noteId, version });
  return version;
}

function remove(server: ModelServer, noteId: string) {
  const note = server.notes[noteId];
  if (note === undefined) throw new Error("the note exists");
  server.revision += 1;
  server.notes[noteId] = { ...note, revision: server.revision, deleted: true };
  server.events.push({ kind: "deleted", noteId });
}

function keep(server: ModelServer, noteId: string, text: string) {
  const entry = snapshot(noteId, text);
  if (!server.snapshots.includes(entry)) server.snapshots.push(entry);
}

function snapshot(noteId: string, text: string): string {
  return `${noteId}:${text}`;
}

function pathTaken(server: ModelServer, path: string): boolean {
  return Object.values(server.notes).some((note) => !note.deleted && note.path === path);
}

function freePath(server: ModelServer, wanted: string): string {
  const [, stem = wanted, extension = ""] = /^(.*)(\.[^.]+)$/u.exec(wanted) ?? [];
  let path = wanted;
  for (let number = 2; pathTaken(server, path); number += 1) path = `${stem} ${number}${extension}`;
  return path;
}
