import { createCodeMirrorEditor, type EditorHandle } from "../editor/codemirror-adapter.ts";
import type { EditorConfig } from "../editor/tansu-extensions.ts";
import {
  clearDraftCheckpoint,
  clearTitleDraftCheckpoint,
  createWorkspaceId,
  DraftJournal,
  getDraftCheckpoint,
  getLocalDraftCheckpoint,
  getWorkspaceState,
  getOrCreateWorkspace,
  promoteLocalDraftCheckpoint,
  saveWorkspaceState,
  writeDraftCheckpoint,
  writeLocalDraftCheckpoint,
} from "./workspace-store.ts";
import type { WorkspaceWriteGate } from "./workspace-ownership.ts";
import type { ServerIdentity, WorkspaceId } from "./identity.ts";
import { enrollPasskey, loginWithPasskey } from "./passkeys.ts";
import { IndexedDbPhotoStore, type PhotoStore } from "./photo-store.ts";
import { convertImageToWebp } from "../editor/image-webp.ts";
import { forgettingFetch } from "../sync/known-vaults.ts";
import { createLocalApi } from "../sync/local-api.ts";
import { createV2ApiClient, type V2ApiClient } from "./v2-api.ts";

export type AppServices = {
  api: V2ApiClient;
  passkeys: {
    login: () => Promise<void>;
    enroll: (capability?: string) => Promise<void>;
    logout: () => Promise<void>;
  };
  editor: {
    createEditor: (container: HTMLElement, config?: EditorConfig) => EditorHandle;
  };
  workspace: {
    createWorkspaceId: () => WorkspaceId;
    createJournal: (onFailure: (error: unknown) => void, gate?: WorkspaceWriteGate) => DraftJournal;
    attachVisibilityFlush: (journal: DraftJournal) => () => void;
    getWorkspaceState: typeof getWorkspaceState;
    saveWorkspaceState: typeof saveWorkspaceState;
    getOrCreateWorkspace: typeof getOrCreateWorkspace;
    getDraftCheckpoint: typeof getDraftCheckpoint;
    getLocalDraftCheckpoint: typeof getLocalDraftCheckpoint;
    promoteLocalDraftCheckpoint: typeof promoteLocalDraftCheckpoint;
  };
  photos: {
    openStore: (identity: ServerIdentity) => PhotoStore;
    toWebp: (image: Blob, quality: number) => Promise<Blob>;
  };
  storage: {
    requestPersistent: () => Promise<boolean>;
  };
};

/** Enough to read a page of text, and small enough to upload over a slow connection before the server gives up on the request. */
const LONGEST_PHOTO_SIDE = 2_560;

function gateWrite<Args extends unknown[]>(
  gate: WorkspaceWriteGate | undefined,
  write: (...args: Args) => Promise<boolean>,
): (...args: Args) => Promise<boolean> {
  if (gate === undefined) return write;
  return (...args) => gate.run(() => write(...args), false);
}

const api = createLocalApi(createV2ApiClient({ fetch: forgettingFetch(globalThis.fetch.bind(globalThis)) }));

export const defaultServices: AppServices = {
  api,
  passkeys: {
    login: () => loginWithPasskey(api.auth),
    enroll: (capability) => enrollPasskey(api.auth, capability),
    logout: () => api.auth.logout(),
  },
  editor: { createEditor: createCodeMirrorEditor },
  workspace: {
    createWorkspaceId,
    createJournal: (onFailure, gate) => new DraftJournal(
      onFailure,
      200,
      gateWrite(gate, writeDraftCheckpoint),
      gateWrite(gate, clearDraftCheckpoint),
      gateWrite(gate, writeLocalDraftCheckpoint),
      gateWrite(gate, clearTitleDraftCheckpoint),
    ),
    attachVisibilityFlush: (journal) => journal.attachVisibilityFlush(document, window),
    getWorkspaceState,
    saveWorkspaceState,
    getOrCreateWorkspace,
    getDraftCheckpoint,
    getLocalDraftCheckpoint,
    promoteLocalDraftCheckpoint,
  },
  photos: {
    openStore: (identity) => new IndexedDbPhotoStore(identity),
    toWebp: (image, quality) => convertImageToWebp(image, quality, LONGEST_PHOTO_SIDE),
  },
  storage: {
    requestPersistent: async () => navigator.storage?.persist() ?? false,
  },
};
