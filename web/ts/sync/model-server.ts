import type { NoteEvent, Sending, ServerVersion } from "./note.js";

/**
 * A model of the server's per-note rules for the exhaustive check. A text is a list of regions,
 * so two edits merge exactly when they change different regions, and a text is its own hash.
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
    recover(server, noteId, request);
    return { kind: "recovered" };
  }
  const repeated = server.outcomes[request.mutationId];
  if (repeated !== undefined) return repeated;
  const outcome = write(server, noteId, request);
  if (outcome.kind !== "rejected") server.outcomes[request.mutationId] = outcome;
  return outcome;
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
    return save(server, noteId, current, request.precondition.baseSourceHash, request.sourceHash);
  }
  const { baseRevision, baseSourceHash } = request.precondition;
  if (baseRevision !== current.revision || baseSourceHash !== current.sourceHash) {
    return { kind: "rejected", reason: "stale" };
  }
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
  base: string | null,
  submitted: string,
): NoteEvent {
  if (submitted === current.sourceHash) return { kind: "accepted", version: current };
  const known = base !== null && base !== submitted && server.snapshots.includes(snapshot(noteId, base));
  const merged = known ? merge(base, submitted, current.sourceHash) : null;
  if (merged === null) {
    server.drafts.push(submitted);
    return { kind: "conflicted", current, draftId: server.drafts.length };
  }
  keep(server, noteId, submitted);
  if (merged === current.sourceHash) return { kind: "accepted", version: current };
  return { kind: "accepted", version: put(server, noteId, current.path, merged) };
}

function recover(server: ModelServer, noteId: string, request: Extract<Sending, { kind: "recover" }>) {
  const bases = server.epochBases[request.epoch];
  if (bases === undefined && request.live !== null) {
    if (server.accepted.includes(snapshot(noteId, request.live.sourceHash))) return;
  }
  const base = bases?.[noteId];
  const row = server.notes[noteId];
  if (request.live === null) {
    if (bases === undefined || base === undefined || base.revision > request.revision) return;
    if (row === undefined || row.deleted || row.text !== base.text) return;
    remove(server, noteId);
    bases[noteId] = { ...base, revision: request.revision };
    return;
  }
  if (base !== undefined && base.revision >= request.revision) return;
  const { sourceHash, path } = request.live;
  let seenPath = path;
  if (row === undefined || row.deleted) {
    const free = freePath(server, path);
    put(server, row === undefined ? noteId : `${noteId}-again-${server.revision}`, free, sourceHash);
    if (row === undefined) seenPath = free;
  } else {
    save(server, noteId, versionOf(server, noteId) as ServerVersion, base?.text ?? null, sourceHash);
    const now = versionOf(server, noteId) as ServerVersion;
    if (base !== undefined && base.path !== path && now.path === base.path) {
      if (pathTaken(server, path)) seenPath = base.path;
      else put(server, noteId, path, now.sourceHash);
    }
  }
  if (bases !== undefined) bases[noteId] = { revision: request.revision, text: sourceHash, path: seenPath };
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
  let path = wanted;
  for (let number = 2; pathTaken(server, path); number += 1) path = `${wanted} ${number}`;
  return path;
}
