export type ServerVersion = {
  revision: number;
  sourceHash: string;
  diskHash: string;
  path: string;
  title: string;
  tags: string[];
  updatedAtMs: number;
};

export type Precondition = {
  baseRevision: number;
  baseSourceHash: string;
  baseDiskHash: string;
};

/**
 * The cached server text that local edits start from. `revision` is null after the server merged
 * or recovered this text into a version that the client has not read yet.
 */
export type Base = { sourceHash: string; diskHash: string; revision: number | null };

/** `from` is the server text that an edit was made over when that is not the base. */
export type LocalChange =
  | { kind: "edit"; sourceHash: string | null; from: string | null; path: string | null }
  | { kind: "delete"; sourceHash: string | null };

/** A request that may have reached the server. It is repeated exactly until it has an outcome. */
export type Sending =
  | { kind: "create"; mutationId: string; path: string; sourceHash: string }
  | { kind: "save"; mutationId: string; precondition: Precondition; sourceHash: string }
  | { kind: "rename"; mutationId: string; precondition: Precondition; path: string }
  | { kind: "delete"; mutationId: string; precondition: Precondition }
  | { kind: "recover"; epoch: string; revision: number; live: { path: string; sourceHash: string } | null };

/** Local only. Even an older tab cannot replay this deletion: its revision is below every server revision. */
const DRAFT_OWNER_REVISION = -1;

/** Server note IDs are never reused, so `deleted` is final within an epoch. */
export type ServerState =
  | { state: "absent" }
  | { state: "live"; version: ServerVersion }
  | { state: "deleted"; revision: number; path: string };

/** The server's reason for refusing a request that only a new local change can replace. */
export type Problem =
  | "bad_request"
  | "disk_hash_mismatch"
  | "mutation_id_reuse"
  | "path_invalid"
  | "request_too_large"
  | "revision_mismatch"
  | "source_hash_mismatch"
  | "unresolved_note";

export type Note = {
  noteId: string;
  server: ServerState;
  stale: boolean;
  base: Base | null;
  local: LocalChange | null;
  sending: Sending | null;
  problem: Problem | null;
  conflictDrafts: number[];
};

export type NoteEvent =
  | { kind: "edited"; from: string; sourceHash: string }
  | { kind: "renamed"; path: string }
  | { kind: "removed" }
  | { kind: "serverChanged"; version: ServerVersion }
  | { kind: "serverDeleted" }
  | { kind: "read"; version: ServerVersion }
  | { kind: "accepted"; version: ServerVersion | null }
  | { kind: "conflicted"; current: ServerVersion; draftId: number }
  | { kind: "recovered" }
  | { kind: "rejected"; reason: "pathTaken" | "noteIdTaken" | "stale" | "notFound" }
  | { kind: "blocked"; problem: Problem }
  | { kind: "epochChanged"; from: string; listed: ServerVersion | null };

export function newNote(noteId: string, path: string, sourceHash: string): Note {
  return { ...emptyNote(noteId), local: { kind: "edit", sourceHash, from: null, path } };
}

export function serverNote(noteId: string, version: ServerVersion): Note {
  return { ...emptyNote(noteId), server: { state: "live", version } };
}

function emptyNote(noteId: string): Note {
  return {
    noteId,
    server: { state: "absent" },
    stale: false,
    base: null,
    local: null,
    sending: null,
    problem: null,
    conflictDrafts: [],
  };
}

export function isVisible(note: Note): boolean {
  if (note.sending?.kind === "recover" && note.sending.live === null) return false;
  return note.server.state !== "deleted" && note.local?.kind !== "delete";
}

export function visiblePath(note: Note): string {
  if (note.local?.kind === "edit" && note.local.path !== null) return note.local.path;
  if (note.server.state === "absent") throw new Error("a note without a server version has a local path");
  return note.server.state === "live" ? note.server.version.path : note.server.path;
}

/**
 * Whether an edit of `from` can be kept. The note shows `from`, or a newer server text that the
 * server can merge the edit with.
 */
export function canEdit(note: Note, from: string): boolean {
  if (visibleText(note) === from) return true;
  return note.server.state === "live" && note.local?.kind !== "delete" && localText(note) === null &&
    (note.sending === null || note.sending.kind === "rename");
}

export function visibleText(note: Note): string | null {
  return localText(note) ?? note.base?.sourceHash ?? null;
}

