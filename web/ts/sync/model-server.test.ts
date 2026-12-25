import { describe, expect, it } from "vitest";

import { handle, type ModelServer, newServer, recover, restored, versionOf } from "./model-server.ts";
import type { NoteEvent, Precondition, Sending } from "./note.ts";
import rules from "./save-rules.json";

type Step = {
  do: string;
  note?: string;
  path?: string;
  text?: string;
  base?: string;
  held?: string;
  as?: string;
  answer?: string;
};
type Held = { note: string; epoch: string; revision: number; path: string; text: string };

function answerOf(event: NoteEvent): string {
  return event.kind === "rejected" ? event.reason : event.kind;
}

class Cases {
  server: ModelServer = newServer();
  private backup: ModelServer | null = null;
  private readonly held = new Map<string, Held>();
  private mutations = 0;

  run(step: Step): string | undefined {
    const { note = "", path = "", text = "" } = step;
    switch (step.do) {
      case "hold": {
        const version = versionOf(this.server, note);
        if (version === null) throw new Error("the note exists");
        const { path: held, revision, sourceHash } = version;
        this.held.set(step.as!, { note, epoch: String(this.server.epoch), revision, path: held, text: sourceHash });
        return undefined;
      }
      case "backUp": {
        this.backup = structuredClone(this.server);
        return undefined;
      }
      case "restore": {
        this.server = restored(this.backup!, this.server.epoch + 1);
        return undefined;
      }
      case "recover":
      case "recoverDeleted": {
        const { note: noteId, epoch, revision, path: from, text: sourceHash } = this.held.get(step.held!)!;
        const live = step.do === "recover" ? { path: from, sourceHash } : null;
        const outcome = recover(this.server, noteId, { kind: "recover", epoch, revision, live });
        return typeof outcome === "string" ? outcome : outcome.kind;
      }
      default: {
        return answerOf(handle(this.server, note, this.request(step, path, text)));
      }
    }
  }

  private request(step: Step, path: string, sourceHash: string): Sending {
    this.mutations += 1;
    const mutationId = `m${this.mutations}`;
    if (step.do === "create") return { kind: "create", mutationId, path, sourceHash };
    const { revision, text } = this.held.get(step.base!)!;
    const precondition: Precondition = { baseRevision: revision, baseSourceHash: text, baseDiskHash: text };
    if (step.do === "save") return { kind: "save", mutationId, precondition, sourceHash };
    if (step.do === "rename") return { kind: "rename", mutationId, precondition, path };
    if (step.do === "delete") return { kind: "delete", mutationId, precondition };
    throw new Error(`there is no step ${step.do}`);
  }
}

/** `src/vault/epoch.rs` runs the same cases against the server. */
describe("the model of the server", () => {
  it.each(rules.cases)("answers as the server does: $name", ({ drafts, notes, steps }) => {
    const cases = new Cases();
    for (const step of steps as Step[]) expect([step, cases.run(step)]).toStrictEqual([step, step.answer]);
    const live = Object.values(cases.server.notes).filter((note) => !note.deleted);
    expect(Object.fromEntries(live.map((note) => [note.path, note.text]))).toStrictEqual(notes);
    expect([...cases.server.drafts]).toStrictEqual(drafts);
  });
});
