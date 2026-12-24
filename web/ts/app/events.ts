import type { NoteId, RevisionEventId } from "../state.ts";
import type { FindMatch, OutlineHeading } from "../editor/source-navigation.js";
import type { V2SearchHit } from "../types.generated.ts";
import type { LocalDraftId, VaultId } from "./identity.ts";
import type { TabIdentity } from "./tab-identity.ts";

export type CommandId =
  | "create"
  | "save"
  | "rename"
  | "delete"
  | "pin"
  | "close"
  | "reopen"
  | "reading"
  | "focus"
  | "search"
  | "revisions"
  | "restore"
  | "settings"
  | "find"
  | "source";

export type CommandItem = {
  id: CommandId;
  label: string;
  shortcut?: string;
};

export type SettingsFormValue = {
  excludedFoldersText: string;
  autosaveDelayMs: number;
  undoStackMax: number;
  imageWebpQuality: number;
};

export type ViewEvent =
  | { type: "vault.switch"; vaultId: VaultId }
  | { type: "search.open" }
  | { type: "search.overlayInput"; query: string }
  | { type: "search.overlaySubmit" }
  | { type: "search.historySelect"; query: string }
  | { type: "search.hitOpen"; hit: V2SearchHit }
  | { type: "search.recentOpen"; noteId: NoteId }
  | { type: "search.recentMore" }
  | { type: "find.open" }
  | { type: "find.input"; query: string }
  | { type: "find.move"; direction: -1 | 1 }
  | { type: "find.close" }
  | { type: "find.select"; match: FindMatch }
  | { type: "outline.select"; heading: OutlineHeading }
  | { type: "auth.login" }
  | { type: "auth.enroll" }
  | { type: "auth.logout" }
  | { type: "auth.capability"; value: string }
  | { type: "storage.persist" }
  | { type: "command.open" }
  | { type: "command.filter"; query: string }
  | { type: "command.move"; delta: -1 | 1 }
  | { type: "command.run"; id: CommandId }
  | { type: "dialog.submit" }
  | { type: "settings.submit"; settings: SettingsFormValue }
  | { type: "overlay.close" }
  | { type: "context.close" }
  | { type: "context.open"; noteId: NoteId; x: number; y: number }
  | { type: "tab.activate"; tab: TabIdentity }
  | { type: "tab.close"; tab: TabIdentity }
  | { type: "note.open"; noteId: NoteId }
  | { type: "note.retry"; noteId: NoteId }
  | { type: "localDraft.open"; localDraftId: LocalDraftId }
  | { type: "note.delete"; noteId?: NoteId }
  | { type: "note.pin"; noteId?: NoteId }
  | { type: "reading.toggle" }
  | { type: "focus.toggle" }
  | { type: "theme.toggle" }
  | { type: "tags.suggest" }
  | { type: "tags.close" }
  | { type: "tags.apply"; tag: string }
  | { type: "revisions.open" }
  | { type: "revisions.select"; eventId: RevisionEventId }
  | { type: "revisions.branch" }
  | { type: "revisions.restore" }
  | { type: "conflict.view" }
  | { type: "conflict.merge" }
  | { type: "conflict.restore" }
  | { type: "draft.export" }
  | { type: "draft.recreate" }
  | { type: "render.request" }
  | { type: "workspace.requestOwnership" };