export function referencedTexts(note: Note): Set<string> {
  const { base, sending } = note;
  const texts = new Set<string>();
  if (base !== null) texts.add(base.sourceHash);
  const edited = localText(note);
  if (edited !== null) texts.add(edited);
  const sent = sending === null ? null : sentHash(sending);
  if (sent !== null) texts.add(sent);
  return texts;
}

/** The hash of the text that a request carries. */
export function sentHash(request: Sending): string | null {
  if (request.kind === "create" || request.kind === "save") return request.sourceHash;
  return request.kind === "recover" ? request.live?.sourceHash ?? null : null;
}

/** Whether `request` is what the note still waits for. Another tab can have its answer first. */
export function isSending(note: Note, request: Sending): boolean {
  const { sending } = note;
  if (sending === null) return false;
  if (sending.kind === "recover" || request.kind === "recover") {
    return sending.kind === "recover" && request.kind === "recover" &&
      sending.epoch === request.epoch && sending.revision === request.revision;
  }
  return sending.mutationId === request.mutationId;
}

export type NextStep = "send" | "read" | "idle";

export function nextStep(note: Note): NextStep {
  if (note.sending !== null) return "send";
  if (note.problem !== null || note.server.state === "deleted") return "idle";
  if (note.stale) return "read";
  if (note.local !== null) return "send";
  if (note.server.state === "absent") return "idle";
  return note.base?.sourceHash === note.server.version.sourceHash ? "idle" : "read";
}

/** Records the request to send. Save the returned note before sending the request. */
export function beginSending(note: Note, mutationId: string): Note & { sending: Sending } {
  if (note.sending !== null) return { ...note, sending: note.sending };
  const { base, local, server } = note;
  if (local === null || server.state === "deleted") throw new Error("the note has no change to send");
  if (server.state === "absent") {
    if (local.kind === "delete" || local.sourceHash === null || local.path === null) {
      throw new Error("a new note has text and a path");
    }
    return { ...note, sending: { kind: "create", mutationId, path: local.path, sourceHash: local.sourceHash } };
  }
  const precondition = {
    baseRevision: server.version.revision,
    baseSourceHash: server.version.sourceHash,
    baseDiskHash: server.version.diskHash,
  };
  if (local.kind === "delete") return { ...note, sending: { kind: "delete", mutationId, precondition } };
  if (local.sourceHash !== null) {
    return {
      ...note,
      sending: {
        kind: "save",
        mutationId,
        sourceHash: local.sourceHash,
        precondition: {
          baseRevision: local.from === null ? (base?.revision ?? 0) : 0,
          baseSourceHash: local.from ?? base?.sourceHash ?? local.sourceHash,
          baseDiskHash: base?.diskHash ?? server.version.diskHash,
        },
      },
    };
  }
  if (local.path === null) throw new Error("an edit changes the text or the path");
  return { ...note, sending: { kind: "rename", mutationId, precondition, path: local.path } };
}

/**
 * Applies one event. The result has no note when nothing is left to keep, and two when a text
 * can no longer reach the server in the note it belongs to and continues as a new note.
 */
export function applyNoteEvent(note: Note, event: NoteEvent, newNoteId: string): Note[] {
  const notes = settle(transition(note, event), newNoteId);
  if (event.kind !== "epochChanged") return notes;
  const hidden = hiddenText(note);
  if (hidden === null || event.listed?.sourceHash === hidden) return notes;
  return [...notes, newNote(newNoteId, visiblePath(note), hidden)];
}

/**
 * A text that no revision identifies and that an edit of an earlier text hides. The edit does not
 * contain it, so a new epoch would lose it.
 */
function hiddenText({ base, local, server }: Note): string | null {
  return server.state === "live" && base?.revision === null && local?.kind === "edit" && local.from !== null
    ? base.sourceHash
    : null;
}

