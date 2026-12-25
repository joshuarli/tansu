import type {
  V2ApiErrorKind,
  V2ConflictDraftMeta,
  V2MutationResponse,
  V2NoteDocument,
  V2NoteMeta,
} from "../types.generated.ts";
import { isRetryableV2Error, V2ApiError, type V2VaultClient } from "../app/v2-api.ts";
import type { NoteEvent, Sending, ServerVersion } from "./note.js";
import type { StoredText } from "./store.js";

/** Another tab has moved the stored notes to an epoch that this session did not start in. */
export class SessionReplacedError extends Error {
  override readonly name = "SessionReplacedError";
}

export type Answer = { event: NoteEvent; texts: Omit<StoredText, "noteId">[] };

/** What a failed request means for the engine when it is not an answer about the note. */
export type Failure = "retryNote" | "reconnect" | "signedOut" | "incompatible";

export function versionOf(meta: V2NoteMeta): ServerVersion {
  const { revision, sourceHash, diskHash, path, title, tags, updatedAtMs } = meta;
  return { revision, sourceHash, diskHash, path, title, tags, updatedAtMs };
}

/** Sends one stored request with the text it carries. Returns null when the server accepted it but has not finished it. */
export async function deliver(
  client: V2VaultClient,
  noteId: string,
  sending: Sending,
  content: string,
  signal: AbortSignal,
): Promise<Answer | null> {
  switch (sending.kind) {
    case "create": {
      const { mutationId, path, sourceHash } = sending;
      return answerTo(await client.createNote({ mutationId, noteId, path, content, sourceHash }, signal));
    }
    case "save": {
      const { mutationId, precondition, sourceHash } = sending;
      return answerTo(
        await client.saveNote(noteId, { mutationId, precondition, content, sourceHash, merge: true }, signal),
      );
    }
    case "rename": {
      const { mutationId, precondition, path } = sending;
      return answerTo(await client.renameNote(noteId, { mutationId, precondition, path }, signal));
    }
    case "delete": {
      const { mutationId, precondition } = sending;
      return answerTo(await client.deleteNote(noteId, { mutationId, precondition }, signal));
    }
    default: {
      const { epoch, live, revision } = sending;
      const state = live === null ? { kind: "deleted" as const } : { kind: "live" as const, ...live, content };
      const answer = await client.recoverNote(noteId, { epoch, revision, state }, signal);
      return answer.outcome === "conflict" ? conflicted(answer) : { event: { kind: "recovered" }, texts: [] };
    }
  }
}

function answerTo({ outcome }: V2MutationResponse): Answer | null {
  if (outcome.state === "pendingMaterialization") return null;
  if (outcome.state === "accepted") {
    const version = outcome.result === null ? null : versionOf(outcome.result);
    return { event: { kind: "accepted", version }, texts: [] };
  }
  return conflicted(outcome);
}

function conflicted({ current, draft }: { current: V2NoteDocument; draft: V2ConflictDraftMeta }): Answer {
  return {
    event: { kind: "conflicted", current: versionOf(current.meta), draftId: draft.draftId },
    texts: [{ sourceHash: current.meta.sourceHash, text: current.content }],
  };
}

/** The answer about one note that an error carries, or null when the error is not about the note. */
export function rejectionOf(error: unknown, request: Sending["kind"] | "read"): NoteEvent | null {
  if (!(error instanceof V2ApiError) || error.kind === null) return null;
  switch (error.kind.code) {
    case "path_collision": {
      return { kind: "rejected", reason: "pathTaken" };
    }
    case "note_id_taken": {
      return { kind: "rejected", reason: "noteIdTaken" };
    }
    case "note_not_found": {
      return { kind: "rejected", reason: "notFound" };
    }
    case "revision_mismatch":
    case "source_hash_mismatch":
    case "disk_hash_mismatch": {
      return request === "rename" || request === "delete"
        ? { kind: "rejected", reason: "stale" }
        : { kind: "blocked", problem: error.kind.code };
    }
    case "bad_request":
    case "mutation_id_reuse":
    case "path_invalid":
    case "request_too_large":
    case "unresolved_note": {
      return { kind: "blocked", problem: error.kind.code };
    }
    default: {
      return null;
    }
  }
}

export function failureOf(error: unknown): Failure {
  if (error instanceof SessionReplacedError) return "reconnect";
  if (!(error instanceof V2ApiError)) return isRetryableV2Error(error) ? "reconnect" : "incompatible";
  const code: V2ApiErrorKind["code"] | undefined = error.kind?.code;
  switch (code) {
    case "internal":
    case "pending_materialization":
    case "rate_limited": {
      return "retryNote";
    }
    case "auth_required":
    case "csrf_rejected": {
      return "signedOut";
    }
    case "epoch_changed": {
      return "reconnect";
    }
    default: {
      return isRetryableV2Error(error) ? "reconnect" : "incompatible";
    }
  }
}