function transition(note: Note, event: NoteEvent): Note | null {
  switch (event.kind) {
    case "edited": {
      if (!canEdit(note, event.from)) throw new Error("the note has another edit");
      return withLocalEdit(note, {
        sourceHash: event.sourceHash,
        ...(visibleText(note) === event.from ? {} : { from: event.from }),
      });
    }
    case "renamed": {
      return note.local?.kind === "delete" ? note : withLocalEdit(note, { path: event.path });
    }
    case "removed": {
      return { ...note, local: { kind: "delete", sourceHash: seenText(note) }, problem: null };
    }
    case "serverChanged": {
      return note.server.state === "deleted"
        ? note
        : { ...note, server: newest(note.server, event.version), problem: null };
    }
    case "serverDeleted": {
      return note.sending?.kind === "recover" ? note : { ...note, server: deleted(note) };
    }
    case "read": {
      const server = newest(note.server, event.version);
      const replacesText = note.local === null || (note.local.kind === "edit" && note.local.sourceHash === null);
      return { ...note, server, stale: false, base: replacesText ? exactBase(event.version) : note.base };
    }
    case "accepted": {
      return accepted(note, event.version);
    }
    case "conflicted": {
      const sent = note.sending;
      if (sent === null || sentHash(sent) === null) throw new Error("only a text can conflict");
      const next = {
        ...note,
        sending: null,
        server: newest(note.server, event.current),
        conflictDrafts: [...note.conflictDrafts, event.draftId],
      };
      if (sent.kind === "recover") return { ...next, base: unrevised(note.base), stale: true };
      return localText(note) === sentHash(sent)
        ? { ...next, base: exactBase(event.current), local: withoutText(note.local) }
        : next;
    }
    case "recovered": {
      return { ...note, base: unrevised(note.base), sending: null, stale: true };
    }
    case "rejected": {
      return rejected(note, event.reason);
    }
    case "blocked": {
      return { ...note, sending: null, problem: event.problem };
    }
    case "epochChanged": {
      return epochChanged(note, event.from, event.listed);
    }
    default: {
      return unreachable(event);
    }
  }
}

function withLocalEdit(note: Note, change: { sourceHash: string; from?: string } | { path: string }): Note {
  const edit = note.local?.kind === "edit"
    ? note.local
    : { kind: "edit" as const, sourceHash: null, from: null, path: null };
  return { ...note, local: { ...edit, ...change }, problem: null };
}

/**
 * The server answers a repeated create as it did the first time, also when the note has been deleted
 * since. A client that has not seen the note on the server reads it to find out.
 */
function accepted(note: Note, version: ServerVersion | null): Note {
  const sent = note.sending;
  if (sent === null || sent.kind === "recover") throw new Error("no change was sent");
  const done = { ...note, sending: null };
  if (sent.kind === "delete") return { ...done, server: deleted(note) };
  if (version === null) throw new Error("the accepted note has no version");
  const next = { ...done, server: newest(note.server, version) };
  if (sent.kind === "rename") {
    return note.local?.kind === "edit" && note.local.path === sent.path
      ? { ...next, local: { ...note.local, path: null } }
      : next;
  }
  const merged = version.sourceHash !== sent.sourceHash;
  return {
    ...next,
    stale: note.stale || note.server.state === "absent",
    local: note.local?.kind === "edit" ? { ...note.local, from: null } : note.local,
    base: merged
      ? { sourceHash: sent.sourceHash, diskHash: version.diskHash, revision: null }
      : exactBase(version),
  };
}

function rejected(note: Note, reason: Extract<NoteEvent, { kind: "rejected" }>["reason"]): Note {
  const sent = note.sending;
  const next = { ...note, sending: null };
  if (reason === "notFound") return { ...next, stale: false, server: deleted(note) };
  if (reason !== "pathTaken") return { ...next, stale: true };
  const { local } = note;
  const refused = sent?.kind === "create" || sent?.kind === "rename" ? sent.path : null;
  return local?.kind === "edit" && refused !== null && local.path === refused
    ? { ...next, local: { ...local, path: nextPath(refused) } }
    : next;
}

function unreachable(value: never): never {
  throw new Error(`unexpected ${JSON.stringify(value)}`);
}

function epochChanged(note: Note, from: string, listed: ServerVersion | null): Note | null {
  const { base, server } = note;
  const restored: ServerState = listed === null ? { state: "absent" } : { state: "live", version: listed };
  const next = { ...note, server: restored, stale: false, problem: null };
  if (note.sending?.kind === "recover") return { ...next, server: provisional(restored, visiblePath(note)) };
  if (server.state === "deleted") {
    if (listed === null) {
      if (localText(note) !== null) return { ...note, sending: null };
      if (note.conflictDrafts.length === 0) return null;
      // The backup can still hold drafts for an unlisted note. Keep their owner, not an
      // old epoch's deletion to replay if a later restore lists this note again.
      return { ...note, server: { ...server, revision: DRAFT_OWNER_REVISION }, sending: null };
    }
    if (server.revision === DRAFT_OWNER_REVISION) return { ...next, sending: null };
    return { ...next, sending: { kind: "recover", epoch: from, revision: server.revision, live: null } };
  }
  if (server.state === "absent") {
    const submitted: Base | null =
      note.sending?.kind === "create"
        ? { sourceHash: note.sending.sourceHash, diskHash: "", revision: null }
        : base;
    return { ...next, base: submitted, sending: null };
  }
  if (base === null || base.revision === null) {
    if (note.local?.kind === "delete" && note.local.sourceHash === base?.sourceHash) {
      return listed === null ? null : { ...next, base: null, sending: null };
    }
    const text = localText(note) ?? base?.sourceHash ?? null;
    if (text === null) return listed === null ? null : { ...next, sending: null };
    return withLocalEdit({ ...next, base: null, sending: null }, {
      sourceHash: text,
      ...(listed === null ? { path: visiblePath(note) } : {}),
    });
  }
  const { path } = server.version;
  if (listed?.sourceHash === base.sourceHash && listed.path === path) {
    return { ...next, sending: null };
  }
  return {
    ...next,
    server: provisional(restored, path),
    sending: { kind: "recover", epoch: from, revision: base.revision, live: { path, sourceHash: base.sourceHash } },
  };
}

function provisional(server: ServerState, path: string): ServerState {
  return server.state === "absent"
    ? { state: "live", version: { revision: 0, sourceHash: "", diskHash: "", path, title: "", tags: [], updatedAtMs: 0 } }
    : server;
}

function settle(note: Note | null, newNoteId: string): Note[] {
  if (note === null) return [];
  if (note.sending !== null) return [note];
  const { local, server } = note;
  if (server.state === "deleted") {
    const tombstone: Note = { ...note, base: null, local: null, stale: false, problem: null };
    const text = localText(note);
    if (text === null || (text === note.base?.sourceHash && note.base.revision !== null)) return [tombstone];
    return [tombstone, newNote(newNoteId, visiblePath(note), text)];
  }
  if (server.state === "absent") return local?.kind === "edit" ? [note] : [];
  const { version } = server;
  if (note.stale) return [note];
  const base = note.base?.sourceHash === version.sourceHash ? exactBase(version) : note.base;
  if (local?.kind === "delete") {
    return [{ ...note, base, local: local.sourceHash === version.sourceHash ? local : null }];
  }
  if (local === null) return [{ ...note, base }];
  const matchesServer = local.sourceHash === version.sourceHash;
  const sourceHash = matchesServer || local.sourceHash === base?.sourceHash ? null : local.sourceHash;
  const path = local.path === version.path ? null : local.path;
  return [{
    ...note,
    base: matchesServer ? exactBase(version) : base,
    local: sourceHash === null && path === null ? null : { kind: "edit", sourceHash, from: sourceHash === null ? null : local.from, path },
  }];
}

function newest(known: ServerState, version: ServerVersion): ServerState {
  if (known.state === "deleted") return known;
  if (known.state === "live" && known.version.revision > version.revision) return known;
  return { state: "live", version };
}

function deleted(note: Note): ServerState {
  if (note.server.state === "deleted") return note.server;
  return {
    state: "deleted",
    revision: note.server.state === "live" ? note.server.version.revision : 0,
    path: visiblePath(note),
  };
}

function unrevised(base: Base | null): Base | null {
  return base === null ? null : { ...base, revision: null };
}

function exactBase(version: ServerVersion): Base {
  return { sourceHash: version.sourceHash, diskHash: version.diskHash, revision: version.revision };
}

/**
 * The server text that a delete made now applies to. An edit of an earlier text hides the base, so
 * the delete does not apply to the base.
 */
function seenText(note: Note): string | null {
  const { base, local, sending, server } = note;
  if (sending?.kind === "create" || sending?.kind === "save") return sending.sourceHash;
  if (local?.kind === "edit" && local.sourceHash !== null) return local.from ?? base?.sourceHash ?? local.sourceHash;
  return base?.sourceHash ?? (server.state === "live" ? server.version.sourceHash : null);
}

function localText(note: Note): string | null {
  return note.local?.kind === "edit" ? note.local.sourceHash : null;
}

function withoutText(local: LocalChange | null): LocalChange | null {
  return local?.kind === "edit" && local.path !== null ? { ...local, sourceHash: null, from: null } : null;
}

export function nextPath(path: string): string {
  const [, stem = path, number, extension = ""] = /^(.*?)(?: (\d+))?(\.[^./]*)?$/su.exec(path) ?? [];
  return `${stem} ${number === undefined ? 2 : Number(number) + 1}${extension}`;
}
