import { commandItems, paletteEntries, paletteRawQuery, parsePaletteQuery } from "./app/commands.ts";
import type * as TagFeature from "./app/tag-feature.ts";
import { keyboardShortcutFor } from "./app/keyboard-shortcuts.ts";
import type { CommandId, SettingsFormValue, ViewEvent } from "./app/events.ts";
import { savedNoteIds, SearchHunting, type ShownNotes } from "./app/search-hunt.ts";
import { assetName, decodedPath, embeddedAssetNames } from "./app/asset-names.ts";
import { BackLevels } from "./app/back-levels.ts";
import { growFrom, shrinkInto } from "./app/recall-motion.ts";
import { PointerPress } from "./app/pointer-press.ts";
import { hasTouchKeyboard, RecallScreen, type Look } from "./app/recall.ts";
import { SourcesScreen } from "./app/sources.ts";
import { asideLabel, cornerLine, needsOf, type Trouble } from "./app/sources-report.ts";
import { followSidewaysDrags } from "./app/sideways-drag.ts";
import { applySettingsForm } from "./app/settings-policy.ts";
import { DocumentSession, defaultDocumentSessionServices, type DocumentSessionServices, type DocumentSessionState } from "./app/document-session.ts";
import { dirtySnapshot, DocumentControllers, type ControllerTask } from "./app/document-controller.ts";
import { JournalHandle } from "./app/journal-handle.ts";
import {
  acquireWorkspaceLock,
  listenForWorkspaceTransfer,
  OwnershipGate,
  requestWorkspaceTransfer,
  workspaceLockName,
  workspaceLocks,
} from "./app/workspace-ownership.ts";
import { LocalDraftSession } from "./app/local-draft-session.ts";
import { defaultServices, type AppServices } from "./app/services.ts";
import { localDraftId, noteId, serverInstanceId, vaultId, type DocumentIdentity, type LocalDraftId, type NoteId, type ServerIdentity, type WorkspaceId } from "./app/identity.ts";
import { sameTabIdentity, toTabKey, type TabIdentity } from "./app/tab-identity.ts";
import { logClientEvent } from "./dev-log.ts";
import { errorCode, errorPlace } from "./telemetry/error-code.ts";
import { measureFailure, measurePainted } from "./telemetry/measure.ts";
import { isRetryableV2Error, isUnreachable, V2ApiError, type V2VaultClient } from "./app/v2-api.ts";
import { titleFromSource } from "./app/note-title.ts";
import { createNotePreviewCache } from "./app/note-previews.ts";
import { PhotoQueue } from "./app/photo-queue.ts";
import type { EditorHandle, EditorSession, EditorSnapshot } from "./editor/codemirror-adapter.ts";
import type { EditorConfig } from "./editor/tansu-extensions.ts";
import { resolveWikiTarget } from "./editor/wiki-target.ts";
import { canonicalSourceHash } from "./source-hash.ts";
import {
  activeTab,
  createState,
  loadedDraft,
  nextTheme,
  normalizeMarkdownNewlines,
  parseTheme,
  tabById,
  tabFromDocument,
  tabFromMeta,
  tabFromWorkspace,
  tabIdentity,
  tabIsDirty,
  toNoteId,
  toRevisionEventId,
  workspaceTabFromTab,
  type SavedTab,
  type RecallState,
  type RevisionEventId,
  type State,
  type Tab,
} from "./state.ts";
import { disposeAppView, renderApp, renderAuthGate, renderCannotStart, renderLoading, renderNoVaultConfigured, syncNoteOutlineFade, updateAppView, updateStatusBar, updateSyncStatus, type ViewActions } from "./view.ts";
import type { HuntNote, V2BootstrapResponse, V2MutationOutcome, V2MutationResponse, V2NoteDocument, V2NoteMeta, V2RevisionDocument, V2RevisionMeta, V2SearchHit, V2SearchOverlay, V2ServerEvent, SourceList } from "./types.generated.ts";
import type { DraftJournalRecord, WorkspaceState } from "./app/workspace-store.ts";
import type { OutlineHeading } from "./editor/source-navigation.js";

const SESSION_SAVE_DELAY_MS = 250;
const EDITOR_CAPTURE_DELAY_MS = 150;
const SEARCH_DEBOUNCE_MS = 20;
const COMMAND_SEARCH_LIMIT = 20;
const ASSET_PREFETCH_CONCURRENCY = 4;
const ASSET_CACHE_LIMIT = 64;
const THEME_STORAGE_KEY = "tansu.theme.v1";

const LOOK_LOAD_WAIT_MS = 250;
const NOTE_SWIPE_PX = 70;
/** Changing the editor sooner resets the cursor that a tap is placing. */
const TAP_SETTLE_MS = 300;
const START_RETRY_MS = 5_000;

type TabCloseReason = "user" | "deleted" | "materialized" | "looked";

function waitForAnimationFrame(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let frame: number | undefined;
    const onAbort = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    frame = requestAnimationFrame(() => {
      frame = undefined;
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    if (signal.aborted) onAbort();
  });
}

function savedTheme(): State["theme"] {
  return parseTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
}

type VaultClient = ReturnType<AppServices["api"]["forVault"]>;
type ConflictOutcome = Extract<V2MutationOutcome, { state: "conflict" }>;
/** A conflict that sync found. Text typed since then is saved first when it builds on the note's own text. */
type FoundConflict = { outcome: ConflictOutcome; aside: string; step: "found" | "awaitingSave" | "shown" };
type MutationTarget = { identity: ServerIdentity; client: VaultClient; tab: SavedTab; session: DocumentSession };

export class TansuApp {
  private readonly state: State;
  private readonly workspaceId: WorkspaceId;
  private identity: ServerIdentity | null = null;
  private readonly journal: JournalHandle;
  private vaultClient: ReturnType<AppServices["api"]["forVault"]> | null = null;
  private editor: EditorHandle | null = null;
  private cachedEditorConfig: {
    generation: number;
    identity: ServerIdentity | null;
    client: ReturnType<AppServices["api"]["forVault"]> | null;
    assetScopeRevision: number;
    config: EditorConfig;
  } | null = null;
  private activeEditorKey: string | null = null;
  private activeOutlineHeadingFrom: number | null = null;
  private attachedEditor: { tab: Tab; session: EditorSession } | null = null;
  private readonly editorMount = document.createElement("div");
  private readonly documents = new DocumentControllers();
  private editorCaptureTimer: number | undefined;
  private readonly inFlightActions = new Set<Promise<unknown>>();
  private readonly pendingRenames = new Set<NoteId>();
  private readonly unresolvedConflicts = new Map<NoteId, FoundConflict>();
  /** Notes that took over the text of a deleted one, by the deleted note. */
  private readonly successors = new Map<string, V2NoteMeta>();
  private sourceList: SourceList | null = null;
  private startTimer: number | undefined;
  private readonly onNoteTitleCommit = (request: { title: string; intent: "rename" | "submit" }): Promise<boolean> => this.commitActiveNoteTitle(request);
  private readonly assetScope = new Map<string, string>();
  private assetScopeRevision = 0;
  private readonly globalEventCleanups: Array<() => void> = [];
  private assetTask: ControllerTask | null = null;
  private localAssetController: AbortController | null = null;
  private eventSubscription: { close: () => void } | null = null;
  private readonly draftPromotionTimers = new Map<LocalDraftId, number>();
  private workspaceTimer: number | undefined;
  private noticeTimer: number | undefined;
  private disposeTask: Promise<void> | null = null;
  private hunt: { client: VaultClient; hunting: SearchHunting } | null = null;
  /** When the last measured hunt began. One that goes on after its note was opened is not measured again. */
  private measuredHuntMs: number | null = null;
  private commandSearchStartedAtMs: number | null = null;
  private hasStarted = false;
  private readonly backLevels = new BackLevels(() => this.stepBack());
  private readonly pointerPress = new PointerPress();
  private readonly recallScreen = new RecallScreen({
    findClues: async (request, signal) => {
      const found = await this.openVaultClient().findClues(request, signal);
      await this.pointerPress.released();
      return found;
    },
    loadAsset: (name, signal) => this.openVaultClient().loadAsset(name, signal),
    look: (look) => this.runAsync(this.lookAt(look), "Open failed"),
    leave: () => this.backLevels.back(),
    openActions: () => {
      this.endRecall();
      this.dispatch({ type: "command.open" });
      this.dispatch({ type: "command.filter", query: paletteRawQuery("actions", "") });
    },
    onShown: (shown) => {
      this.recallShown = shown;
      if (this.vaultClient !== null) this.continueHunt(this.vaultClient, shown);
    },
    onStartOver: () => this.finishHunt(null),
    unsearchableNotes: () => this.state.boot?.searchStatus.unindexedOversizeNotes ?? 0,
    searchIsBehind: () => this.state.boot?.searchStatus.degraded === true,
    isOffline: () => this.state.syncStatus.offline,
    openSources: () => this.sourcesScreen.open(),
    onFailure: (error) => {
      if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
        this.runAsync(this.lockForAuthentication(), "Local recovery storage failed");
      } else logClientEvent("warn", "client.recall", { error: errorSummary(error) });
    },
  });
  private photos: PhotoQueue | null = null;
  private readonly sourcesScreen = new SourcesScreen({
    trouble: () => this.trouble(),
    photos: () => this.photos,
    addPhotos: (files) => this.withPhotos((photos) => photos.add(files), "Photos could not be added"),
    retryPhotos: () => this.withPhotos((photos) => photos.retryProblems(), "This browser could not read the photos"),
    leavePhotosOut: () => this.withPhotos((photos) => photos.dropProblems(), "This browser could not remove the photos"),
    refresh: () => this.refreshSources(),
    onPageOpened: () => {
      this.backLevels.push();
      this.root.append(this.sourcesScreen.element);
      this.recallScreen.element.inert = true;
    },
    goBack: () => this.backLevels.back(),
    openNote: (id) => {
      this.endRecall();
      this.runAsync(this.openNote(toNoteId(id)), "Open failed");
    },
  });
  private recallShown: ShownNotes | null = null;
  private look: Look | null = null;
  /** True until the reader moves the note, so that pictures loading above it do not push the passage away. */
  private keepsPassageInView = false;
  private isOpeningLook = false;
  private recallSteps: Promise<void> = Promise.resolve();
  private openingTouch: number | undefined;
  private touchedMain: HTMLElement | null = null;



  private revisionRequestToken = 0;
  private commandSearchSeq = 0;
  private commandSearchTimer: number | undefined;
  private commandSearchAbort: AbortController | null = null;
  private tagSuggestionAbort: AbortController | null = null;
  private tagFeature: typeof TagFeature | null = null;
  private readonly notePreviews = createNotePreviewCache(async (id) => {
    if (this.vaultClient === null) throw new Error("No vault is open");
    return (await this.vaultClient.notePreview(id)).preview;
  });
  private bootGeneration = 0;
  private readonly gate = new OwnershipGate();
  private hold: { release(): void } | null = null;
  private pendingHold: { release(): void } | null = null;
  private lockName: string | null = null;
  private pendingLockName: string | null = null;
  private pendingLockUnavailable = false;
  private transferring = false;
  private stopOwnershipSignal: (() => void) | null = null;
  private ownershipAbort = new AbortController();
  private sessionGeneration = 0;
  private transitioningVault = false;
  private noVaultConfigured = false;
  private disposed = false;
  private overlayReturn: {
    element: HTMLElement | null;
    tab: Tab | undefined;
    editorFocused: boolean;
    selection: { anchor: number; head: number } | null;
  } | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly services: AppServices = defaultServices,
  ) {
    this.state = createState(vaultId("boot"));
    this.state.theme = savedTheme();
    document.documentElement.dataset["theme"] = this.state.theme;
    this.workspaceId = this.services.workspace.createWorkspaceId();
    this.journal = new JournalHandle(
      this.services.workspace,
      (error) => this.notifyStorageFailure(error),
      this.gate,
    );
    this.editorMount.className = "editor-mount";
    this.editorMount.id = "editor-mount";
  }

  async boot(requestedVault?: string): Promise<void> {
    this.cancelTagSuggestions();
    const generation = ++this.bootGeneration;
    this.transitioningVault = true;
    this.state.imageUploads.clear();
    this.cancelCommandSearch();
    this.eventSubscription?.close();
    this.eventSubscription = null;
    this.cancelAutoSaves();
    if (this.workspaceTimer !== undefined) window.clearTimeout(this.workspaceTimer);
    this.workspaceTimer = undefined;
    this.configureActiveEditor(true);
    this.captureActiveEditor();
    let global: V2BootstrapResponse;
    try {
      global = await this.services.api.bootstrap();
    } catch (error) {
      if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
        await this.lockForAuthentication();
        return;
      }
      this.restoreCurrentVault(generation);
      throw error;
    }
    if (generation !== this.bootGeneration || this.disposed) return;
    const selectableVaults = global.vaults.filter((vault) => vault.error === null);
    const selected = selectableVaults.find((vault) => vault.vaultId === requestedVault) ??
      selectableVaults.find((vault) => vault.vaultId === this.state.vault) ?? selectableVaults[0];
    if (selected === undefined) {
      if (this.identity === null) {
        this.state.boot = null;
        this.noVaultConfigured = true;
        this.transitioningVault = false;
        this.render();
      }
      else {
        this.restoreCurrentVault(generation);
        this.notify("No vault is configured");
      }
      return;
    }
    this.noVaultConfigured = false;
    const nextIdentity: ServerIdentity = {
      serverInstanceId: serverInstanceId(global.serverInstanceId),
      vaultId: vaultId(selected.vaultId),
    };
    const nextClient = this.services.api.forVault(global.serverInstanceId, selected.vaultId);
    let vaultBootstrap: Awaited<ReturnType<typeof nextClient.bootstrap>>;
    let workspace: WorkspaceState;
    try {
      vaultBootstrap = await nextClient.bootstrap();
      if (generation !== this.bootGeneration || this.disposed) return;
      await this.drainInFlightActions();
      if (generation !== this.bootGeneration || this.disposed) return;
      if (this.identity !== null) {
        try {
          await this.flushOutgoingWorkspace(this.identity);
        } catch (error) {
          this.restoreCurrentVault(generation);
          this.notifyStorageFailure(error);
          return;
        }
        if (generation !== this.bootGeneration || this.disposed) return;
      }
      const owned = await this.prepareWorkspaceOwnership(nextIdentity, generation);
      if (generation !== this.bootGeneration || this.disposed) {
        this.abandonPendingOwnership();
        return;
      }
      const current = this.identity;
      const sameVault = current !== null &&
        current.serverInstanceId === nextIdentity.serverInstanceId &&
        current.vaultId === nextIdentity.vaultId;
      if (sameVault && this.gate.accepts && owned) workspace = this.workspaceSnapshot(current);
      else if (owned) workspace = await this.services.workspace.getOrCreateWorkspace(nextIdentity, this.workspaceId);
      else {
        workspace = await this.services.workspace.getWorkspaceState(nextIdentity, this.workspaceId) ??
          blankWorkspace(nextIdentity, this.workspaceId);
      }
    } catch (error) {
      this.abandonPendingOwnership();
      this.restoreCurrentVault(generation);
      throw error;
    }
    if (generation !== this.bootGeneration || this.disposed) {
      this.abandonPendingOwnership();
      return;
    }
    await this.commitWorkspaceOwnership(generation);
    if (generation !== this.bootGeneration || this.disposed) return;
    this.clearAssetScope();
    for (const tab of this.state.tabs) if (tab.kind === "saved") tab.session?.close();
    this.documents.disposeAll();
    this.state.vault = nextIdentity.vaultId;
    this.state.serverInstanceId = global.serverInstanceId;
    this.identity = nextIdentity;
    this.vaultClient = nextClient;
    this.notePreviews.clear();
    this.unresolvedConflicts.clear();
    this.successors.clear();
    this.sourceList = null;
    this.state.startProblem = null;
    this.state.boot = { ...vaultBootstrap, serverInstanceId: global.serverInstanceId, vaults: global.vaults };
    this.state.authRequired = false;
    this.state.notes = new Map(vaultBootstrap.notes.map((meta) => [meta.noteId, meta]));
    this.endRecall();
    this.adoptWorkspace(workspace);
    this.transitioningVault = false;
    this.scheduleWorkspaceSave();
    this.connectEvents(generation);
    this.openPhotos(nextIdentity, nextClient);
    this.render();
    const active = activeTab(this.state);
    if (active !== undefined) await this.ensureTabLoaded(active);
    else this.showHome();
  }

  /** Opens the app, and keeps trying while the server or the browser refuses. */
  async start(): Promise<void> {
    window.clearTimeout(this.startTimer);
    if (this.state.startProblem !== null) {
      if (this.state.startProblem.trying) return;
      this.state.startProblem = { ...this.state.startProblem, trying: true };
      this.render();
    }
    try {
      await this.boot();
      this.measureStart();
    } catch (error) {
      logClientEvent("error", "client.error", { error: errorSummary(error), message: "Load failed" });
      if (this.disposed) return;
      if (this.state.startProblem === null) measureFailure("web.start", errorCode(error), performance.now());
      if (this.state.boot !== null) {
        this.notify("Load failed");
        return;
      }
      this.state.startProblem = {
        reason: isRetryableV2Error(error) ? null : error instanceof Error ? error.message : String(error),
        trying: false,
      };
      this.render();
      this.startTimer = window.setTimeout(() => void this.start(), START_RETRY_MS);
    }
  }

  private measureStart(): void {
    if (this.hasStarted || this.state.boot === null) return;
    this.hasStarted = true;
    measurePainted(navigator.onLine ? "web.start" : "web.start.offline", 0, {
      notes: this.state.notes.size,
      worker: navigator.serviceWorker?.controller ? 1 : 0,
    });
  }

  private async flushOutgoingWorkspace(identity: ServerIdentity): Promise<void> {
    if (!this.gate.accepts) return;
    for (;;) {
      this.captureActiveEditor();
      if (this.workspaceTimer !== undefined) window.clearTimeout(this.workspaceTimer);
      this.workspaceTimer = undefined;
      await Promise.all([
        this.trackAction(this.writeWorkspaceState(this.workspaceSnapshot(identity))),
        this.journal.flushAll(),
      ]);
      if (this.workspaceTimer === undefined) return;
    }
  }

  private async prepareWorkspaceOwnership(identity: ServerIdentity, generation: number): Promise<boolean> {
    const name = workspaceLockName(identity, this.workspaceId);
    if (this.lockName === name && this.hold !== null && this.gate.accepts) return true;
    if (this.lockName === name && this.hold === null && !this.state.workspaceLockUnavailable) return false;
    const locks = workspaceLocks();
    this.abandonPendingOwnership();
    this.pendingLockName = name;
    if (locks === null) {
      this.pendingLockUnavailable = true;
      return false;
    }
    try {
      const acquired = await acquireWorkspaceLock(locks, name, { ifAvailable: true });
      if (this.disposed || generation !== this.bootGeneration) {
        acquired?.release();
        this.pendingLockName = null;
        return false;
      }
      this.pendingHold = acquired;
      this.pendingLockUnavailable = false;
      return acquired !== null;
    } catch (error) {
      if (this.disposed || generation !== this.bootGeneration) {
        this.pendingLockName = null;
        return false;
      }
      this.pendingHold = null;
      this.pendingLockUnavailable = true;
      logClientEvent("warn", "client.storage", { error: errorSummary(error) });
      return false;
    }
  }

  private abandonPendingOwnership(): void {
    this.pendingHold?.release();
    this.pendingHold = null;
    this.pendingLockName = null;
    this.pendingLockUnavailable = false;
  }

  private async commitWorkspaceOwnership(generation: number): Promise<void> {
    if (this.pendingLockName === null) return;
    const name = this.pendingLockName;
    const acquired = this.pendingHold;
    const unavailable = this.pendingLockUnavailable;
    this.pendingLockName = null;
    this.pendingHold = null;
    this.pendingLockUnavailable = false;
    if (this.disposed || generation !== this.bootGeneration) {
      acquired?.release();
      return;
    }
    if (this.lockName !== null && this.lockName !== name) {
      this.gate.close();
      await this.gate.drain();
      this.hold?.release();
      this.hold = null;
      this.stopOwnershipSignal?.();
      this.stopOwnershipSignal = null;
      this.stopWaitingForOwnership();
    }
    if (this.disposed || generation !== this.bootGeneration) {
      acquired?.release();
      return;
    }
    this.lockName = name;
    this.hold = acquired;
    if (acquired !== null) {
      this.gate.allow();
      this.state.workspaceOwned = true;
      this.state.workspaceLockUnavailable = false;
      this.watchTransfer(name);
      return;
    }
    this.gate.close();
    this.state.workspaceOwned = false;
    this.state.workspaceLockUnavailable = unavailable;
    if (!unavailable) {
      this.watchTransfer(name);
      void this.waitForOwnership(name, generation);
    }
  }

  private stopWaitingForOwnership(): void {
    this.ownershipAbort.abort();
    this.ownershipAbort = new AbortController();
  }

  private watchTransfer(name: string): void {
    this.stopOwnershipSignal?.();
    let requested = false;
    this.stopOwnershipSignal = listenForWorkspaceTransfer(name, () => {
      if (requested) return;
      requested = true;
      queueMicrotask(() => {
        requested = false;
        void this.transferWorkspace();
      });
    });
  }

  private async waitForOwnership(name: string, generation: number): Promise<void> {
    const locks = workspaceLocks();
    const signal = this.ownershipAbort.signal;
    if (locks === null) return;
    try {
      const acquired = await acquireWorkspaceLock(locks, name, { ifAvailable: false, signal });
      if (acquired === null || this.disposed || signal.aborted || generation !== this.bootGeneration ||
        this.lockName !== name || this.hold !== null) {
        acquired?.release();
        return;
      }
      this.hold = acquired;
      this.gate.allow();
      this.state.workspaceOwned = true;
      this.state.workspaceLockUnavailable = false;
      this.watchTransfer(name);
      await this.reloadOwnedWorkspace(generation);
    } catch (error) {
      if (this.disposed || signal.aborted) return;
      this.notifyStorageFailure(error);
    }
  }

  private async reloadOwnedWorkspace(generation: number): Promise<void> {
    if (this.identity === null || !this.gate.accepts) return;
    const workspace = await this.services.workspace.getOrCreateWorkspace(this.identity, this.workspaceId);
    if (this.disposed || generation !== this.bootGeneration || !this.gate.accepts) return;
    this.cancelAutoSaves();
    for (const tab of this.state.tabs) if (tab.kind === "saved") tab.session?.close();
    this.documents.disposeAll();
    this.editor?.detachSession();
    this.attachedEditor = null;
    this.activeEditorKey = null;
    this.adoptWorkspace(workspace);
    this.render();
    const active = activeTab(this.state);
    if (active !== undefined) await this.ensureTabLoaded(active);
    if (this.disposed || generation !== this.bootGeneration) return;
    this.render();
  }

  private adoptWorkspace(workspace: WorkspaceState): void {
    this.state.pinned = new Set(workspace.pinnedNoteIds.filter((id) => this.state.notes.has(id)));
    this.state.recent = workspace.recentNoteIds.filter((id) => this.state.notes.has(id));
    this.state.tabs = workspace.tabs.map(tabFromWorkspace);
    this.state.closedTabs = workspace.closedTabs;
    const restoredActive = workspace.activeTab;
    this.state.activeTab = restoredActive !== null && this.state.tabs.some((tab) =>
        sameTabIdentity(tabIdentity(tab), identityOfWorkspaceIdentity(restoredActive))
      )
      ? identityOfWorkspaceIdentity(restoredActive)
      : this.state.tabs[0] === undefined ? null : tabIdentity(this.state.tabs[0]);
    if (this.state.activeTab === null && this.state.notes.size === 1) {
      const onlyNote = this.state.notes.values().next().value;
      if (onlyNote !== undefined) {
        const tab = tabFromMeta(onlyNote);
        this.state.tabs.push(tab);
        this.state.activeTab = tabIdentity(tab);
      }
    }
  }

  private async transferWorkspace(): Promise<void> {
    if (!this.gate.accepts || this.transferring || this.identity === null || this.hold === null || this.lockName === null) return;
    this.transferring = true;
    const name = this.lockName;
    const generation = this.bootGeneration;
    try {
      await this.flushOutgoingWorkspace(this.identity);
    } catch (error) {
      this.transferring = false;
      this.notifyStorageFailure(error);
      this.notify("Could not hand off editing because recovery storage failed. Export the draft before trying again.");
      return;
    }
    if (this.disposed || generation !== this.bootGeneration || !this.gate.accepts || this.hold === null || this.lockName !== name) {
      this.transferring = false;
      return;
    }
    for (const timer of this.draftPromotionTimers.values()) window.clearTimeout(timer);
    this.draftPromotionTimers.clear();
    this.gate.close();
    await this.gate.drain();
    const released = this.hold;
    this.hold = null;
    this.state.workspaceOwned = false;
    this.transferring = false;
    released.release();
    this.render();
    void this.waitForOwnership(name, generation);
  }

  private acceptsWorkspaceEdits(): boolean {
    if (this.state.workspaceOwned) return true;
    this.notify(this.state.workspaceLockUnavailable
      ? "This browser cannot keep one editing window for this workspace."
      : "Another window is editing this workspace");
    return false;
  }

  private async drainInFlightActions(): Promise<void> {
    for (;;) {
      const actions = [...this.inFlightActions];
      if (actions.length > 0) await Promise.allSettled(actions);
      await this.documents.settled();
      if (this.inFlightActions.size === 0 && !this.documents.hasPendingMutations()) return;
    }
  }

  private trackAction<T>(action: Promise<T>): Promise<T> {
    const tracked = action.finally(() => this.inFlightActions.delete(tracked));
    this.inFlightActions.add(tracked);
    return tracked;
  }

  private cancelAutoSaves(): void {
    this.documents.cancelAutoSaves();
  }

  private restoreCurrentVault(generation: number): void {
    if (generation !== this.bootGeneration || this.disposed) return;
    this.transitioningVault = false;
    if (this.identity !== null) this.connectEvents(generation);
    this.render();
    for (const tab of this.state.tabs) {
      if (tab.kind === "saved" && tabIsDirty(tab)) this.scheduleAutoSave(tab);
    }
    const active = activeTab(this.state);
    const source = active === undefined ? null : loadedDraft(active);
    if (active !== undefined && source !== null) void this.prefetchAssets(active, source);
  }

  bindGlobalEvents(): void {
    if (this.globalEventCleanups.length > 0) return;
    const onBeforeUnload = () => {
      this.captureActiveEditor();
      this.persistWorkspace();
      void this.journal.flushAll();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (this.transitioningVault || this.state.authRequired || this.state.boot === null) return;
      if (event.key === "Escape" && this.hasOverlay()) {
        event.preventDefault();
        this.runAsync(this.closeOverlays(), "Local recovery storage failed");
        return;
      }
      const recallStep = this.state.recall?.step;
      const isHome = recallStep === "choosing" && this.state.activeTab === null;
      if (event.key === "Escape" && this.sourcesScreen.isOpen) {
        event.preventDefault();
        this.backLevels.back();
        return;
      }
      if (event.key === "Escape" && isHome && this.recallScreen.clear()) {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape" && !isHome && (recallStep === "choosing" || recallStep === "looking")) {
        event.preventDefault();
        this.backLevels.back();
        return;
      }
      if (event.key === "Escape" && this.state.focusMode) {
        event.preventDefault();
        this.toggleFocusMode();
        return;
      }
      const shortcut = keyboardShortcutFor(event);
      if (shortcut === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      if (recallStep === "choosing" && shortcut.action !== "help.open") {
        if (shortcut.action === "search") {
          this.backLevels.forget(this.sourcesScreen.close());
          this.render();
          return;
        }
        this.endRecall();
        this.render();
      } else if (recallStep === "looking") this.openLookedNote();
      if (shortcut.action === "command.open") {
        this.dispatch({ type: "command.open" });
      } else if (shortcut.action === "help.open") {
        event.preventDefault();
        this.state.activeOverlay = "help";
        this.render();
      } else if (shortcut.action === "search") {
        this.dispatch({ type: "search.open" });
      } else if (shortcut.action === "find") {
        this.dispatch({ type: "find.open" });
      } else {
        this.executeCommand(shortcut.action);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (this.state.contextMenu !== null && event.target instanceof HTMLElement &&
        event.target.closest(".context-menu") === null) {
        this.state.contextMenu = null;
        this.render();
      }
    };
    const onWikiLinkClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
      const target = event.target.closest<HTMLElement>("[data-wiki-link-target]")?.dataset["wikiLinkTarget"];
      if (!target) return;
      const resolution = resolveWikiTarget(target, activeTab(this.state)?.path ?? "", this.wikiNotes());
      if (resolution.kind === "ambiguous") this.notify(`Link "${target}" matches more than one note`);
      else if (resolution.kind !== "resolved") this.notify(`No note found for link "${target}"`);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
      const target = event.target;
      if (!(target instanceof Node) || this.editorMount.contains(target)) return;
      let current = target instanceof Element ? target : target.parentElement;
      while (current !== null && current !== this.root) {
        if (current instanceof HTMLElement && ["auto", "scroll"].includes(getComputedStyle(current).overflowY)) {
          const maxScrollTop = current.scrollHeight - current.clientHeight;
          const canScroll = event.deltaY < 0 ? current.scrollTop > 0 : current.scrollTop < maxScrollTop;
          if (maxScrollTop > 0 && canScroll) return;
        }
        current = current.parentElement;
      }
      if (this.root.querySelector(".overlay-backdrop") !== null) {
        event.preventDefault();
        return;
      }
      if (this.editor?.scrollByWheel(event)) event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("click", onClick);
    this.root.addEventListener("wheel", onWheel, { passive: false });
    this.editorMount.addEventListener("click", onWikiLinkClick, true);
    const onOnline = () => {
      if (this.state.startProblem !== null) void this.start();
    };
    window.addEventListener("online", onOnline);
    const onImageLoad = () => this.showPassage();
    this.editorMount.addEventListener("load", onImageLoad, true);
    this.globalEventCleanups.push(
      this.backLevels.listen(),
      this.pointerPress.listen(),
      () => this.editorMount.removeEventListener("load", onImageLoad, true),
      () => window.removeEventListener("online", onOnline),
      () => window.removeEventListener("beforeunload", onBeforeUnload),
      () => window.removeEventListener("keydown", onKeyDown, true),
      () => window.removeEventListener("click", onClick),
      () => this.root.removeEventListener("wheel", onWheel),
      () => this.editorMount.removeEventListener("click", onWikiLinkClick, true),
    );
  }

  dispose(): Promise<void> {
    if (this.disposeTask !== null) return this.disposeTask;
    this.disposed = true;
    this.cancelTagSuggestions();
    for (const timer of this.draftPromotionTimers.values()) window.clearTimeout(timer);
    this.draftPromotionTimers.clear();
    this.cancelCommandSearch();
    this.transitioningVault = false;
    ++this.bootGeneration;
    for (const cleanup of this.globalEventCleanups.splice(0)) cleanup();
    window.clearTimeout(this.startTimer);
    this.sourcesScreen.close();
    this.closePhotos();
    this.recallScreen.close();
    this.captureActiveEditor();
    this.eventSubscription?.close();
    this.eventSubscription = null;
    this.clearAssetScope();
    this.documents.disposeAll();
    for (const tab of this.state.tabs) if (tab.kind === "saved") tab.session?.close();
    this.editor?.dispose();
    this.editor = null;
    this.activeEditorKey = null;
    this.attachedEditor = null;
    if (this.workspaceTimer !== undefined) window.clearTimeout(this.workspaceTimer);
    this.workspaceTimer = undefined;
    if (this.noticeTimer !== undefined) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    disposeAppView(this.root);
    this.root.replaceChildren();
    this.disposeTask = this.finishDispose();
    return this.disposeTask;
  }

  private async finishDispose(): Promise<void> {
    try {
      await this.journal.dispose();
    } finally {
      this.gate.close();
      await this.gate.drain();
      this.stopWaitingForOwnership();
      this.hold?.release();
      this.hold = null;
      this.abandonPendingOwnership();
      this.stopOwnershipSignal?.();
      this.stopOwnershipSignal = null;
    }
  }

  private connectEvents(generation: number): void {
    this.eventSubscription?.close();
    if (this.vaultClient === null) return;
    const client = this.vaultClient;
    const identity = this.identity;
    if (identity === null) return;
    this.eventSubscription = this.vaultClient.connectEvents(0, {
      onEvent: (event) => {
        if (generation !== this.bootGeneration || this.transitioningVault || !this.isCurrentVault(identity, client)) return;
        const task = this.trackAction(this.applyServerEvent(event));
        void task.catch((error) => logClientEvent("warn", "client.events", { error: errorSummary(error) }));
      },
      onResync: async (snapshot) => {
        if (generation !== this.bootGeneration || this.transitioningVault || !this.isCurrentVault(identity, client)) return;
        this.cancelTagSuggestions();
        await this.trackAction((async () => {
          if (generation !== this.bootGeneration || this.transitioningVault || !this.isCurrentVault(identity, client)) return;
          this.state.boot = {
            ...snapshot.bootstrap,
            serverInstanceId: identity.serverInstanceId,
            vaults: this.state.boot?.vaults ?? [],
          };
          this.state.notes = new Map(snapshot.notes.map((meta) => [meta.noteId, meta]));
          for (const tab of this.state.tabs) {
            if (tab.kind === "saved") await this.reconcileTab(tab);
          }
          if (generation === this.bootGeneration && this.isCurrentVault(identity, client)) {
            this.render();
          }
        })());
      },
      onError: (error) => {
        if (generation !== this.bootGeneration || !this.isCurrentVault(identity, client)) return;
        if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
          this.runAsync(this.lockForAuthentication(), "Local recovery storage failed", false);
          return;
        }
        logClientEvent("warn", "client.events", { error: errorSummary(error) });
      },
      onConflict: (outcome, aside) => {
        if (generation !== this.bootGeneration || !this.isCurrentVault(identity, client)) return;
        const id = toNoteId(outcome.current.meta.noteId);
        this.unresolvedConflicts.set(id, { outcome, aside, step: "found" });
        const tab = tabById(this.state, id);
        if (tab === undefined) this.notify(`"${outcome.current.meta.title}" has two versions`);
        else this.showUnresolvedConflict(tab);
      },
      onProblem: (note, problem) => {
        if (generation !== this.bootGeneration || !this.isCurrentVault(identity, client)) return;
        logClientEvent("warn", "client.sync", { problem });
        this.notify(`The server refused the change to "${note.title}": ${problem.replaceAll("_", " ")}`);
      },
      onContinued: (deletedNoteId, successor) => {
        if (generation !== this.bootGeneration || !this.isCurrentVault(identity, client)) return;
        this.state.notes.set(successor.noteId, successor);
        this.successors.set(deletedNoteId, successor);
      },
      onSyncStatus: (status) => {
        if (generation !== this.bootGeneration || !this.isCurrentVault(identity, client)) return;
        this.state.syncStatus = status;
        this.recallScreen.showConnection();
        const notice = this.root.querySelector(".sync-status");
        if (notice instanceof HTMLElement) updateSyncStatus(notice, this.state);
      },
      onRestart: () => {
        if (generation !== this.bootGeneration || !this.isCurrentVault(identity, client)) return;
        this.runAsync(this.boot(identity.vaultId), "Load failed", false);
      },
    });
  }

  /** A conflict that sync found has no save waiting for it, so the tab learns of it here. */
  private showUnresolvedConflict(tab: SavedTab): void {
    const found = this.unresolvedConflicts.get(tab.noteId);
    const { session } = tab;
    if (found === undefined || session === null) return;
    this.captureActiveEditor();
    const { state } = session;
    const isUnsaved = state.status === "dirty" || state.status === "saving";
    if (isUnsaved && state.base.sourceHash === found.outcome.current.meta.sourceHash) {
      found.step = "awaitingSave";
      return;
    }
    const current = found.step === "awaitingSave" && tab.doc !== null ? tab.doc : found.outcome.current;
    if (this.adoptConflict(tab, session, { ...found.outcome, current }, found.aside)) found.step = "shown";
    this.render();
  }

  private adoptConflict(tab: SavedTab, session: DocumentSession, outcome: ConflictOutcome, aside: string): boolean {
    if (session.state.status === "clean" && tab.editorSession !== null &&
      this.editor?.reloadIfClean(tab.editorSession, aside).kind === "dirty") return false;
    if (session.reconcileMutationConflict(outcome, aside) !== "conflict") return false;
    tab.doc = outcome.current;
    tab.conflict = true;
    this.state.notes.set(tab.noteId, outcome.current.meta);
    return true;
  }

  /** Puts both versions of the lines that disagree into the open note. */
  private showVersions(): void {
    const tab = activeTab(this.state);
    const state = tab?.kind === "saved" ? tab.session?.state : undefined;
    if (state?.status !== "conflict" || this.editor === null || this.attachedEditor?.tab !== tab) return;
    const open = this.editor.showVersions({
      inNote: normalizeMarkdownNewlines(state.canonical.content),
      asideLabel: asideLabel(state.conflictDraft.createdAtMs, Date.now()),
    });
    if (open === 0 && this.state.workspaceOwned) this.runAsync(this.saveConflictMerge(), "Save failed");
  }

  private async applyServerEvent(event: V2ServerEvent): Promise<void> {
    if (event.update.kind === "noteChanged" || event.update.kind === "vaultChanged" || event.update.kind === "noteDeleted") {
      this.cancelTagSuggestions();
    }
    if (event.update.kind === "noteChanged") {
      this.state.notes.set(event.update.note.noteId, event.update.note);
      const tab = tabById(this.state, event.update.note.noteId);
      if (tab !== undefined) await this.reconcileTab(tab);
    } else if (event.update.kind === "vaultChanged") {
      for (const meta of event.update.notes) {
        this.state.notes.set(meta.noteId, meta);
        const tab = tabById(this.state, meta.noteId);
        if (tab !== undefined) await this.reconcileTab(tab);
      }
    } else if (event.update.kind === "noteDeleted") {
      const deletedNoteId = event.update.noteId;
      const tab = tabById(this.state, deletedNoteId);
      if (tab !== undefined && this.state.notes.has(deletedNoteId) && !await this.savedBeforeClosing(tab)) {
        this.notify(`"${tab.title}" was deleted, but its tab has text that was not saved`);
        return;
      }
      const successor = this.successors.get(deletedNoteId);
      this.successors.delete(deletedNoteId);
      if (tab !== undefined && successor !== undefined) await this.continueIn(successor, tab);
      this.state.notes.delete(deletedNoteId);
      this.state.continuedNotes.delete(deletedNoteId);
      this.unresolvedConflicts.delete(toNoteId(deletedNoteId));
      this.state.recent = this.state.recent.filter((item) => item !== deletedNoteId);
      await this.closeTab({ kind: "saved", noteId: toNoteId(deletedNoteId) }, "deleted");
    } else if (event.update.kind === "searchChanged" && this.state.boot !== null) {
      this.state.boot.searchStatus = { ...this.state.boot.searchStatus, dirty: event.update.dirty, degraded: event.update.degraded };
    }
    if (event.update.kind !== "searchChanged") this.notePreviews.clear();
    this.render();
  }

  /** Saving over a deleted note makes a new note, so text typed during the deletion survives it. */
  private async savedBeforeClosing(tab: SavedTab): Promise<boolean> {
    this.captureActiveEditor();
    if (tab.session !== null && tabIsDirty(tab)) await tab.session.save();
    return !tabIsDirty(tab);
  }

  /** Opens the new note in place of the tab whose note was deleted, with the cursor where it was. */
  private async continueIn(successor: V2NoteMeta, tab: SavedTab): Promise<void> {
    this.state.continuedNotes.add(successor.noteId);
    if (activeTab(this.state) !== tab) {
      if (tabById(this.state, successor.noteId) === undefined) this.state.tabs.push(tabFromMeta(successor));
      return;
    }
    const isTyping = this.editorMount.contains(document.activeElement);
    const { selection } = tab;
    await this.openNote(toNoteId(successor.noteId));
    if (selection !== null) this.editor?.revealSelection(selection);
    if (isTyping) this.editor?.focus();
  }

  private async reconcileTab(tab: SavedTab): Promise<void> {
    const session = tab.session;
    if (session === null || this.vaultClient === null) return;
    const client = this.vaultClient;
    const note = this.state.notes.get(tab.noteId);
    if (note === undefined) return;
    if (tab.doc?.meta.revision === note.revision && tab.doc.meta.sourceHash === note.sourceHash &&
      tab.doc.meta.diskHash === note.diskHash) return;
    const task = this.documents.for(tab.noteId).beginTask(session);
    try {
      const document = await client.openNote(tab.noteId, task.signal);
      let materialization: Promise<void> | null = null;
      task.deliver(() => {
        this.captureActiveEditor();
        const before = session.state;
        const result = session.reconcile(document);
        tab.doc = document;
        const sessionState = session.state;
        if (!this.pendingRenames.has(tab.noteId) && "titleDraft" in sessionState && sessionState.titleDraft !== null) {
          tab.title = sessionState.titleDraft;
        }
        tab.path = document.meta.path;
        if (result === "reloaded" && this.activeEditorKey === tab.key && tab.editorSession !== null) {
          this.editor?.reloadIfClean(tab.editorSession, document.content);
        }
        if (before.status === "saving" && before.phase === "pendingMaterialization") {
          materialization = this.documents.for(tab.noteId).track(session.resolvePendingMaterialization(document.meta));
        }
      });
      if (materialization !== null) await materialization;
    } catch (error) {
      if (task.signal.aborted) return;
      const state = session.state;
      const stillMaterializing = error instanceof V2ApiError && error.kind?.code === "pending_materialization" &&
        state.status === "saving" && state.phase === "pendingMaterialization";
      if (!stillMaterializing) throw error;
    } finally {
      task.finish();
    }
  }

  loadNotePreview(id: string): Promise<string> {
    return this.notePreviews.load(id);
  }

  private render(): void {
    if (this.disposed) return;
    const recall = this.state.recall;
    if (recall !== null && (this.state.authRequired || this.state.boot === null ||
      recall.step !== "choosing" && !sameTabIdentity(recall.tab, this.state.activeTab))) this.endRecall();
    const recallStep = this.state.recall?.step;
    if (this.state.activeOverlay !== "command" &&
      recallStep !== "choosing" && recallStep !== "looking") this.finishHunt(null);
    this.recallScreen.element.inert = recallStep !== "choosing" || this.sourcesScreen.isOpen;
    this.showNeeds();
    this.captureActiveEditor();
    const suggestions = this.state.tagSuggestions;
    const current = activeTab(this.state);
    if (suggestions !== null && (current?.key !== suggestions.tabKey ||
      loadedDraft(current) !== suggestions.source || this.state.readingMode || this.state.authRequired)) this.cancelTagSuggestions();
    const view = this.state.authRequired
      ? [renderAuthGate(this.state, this.viewActions())]
      : this.noVaultConfigured ? [renderNoVaultConfigured()]
      : this.state.boot === null
      ? [this.state.startProblem === null ? renderLoading() : renderCannotStart(this.state.startProblem, this.viewActions())]
      : renderApp(this.state, this.viewActions());
    if (this.state.authRequired) {
      this.editor?.detachSession();
      this.activeEditorKey = null;
      this.attachedEditor = null;
      this.editorMount.hidden = true;
      this.editorMount.inert = true;
    }
    const placeholder = view.flatMap((node) => [...node.querySelectorAll<HTMLElement>("#editor-mount")])[0] ??
      view.find((node) => node.id === "editor-mount");
    if (placeholder !== undefined && placeholder !== null && this.state.boot !== null && !this.editorMount.isConnected) {
      placeholder.replaceWith(this.editorMount);
    }
    updateAppView(this.root, view);
    this.watchMainTouches();
    syncNoteOutlineFade(this.root);
    if (this.state.boot !== null && !this.state.authRequired) {
      this.ensureEditor();
      if (this.attachActiveEditor()) {
        this.render();
        return;
      }
      this.scheduleWorkspaceSave();
      this.showVersions();
    }
  }

  private renderStatusOnly(): void {
    const status = this.root.querySelector(".statusbar");
    if (status instanceof HTMLElement) updateStatusBar(status, this.state);
  }

  private ensureEditor(): void {
    const tab = activeTab(this.state);
    if (this.editor !== null || !this.editorMount.isConnected || tab === undefined || loadedDraft(tab) === null) return;
    this.editor = this.services.editor.createEditor(this.editorMount, this.editorConfig());
  }

  private wikiNotes() {
    return [...this.state.notes.values()].map((note) => ({ noteId: note.noteId, title: note.title, path: note.path }));
  }

  private editorConfig(): EditorConfig {
    const generation = this.bootGeneration;
    const serverIdentity = this.identity;
    const client = this.vaultClient;
    const cached = this.cachedEditorConfig;
    const sameVault = cached !== null && cached.generation === generation && cached.identity === serverIdentity && cached.client === client;
    if (sameVault && cached !== null && cached.assetScopeRevision === this.assetScopeRevision) {
      return this.editorConfigForActiveNote(cached.config);
    }
    const resolveAssetUrl = (name: string) => this.resolveAssetUrl(name);
    if (sameVault && cached !== null) {
      const config = this.editorConfigForActiveNote({ ...cached.config, resolveAssetUrl });
      this.cachedEditorConfig = { generation, identity: serverIdentity, client, assetScopeRevision: this.assetScopeRevision, config };
      return config;
    }
    const currentVault = () => serverIdentity !== null && client !== null && this.isCurrentVault(serverIdentity, client);
    const config: EditorConfig = {
      wikiLinks: true,
      resolveAssetUrl,
      ...this.editorSettings(),
      noteTitle: activeTab(this.state)?.title ?? "",
      onNoteTitleCommit: this.onNoteTitleCommit,
      currentNotePath: () => activeTab(this.state)?.path ?? "",
      wikiNotes: () => this.wikiNotes(),
      onWikiNoteOpen: (id) => {
        if (generation === this.bootGeneration && !this.transitioningVault && currentVault()) {
          this.openLookedNote();
          this.runAsync(this.openNote(toNoteId(id)), "Open failed");
        }
      },
      loadNotePreview: (id) => this.loadNotePreview(id),
      onLinkOpen: (url) => window.open(url, "_blank", "noopener,noreferrer"),
      onActiveHeadingChange: (heading) => {
        if (generation !== this.bootGeneration || this.transitioningVault || !currentVault()) return;
        this.updateActiveOutlineHeading(heading);
      },
      uploadPastedImage: async ({ image, signal }) => {
        if (generation !== this.bootGeneration || this.transitioningVault || !this.state.workspaceOwned || client === null ||
          serverIdentity === null || !this.isCurrentVault(serverIdentity, client)) {
          throw new DOMException("Image upload was canceled because the vault changed", "AbortError");
        }
        const response = await client.uploadImage(mutationId(), image, signal);
        return { name: response.name, markdown: response.markdown };
      },
      onImagePasteStateChange: (paste) => {
        if (generation !== this.bootGeneration || this.transitioningVault || !currentVault()) return;
        if (paste.status === "uploading") {
          this.state.imageUploads.add(paste.uploadId);
          this.render();
          return;
        }
        this.state.imageUploads.delete(paste.uploadId);
        if (paste.status === "failed") {
          this.notify(`Image upload failed: ${paste.message}`);
        } else if (paste.status === "stale") {
          this.notify("Image was not inserted because its note changed.");
        } else {
          this.render();
        }
      },
      onSave: () => {
        if (generation === this.bootGeneration && !this.transitioningVault && currentVault()) {
          this.runAsync(this.manualSave(), "Save failed");
        }
      },
      onVersionsSettled: () => {
        if (generation !== this.bootGeneration || !currentVault()) return;
        queueMicrotask(() => this.runAsync(this.saveConflictMerge(), "Save failed"));
      },
      onChange: (change) => {
        if (generation !== this.bootGeneration || this.transitioningVault || !this.state.workspaceOwned || !currentVault()) return;
        const tab = this.state.tabs.find((candidate) => candidate.key === change.noteId);
        if (tab === undefined || tab.editorSession === null) return;
        if (this.attachedEditor?.tab !== tab) {
          this.captureInactiveEditor(tab, tab.editorSession);
          return;
        }
        tab.dirty = true;
        if (this.state.tagSuggestions !== null) {
          this.cancelTagSuggestions();
          queueMicrotask(() => this.render());
        }
        if (this.editorCaptureTimer !== undefined) window.clearTimeout(this.editorCaptureTimer);
        this.editorCaptureTimer = window.setTimeout(() => {
          this.editorCaptureTimer = undefined;
          if (generation !== this.bootGeneration || this.transitioningVault || !this.state.workspaceOwned ||
            !currentVault() || !this.state.tabs.includes(tab) || this.attachedEditor?.tab !== tab) return;
          const previousTags = this.tagFeature?.readNoteTags(loadedDraft(tab) ?? "") ?? [];
          this.captureActiveEditor();
          const currentTags = this.tagFeature?.readNoteTags(loadedDraft(tab) ?? "") ?? [];
          if (previousTags.length !== currentTags.length || previousTags.some((tag, index) => tag !== currentTags[index])) this.render();
          else this.renderStatusOnly();
          this.scheduleWorkspaceSave();
        }, EDITOR_CAPTURE_DELAY_MS);
        this.renderStatusOnly();
      },
      onFindRequested: () => {
        if (generation !== this.bootGeneration || this.transitioningVault || !currentVault()) return;
        this.dispatch({ type: "find.open" });
      },
    };
    this.cachedEditorConfig = { generation, identity: serverIdentity, client, assetScopeRevision: this.assetScopeRevision, config };
    return config;
  }

  private editorSettings(): Pick<EditorConfig, "undoStackMax" | "imageWebpQuality"> {
    const settings = this.state.boot?.settings;
    return settings === undefined ? {} : { undoStackMax: settings.undoStackMax, imageWebpQuality: settings.imageWebpQuality };
  }

  private editorConfigForActiveNote(config: EditorConfig): EditorConfig {
    return {
      ...config,
      ...this.editorSettings(),
      noteTitle: activeTab(this.state)?.title ?? "",
      onNoteTitleCommit: this.onNoteTitleCommit,
    };
  }

  private attachActiveEditor(): boolean {
    const tab = activeTab(this.state);
    if (tab === undefined || loadedDraft(tab) === null) {
      if (this.editor !== null && this.attachedEditor !== null) this.editor.detachSession();
      this.activeEditorKey = null;
      this.attachedEditor = null;
      this.setEditorMountVisible(false);
      return false;
    }
    if (this.editor === null) return false;
    const currentKey = tab.key;
    const attached = this.attachedEditor;
    if (attached?.tab !== tab || attached.session !== tab.editorSession) {
      this.captureActiveEditor();
      this.editor.detachSession();
      this.activeEditorKey = currentKey;
      if (tab.editorSession === null) {
        const source = loadedDraft(tab) ?? "";
        tab.editorSession = this.editor.createSession(tab.key, source, {
          mode: tab.sourceMode ? "source" : "live",
          readOnly: this.editorIsReadOnly(tab),
        });
      }
      this.editor.attachSession(tab.editorSession);
      this.editorMount.dataset["noteEnter"] = this.editorMount.dataset["noteEnter"] === "a" ? "b" : "a";
      this.attachedEditor = { tab, session: tab.editorSession };
      this.setEditorMountVisible(true);
      if (tab.selection !== null) this.editor.revealSelection(tab.selection);
      this.editor.updateConfiguration({ ...this.editorConfig(), mode: tab.sourceMode ? "source" : "live", readOnly: this.transitioningVault || this.editorIsReadOnly(tab) });
      void this.prefetchAssets(tab, loadedDraft(tab) ?? "");
      this.setEditorMountVisible(true);
      return true;
    } else {
      this.editor.updateConfiguration({ ...this.editorConfig(), mode: tab.sourceMode ? "source" : "live", readOnly: this.transitioningVault || this.editorIsReadOnly(tab) });
    }
    this.setEditorMountVisible(true);
    return false;
  }

  private setEditorMountVisible(visible: boolean): void {
    this.editorMount.hidden = !visible;
    this.editorMount.inert = !visible;
    if (visible) this.editorMount.removeAttribute("aria-hidden");
    else this.editorMount.setAttribute("aria-hidden", "true");
  }

  private configureActiveEditor(readOnly: boolean): void {
    const tab = activeTab(this.state);
    if (tab === undefined || this.editor === null) return;
    this.editor.updateConfiguration({
      ...this.editorConfig(),
      mode: tab.sourceMode ? "source" : "live",
      readOnly: this.editorIsReadOnly(tab, readOnly),
    });
  }

  private captureActiveEditor(): void {
    if (this.editorCaptureTimer !== undefined) {
      window.clearTimeout(this.editorCaptureTimer);
      this.editorCaptureTimer = undefined;
    }
    const tab = this.activeEditorKey === null
      ? undefined
      : this.state.tabs.find((candidate) => candidate.key === this.activeEditorKey);
    const snapshot = this.editor?.getSnapshot();
    const attached = this.attachedEditor;
    if (tab === undefined || attached === null || attached.tab !== tab || attached.session !== tab.editorSession ||
      snapshot === null || snapshot === undefined || snapshot.noteId !== tab.key) return;
    this.applyEditorSnapshot(tab, snapshot);
  }

  private captureInactiveEditor(tab: Tab, editorSession: EditorSession): void {
    const snapshot = this.editor?.getSessionSnapshot(editorSession);
    if (snapshot === undefined || snapshot.noteId !== tab.key || tab.editorSession !== editorSession) return;
    this.applyEditorSnapshot(tab, snapshot);
    this.renderStatusOnly();
    this.scheduleWorkspaceSave();
  }

  private editorIsReadOnly(tab: Tab, forced = false): boolean {
    return forced || !this.state.workspaceOwned || this.state.readingMode ||
      (tab.kind === "local-draft" && tab.session?.state.promotionPending === true);
  }

  private applyEditorSnapshot(tab: Tab, snapshot: EditorSnapshot): void {
    if (!this.state.workspaceOwned) return;
    tab.selection = snapshot.selection;
    tab.scrollTop = snapshot.scroll.top;
    tab.sourceMode = snapshot.mode === "source";
    tab.editorRevision = snapshot.revision;
    const source = normalizeMarkdownNewlines(snapshot.source);
    if (tab.kind === "saved") {
      const before = tab.session?.state;
      if (before !== undefined && "draft" in before && before.draft !== null) {
        if (before.draft.source !== source) {
          tab.session?.edit(source, snapshot.selection);
          if (tab.session !== null && tabIsDirty(tab)) this.scheduleAutoSave(tab);
        } else if (!sameSelection(before.draft.selection, snapshot.selection)) tab.session?.updateSelection(snapshot.selection);
      }
    } else if (!tab.session?.state.promotionPending) {
      tab.session?.edit(source, snapshot.selection);
    }
  }

  private async ensureTabLoaded(tab: Tab): Promise<void> {
    if (tab.kind === "local-draft") {
      if (tab.session === null) await this.loadLocalDraft(tab);
      return;
    }
    if (tab.session !== null && tab.doc !== null) return;
    await this.documents.for(tab.noteId).ensureLoaded(() => this.loadSavedTab(tab));
  }

  private documentSessionServices(client: VaultClient): DocumentSessionServices {
    const journal = this.journal.get();
    const services = defaultDocumentSessionServices(
      (documentIdentity, request) => client.saveNote(documentIdentity.noteId, request),
      (record, urgency, onFailure) => urgency === "typing"
        ? journal.schedule(record, onFailure)
        : journal.checkpoint(record, onFailure),
      (documentIdentity, revision, mutationId) =>
        journal.clearCheckpoint(documentIdentity, this.workspaceId, documentIdentity.noteId, revision, mutationId),
    );
    services.clearTitleCheckpoint = (documentIdentity, revision, mutationId) =>
      journal.clearTitleDraftCheckpoint(documentIdentity, this.workspaceId, documentIdentity.noteId, revision, mutationId);
    return services;
  }

  private async loadSavedTab(tab: SavedTab): Promise<void> {
    if (this.disposed || this.identity === null || this.vaultClient === null) return;
    const serverIdentity = this.identity;
    const client = this.vaultClient;
    const identity: DocumentIdentity = { ...serverIdentity, noteId: tab.noteId };
    const generation = ++this.sessionGeneration;
    const services = this.documentSessionServices(client);
    const session = new DocumentSession(identity, generation, this.workspaceId, services);
    tab.session = session;
    const controller = this.documents.for(tab.noteId);
    controller.attachSession(session, (value) => this.onDocumentSessionState(tab, session, serverIdentity, client, value));
    const task = controller.beginTask(session);
    try {
      const checkpoint = await this.services.workspace.getDraftCheckpoint(identity, this.workspaceId, tab.noteId);
      if (task.signal.aborted) return;
      try {
        const document = await client.openNote(tab.noteId, task.signal);
        if (!task.deliver(() => {
          tab.doc = document;
          tab.selection = selectionWithin(tab.selection, document.content.length);
          if (checkpoint !== null) session.recover(document, checkpoint);
          else session.loaded(document, tab.selection);
          const editor = tab.editorSession;
          if (editor !== null) this.editor?.reloadIfClean(editor, loadedDraft(tab) ?? document.content);
        })) return;
      } catch (error) {
        let authenticationTask: Promise<void> | null = null;
        if (!task.deliver(() => {
          if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
            authenticationTask = this.lockForAuthentication();
            return;
          }
          if (checkpoint !== null) {
            session.recoverUnavailable(checkpoint, error, tab.title, tab.path);
          } else {
            session.markUnavailable(error);
          }
          this.render();
        })) return;
        if (authenticationTask !== null) await authenticationTask;
        return;
      }
      task.deliver(() => {
        this.showUnresolvedConflict(tab);
        this.render();
      });
    } finally {
      task.finish();
    }
  }

  private async loadLocalDraft(tab: Extract<Tab, { kind: "local-draft" }>): Promise<void> {
    const identity = this.identity;
    const client = this.vaultClient;
    if (this.disposed || identity === null || client === null) return;
    const journal = this.journal.get();
    const session = new LocalDraftSession(identity, this.workspaceId, tab.localDraftId, {
      createMutationId: mutationId,
      checkpoint: (record, urgency, onFailure) => urgency === "typing"
        ? journal.scheduleLocal(record, onFailure)
        : journal.checkpointLocal(record, onFailure),
    });
    const checkpoint = await this.services.workspace.getLocalDraftCheckpoint(identity, this.workspaceId, tab.localDraftId);
    if (!this.isTabLive(tab, identity, client)) return;
    if (checkpoint !== null) {
      session.recover(checkpoint);
    } else {
      session.editTitle(tab.title);
      session.edit(tab.draft ?? "", tab.selection, "structural");
    }
    tab.session = session;
    session.subscribe((value) => {
      if (tab.session !== session || !this.isTabLive(tab, identity, client)) return;
      tab.title = value.titleDraft;
      tab.draft = value.source;
      tab.selection = value.selection;
      tab.dirty = true;
      tab.saving = value.promotionPending;
      this.render();
      this.scheduleWorkspaceSave();
      this.scheduleDraftPromotion(tab);
    });
    this.render();
  }

  private onDocumentSessionState(
    tab: SavedTab,
    session: DocumentSession,
    identity: ServerIdentity,
    client: ReturnType<AppServices["api"]["forVault"]>,
    value: DocumentSessionState,
  ): void {
    if (tab.session !== session || !this.isCurrentTab(tab, identity, client)) return;
    const wasSaving = tab.saving;
    const snapshot = dirtySnapshot(value);
    tab.draft = snapshot.draft;
    if (snapshot.selection !== undefined) tab.selection = snapshot.selection;
    tab.dirty = snapshot.dirty;
    tab.saving = snapshot.saving;
    tab.conflict = snapshot.conflict;
    if (snapshot.title !== undefined && !this.pendingRenames.has(tab.noteId)) tab.title = snapshot.title;
    if (snapshot.path !== undefined) tab.path = snapshot.path;
    const found = value.status === "clean" ? this.unresolvedConflicts.get(tab.noteId)?.step : undefined;
    if (found === "shown") this.unresolvedConflicts.delete(tab.noteId);
    if (found === "awaitingSave") queueMicrotask(() => this.showUnresolvedConflict(tab));
    if (value.status === "auth-locked") {
      this.runAsync(this.lockForAuthentication(), "Local recovery storage failed", false);
      return;
    }
    this.render();
    this.scheduleWorkspaceSave();
    if (value.status === "clean" && tab.doc !== null) {
      tab.doc = {
        meta: {
          ...tab.doc.meta,
          title: value.title,
          path: value.path,
          revision: value.base.revision,
          sourceHash: value.base.sourceHash,
          diskHash: value.base.diskHash,
        },
        content: value.draft.source,
      };
      this.state.notes.set(tab.noteId, tab.doc.meta);
      if (tab.editorSession !== null) this.editor?.markSaved(tab.editorSession, tab.editorRevision);
    }
    if (wasSaving && value.status === "unavailable") this.notify("Save failed");
  }

  private async activateTab(identity: TabIdentity): Promise<void> {
    const startedAt = performance.now();
    const outgoingTab = this.attachedEditor?.tab;
    this.captureActiveEditor();
    if (outgoingTab?.kind === "saved" && tabIsDirty(outgoingTab)) this.scheduleAutoSave(outgoingTab);
    this.state.activeTab = identity;
    this.abortAssetLoads();
    this.render();
    const tab = activeTab(this.state);
    if (tab === undefined) return;
    const wasLoaded = tab.kind !== "saved" || tab.doc !== null;
    await this.ensureTabLoaded(tab);
    if (wasLoaded || tab.kind !== "saved") return;
    if (tab.doc !== null) measurePainted("web.note.open", startedAt);
    else if (tab.session?.state.status === "unavailable") measureFailure("web.note.open", "note.unavailable", performance.now() - startedAt);
  }

  private async openNote(id: ReturnType<typeof toNoteId>): Promise<void> {
    let tab = tabById(this.state, id);
    const wasNew = tab === undefined;
    const meta = this.state.notes.get(id);
    if (tab === undefined && meta !== undefined) {
      tab = tabFromMeta(meta);
      this.state.tabs.push(tab);
    }
    if (tab !== undefined) {
      await this.activateTab({ kind: "saved", noteId: tab.noteId });
      if (wasNew) this.touchRecent(tab.noteId);
    }
  }

  private async retryNote(id: ReturnType<typeof toNoteId>): Promise<void> {
    const tab = tabById(this.state, id);
    const session = tab?.kind === "saved" ? tab.session : null;
    if (tab?.kind !== "saved" || session === null || session.state.status !== "unavailable" ||
      session.state.reason.kind === "unresolved" ||
      this.identity === null || this.vaultClient === null) return;
    if (session.state.draft === null) {
      session.close();
      tab.session = null;
      await this.loadSavedTab(tab);
      return;
    }
    const client = this.vaultClient;
    const task = this.documents.for(tab.noteId).beginTask(session);
    try {
      try {
        const document = await client.openNote(id, task.signal);
        task.deliver(() => {
          tab.doc = document;
          tab.selection = selectionWithin(tab.selection, document.content.length);
          const result = session.reconcile(document);
          if (result === "reloaded" && tab.editorSession !== null) {
            this.editor?.reloadIfClean(tab.editorSession, document.content);
          }
          this.render();
        });
      } catch (error) {
        let authenticationTask: Promise<void> | null = null;
        if (!task.deliver(() => {
          if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
            authenticationTask = this.lockForAuthentication();
            return;
          }
          session.markUnavailable(error);
        })) return;
        if (authenticationTask !== null) {
          await authenticationTask;
          return;
        }
        throw error;
      }
    } finally {
      task.finish();
    }
  }

  private async openLocalDraft(id: LocalDraftId): Promise<void> {
    let tab = this.state.tabs.find((candidate) => candidate.kind === "local-draft" && candidate.localDraftId === id);
    if (tab === undefined && this.identity !== null) {
      tab = this.localDraftTab(id, "", "");
      this.state.tabs.push(tab);
    }
    if (tab !== undefined) await this.activateTab({ kind: "local-draft", localDraftId: id });
  }

  private async closeTab(identity: TabIdentity, reason: TabCloseReason = "user"): Promise<void> {
    this.captureActiveEditor();
    const index = this.state.tabs.findIndex((tab) => sameTabIdentity(tabIdentity(tab), identity));
    if (index === -1) return;
    const candidate = this.state.tabs[index];
    if (candidate === undefined) return;
    const sessionState = candidate.session?.state;
    const titleDraftPending = sessionState !== undefined && "titleDraft" in sessionState && sessionState.titleDraft !== null;
    const checkpointPending = candidate.kind === "local-draft" || tabIsDirty(candidate) || titleDraftPending;
    const wasActive = sameTabIdentity(this.state.activeTab, identity);
    if (checkpointPending) {
      if (wasActive) this.configureActiveEditor(true);
      try {
        await this.journal.flushAll();
      } catch (error) {
        if (wasActive) this.configureActiveEditor(false);
        this.notifyStorageFailure(error);
        return;
      }
      if (!this.state.tabs.includes(candidate)) return;
    }
    const [closed] = this.state.tabs.splice(this.state.tabs.indexOf(candidate), 1);
    if (closed === undefined) return;
    if (closed.kind === "saved") {
      if (closed.session === null) this.documents.release(closed.noteId);
      else {
        const closing = this.documents.close(closed.noteId, closed.session, reason === "user" ? "flush" : "discard");
        if (reason === "user") this.runAsync(closing, "Save failed");
      }
    }
    if (reason === "user") this.state.closedTabs = [workspaceTabFromTab(closed), ...this.state.closedTabs.filter((item) => !sameTabIdentity(identityOfWorkspace(item), identity))].slice(0, 50);
    if (sameTabIdentity(this.state.activeTab, identity)) {
      const neighbour = this.state.tabs[Math.max(0, index - 1)];
      this.state.activeTab = neighbour === undefined
        ? this.state.tabs[0] === undefined ? null : tabIdentity(this.state.tabs[0])
        : tabIdentity(neighbour);
      this.abortAssetLoads();
    }
    this.render();
    if (wasActive) this.render();
    this.persistWorkspace();
    if ((reason === "user" || reason === "deleted") && this.state.activeTab === null && this.state.recall === null) this.showHome();
  }

  private async manualSave(): Promise<void> {
    if (!this.acceptsWorkspaceEdits()) return;
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    if (tab?.kind === "saved" && tab.session !== null) await tab.session.save();
    else if (tab?.kind === "local-draft") await this.promoteDraftFromSource(tab);
  }

  private scheduleAutoSave(tab: SavedTab): void {
    if (!this.state.workspaceOwned) return;
    const delay = this.state.boot?.settings.autosaveDelayMs ?? 900;
    const session = tab.session;
    if (session === null) return;
    this.documents.for(tab.noteId).scheduleAutoSave(delay, () => {
      if (tab.session === session && tabIsDirty(tab)) this.runAsync(session.save(), "Save failed");
    });
  }

  private workspaceSnapshot(identity: ServerIdentity): WorkspaceState {
    return {
      formatVersion: 1,
      serverInstanceId: identity.serverInstanceId,
      vaultId: identity.vaultId,
      workspaceId: this.workspaceId,
      tabs: this.state.tabs.map(workspaceTabFromTab),
      activeTab: this.state.activeTab,
      closedTabs: this.state.closedTabs,
      pinnedNoteIds: [...this.state.pinned],
      recentNoteIds: this.state.recent,
      // Older versions, which a rollback can bring back, refuse a workspace without it.
      searchHistory: [],
      savedAtMs: Date.now(),
    };
  }

  private writeWorkspaceState(snapshot: WorkspaceState): Promise<void> {
    return this.gate.run(() => this.services.workspace.saveWorkspaceState(snapshot), undefined).then(() => undefined);
  }

  private async saveWorkspaceState(snapshot: WorkspaceState): Promise<void> {
    await this.trackAction(this.writeWorkspaceState(snapshot).catch((error) => {
      this.notifyStorageFailure(error);
      throw error;
    }));
  }

  private persistWorkspace(): void {
    if (!this.gate.accepts) return;
    this.captureActiveEditor();
    if (this.workspaceTimer !== undefined) window.clearTimeout(this.workspaceTimer);
    this.workspaceTimer = undefined;
    if (this.identity !== null) {
      void this.saveWorkspaceState(this.workspaceSnapshot(this.identity)).catch(() => undefined);
    }
  }

  private scheduleWorkspaceSave(): void {
    if (!this.gate.accepts || this.identity === null || this.disposed) return;
    const snapshot = this.workspaceSnapshot(this.identity);
    if (this.workspaceTimer !== undefined) window.clearTimeout(this.workspaceTimer);
    this.workspaceTimer = window.setTimeout(() => {
      this.workspaceTimer = undefined;
      void this.saveWorkspaceState(snapshot).catch(() => undefined);
    }, SESSION_SAVE_DELAY_MS);
  }

  private cancelTagSuggestions(): void {
    this.tagSuggestionAbort?.abort();
    this.tagSuggestionAbort = null;
    this.state.tagSuggestions = null;
  }

  private async suggestTags(): Promise<void> {
    this.cancelTagSuggestions();
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    const client = this.vaultClient;
    const identity = this.identity;
    const source = tab === undefined ? null : loadedDraft(tab);
    if (tab === undefined || source === null || client === null || identity === null || this.state.readingMode) return;
    const abort = new AbortController();
    this.tagSuggestionAbort = abort;
    this.state.tagSuggestions = { tabKey: tab.key, source, phase: "loading" };
    this.render();
    try {
      const feature = this.tagFeature ?? await import("./app/tag-feature.ts");
      this.tagFeature = feature;
      if (abort.signal.aborted) return;
      this.render();
      const hits: V2SearchHit[] = [];
      for (const query of feature.tagSuggestionQueries(source)) {
        const response = await client.search({ query, mode: "default", limit: 10, overlays: [] }, abort.signal);
        if (abort.signal.aborted) return;
        hits.push(...response.hits);
      }
      this.captureActiveEditor();
      if (abort.signal.aborted || this.tagSuggestionAbort !== abort || !this.isCurrentVault(identity, client) ||
        activeTab(this.state) !== tab || loadedDraft(tab) !== source) return;
      this.state.tagSuggestions = {
        tabKey: tab.key, source, phase: "ready",
        suggestions: feature.rankTagSuggestions({
          notes: this.state.notes, hits, currentNoteId: tab.kind === "saved" ? tab.noteId : null,
          existingTags: feature.readNoteTags(source),
        }),
      };
      this.render();
    } catch (error) {
      if (abort.signal.aborted || this.tagSuggestionAbort !== abort || !this.isCurrentVault(identity, client) ||
        activeTab(this.state) !== tab || this.editor?.getSnapshot()?.source !== source) return;
      if (error instanceof V2ApiError && error.kind?.code === "auth_required") throw error;
      this.state.tagSuggestions = {
        tabKey: tab.key, source, phase: "error", message: error instanceof Error ? error.message : String(error),
      };
      this.render();
    } finally {
      if (this.tagSuggestionAbort === abort) this.tagSuggestionAbort = null;
    }
  }

  private async applySuggestedTag(tag: string): Promise<void> {
    const panel = this.state.tagSuggestions;
    const tab = activeTab(this.state);
    const suggestion = panel?.phase === "ready" ? panel.suggestions.find((item) => item.tag === tag) : undefined;
    if (suggestion === undefined || panel === null || tab?.key !== panel.tabKey ||
      this.editor?.getSnapshot()?.source !== panel.source || this.state.readingMode) return;
    if (!suggestion.notes.some((note) => this.state.notes.get(note.noteId)?.tags.includes(tag))) {
      this.cancelTagSuggestions();
      this.notify("The supporting notes changed. Request tag suggestions again.");
      return;
    }
    const identity = this.identity;
    const client = this.vaultClient;
    const editor = this.editor;
    const result = await editor.addTag(tag);
    if (identity === null || client === null || !this.isCurrentVault(identity, client) || activeTab(this.state) !== tab) return;
    if (result.kind === "unavailable") {
      this.notify(result.message);
      return;
    }
    this.captureActiveEditor();
    const source = this.editor.getSnapshot()?.source;
    if (source !== undefined && panel.phase === "ready") {
      const tags = this.tagFeature!.readNoteTags(source);
      this.state.tagSuggestions = { ...panel, source, suggestions: panel.suggestions.filter((item) => !tags.includes(item.tag)) };
    }
    this.render();
  }

  private cancelCommandSearch(): void {
    this.commandSearchSeq += 1;
    if (this.commandSearchTimer !== undefined) window.clearTimeout(this.commandSearchTimer);
    this.commandSearchTimer = undefined;
    this.commandSearchAbort?.abort();
    this.commandSearchAbort = null;
  }

  private scheduleCommandSearch(): void {
    this.cancelCommandSearch();
    if (this.disposed) return;
    const { mode, text } = parsePaletteQuery(this.state.commandFilter);
    const query = text.trim();
    if (mode !== "notes" || query === "") {
      this.state.commandHits = null;
      return;
    }
    this.commandSearchStartedAtMs ??= Date.now();
    const startedAt = performance.now();
    const request = this.commandSearchSeq;
    this.commandSearchTimer = window.setTimeout(() => {
      this.commandSearchTimer = undefined;
      this.runAsync(this.runCommandSearch(request, query, startedAt), "Search failed");
    }, SEARCH_DEBOUNCE_MS);
  }

  private async runCommandSearch(request: number, query: string, startedAt: number): Promise<void> {
    const client = this.vaultClient;
    const serverIdentity = this.identity;
    if (client === null || serverIdentity === null) return;
    const abort = new AbortController();
    this.commandSearchAbort = abort;
    try {
      const response = await client.search(
        { query, mode: "default", limit: COMMAND_SEARCH_LIMIT, overlays: this.searchOverlays() },
        abort.signal,
      );
      await this.pointerPress.released();
      if (request !== this.commandSearchSeq || this.state.activeOverlay !== "command" ||
        !this.isCurrentVault(serverIdentity, client)) return;
      this.state.commandHits = response.hits;
      this.continueHunt(client, {
        startedAtMs: this.commandSearchStartedAtMs ?? Date.now(),
        query,
        noteIds: savedNoteIds(response.hits),
        close: [],
        dropped: [],
        offline: false,
        addedWords: 0,
      });
      this.render();
      measurePainted("web.search", startedAt, { candidates: response.hits.length });
    } catch (error) {
      if (abort.signal.aborted) return;
      if (!isUnreachable(error)) throw error;
      this.state.commandHits = null;
      this.render();
    } finally {
      if (this.commandSearchAbort === abort) this.commandSearchAbort = null;
    }
  }

  private continueHunt(client: VaultClient, shown: ShownNotes): void {
    if (this.hunt?.client !== client) this.hunt = { client, hunting: new SearchHunting(shown) };
    this.hunt.hunting.show(shown, Date.now());
  }

  private finishHunt(opened: HuntNote | null): void {
    const hunt = this.hunt;
    this.hunt = null;
    this.commandSearchStartedAtMs = null;
    if (hunt === null) return;
    if (hunt.hunting.startedAtMs !== this.measuredHuntMs) hunt.hunting.measure(opened);
    this.measuredHuntMs = hunt.hunting.startedAtMs;
    if (this.state.boot?.settings.searchJournal !== true) return;
    void hunt.client.recordHunt(hunt.hunting.finish(opened))
      .catch((error) => logClientEvent("warn", "client.search_journal", { error: errorSummary(error) }));
  }

  private openVaultClient(): VaultClient {
    if (this.vaultClient === null) throw new Error("No vault is open");
    return this.vaultClient;
  }

  /** Search is the home screen. A phone's keyboard would cover it, so it waits for a tap there. */
  private showHome(): void {
    this.openRecall({ overNote: false, focus: !hasTouchKeyboard() });
  }

  private openRecall({ overNote, focus }: { overNote: boolean; focus: boolean }): void {
    if (this.state.recall !== null) {
      if (this.state.recall.step === "opened") this.backLevels.back();
      return;
    }
    this.clearFindHighlights();
    this.state.activeOverlay = null;
    this.overlayReturn = null;
    this.recallShown = null;
    this.state.recall = { step: "choosing" };
    if (overNote) this.backLevels.push();
    this.root.append(this.recallScreen.element);
    this.recallScreen.element.inert = false;
    this.recallScreen.open({ overNote, focus });
    this.render();
    void this.refreshSources();
  }

  private trouble(): Trouble {
    return {
      list: this.sourceList,
      unreadable: this.state.boot?.skippedEntries ?? [],
      doubled: [...this.unresolvedConflicts.values()].map(({ outcome: { current: { meta } } }) => ({ noteId: meta.noteId, title: meta.title })),
      photos: this.photos?.shown ?? [],
    };
  }

  private openPhotos(identity: ServerIdentity, client: V2VaultClient): void {
    this.closePhotos();
    const manager = workspaceLocks();
    const { openStore, toWebp } = this.services.photos;
    this.photos = new PhotoQueue({
      store: openStore(identity),
      client,
      lock: manager === null ? null : { manager, name: `tansu-photos:${identity.serverInstanceId}:${identity.vaultId}` },
      toWebp: (image) => {
        const quality = this.state.boot?.settings.imageWebpQuality;
        if (quality === undefined) throw new Error("No vault is open");
        return toWebp(image, quality);
      },
      newId: mutationId,
      usedPaths: () => [...this.state.notes.values()].map(({ path }) => path),
      onChange: () => this.showNeeds(),
      onSaved: (note) => {
        this.state.notes.set(note.noteId, note);
        this.render();
      },
      onFailure: (error) => {
        if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
          this.runAsync(this.lockForAuthentication(), "Local recovery storage failed", false);
          return;
        }
        logClientEvent("warn", "client.photos", { error: errorSummary(error) });
        if (this.photos !== null && this.photos.shown.length > 0) this.notify("Adding photos stopped, because this browser could not store them. Open Tansu again to go on.");
      },
      onNotStored: (count, error) => {
        logClientEvent("warn", "client.photos", { error: errorSummary(error), count });
        this.notify(`${count === 1 ? "One photo wasn’t" : `${count} photos weren’t`} added. This browser could not store ${count === 1 ? "it" : "them"}.`);
      },
    });
    this.photos.start();
  }

  private closePhotos(): void {
    this.photos?.stop();
    this.photos = null;
  }

  private withPhotos(work: (photos: PhotoQueue) => Promise<void>, failure: string): void {
    if (this.photos !== null) this.runAsync(work(this.photos), failure);
  }

  /** Never rejects. The corner keeps what it last knew when the server does not answer. */
  private async refreshSources(): Promise<void> {
    const { identity, vaultClient: client } = this;
    if (identity === null || client === null) return;
    try {
      const list = await client.sources();
      if (!this.isCurrentVault(identity, client)) return;
      this.sourceList = list;
    } catch (error) {
      if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
        this.runAsync(this.lockForAuthentication(), "Local recovery storage failed", false);
        return;
      }
      logClientEvent("warn", "client.sources", { error: errorSummary(error) });
    }
    this.showNeeds();
  }

  private showNeeds(): void {
    if (this.state.recall?.step !== "choosing") return;
    this.recallScreen.setCorner(cornerLine(needsOf(this.trouble())));
    this.sourcesScreen.update();
  }

  private endRecall(): void {
    if (this.state.recall === null) return;
    window.clearTimeout(this.openingTouch);
    this.state.recall = null;
    this.look = null;
    this.keepsPassageInView = false;
    this.sourcesScreen.close();
    this.recallScreen.close();
    this.backLevels.forget();
  }

  /** Shows a note without opening it: nothing remembers a look that is swiped away. */
  private async lookAt(look: Look): Promise<void> {
    const recall = this.state.recall;
    if (recall?.step !== "choosing" || this.isOpeningLook) return;
    this.isOpeningLook = true;
    try {
      await this.recallSteps;
      if (this.state.recall === recall) await this.growLook(look, recall);
    } finally {
      this.isOpeningLook = false;
    }
  }

  private async growLook(look: Look, recall: RecallState): Promise<void> {
    const meta = this.state.notes.get(look.noteId);
    if (meta === undefined) {
      this.notify("This note has not reached this device yet. Try again in a moment.");
      return;
    }
    const opened = tabById(this.state, look.noteId);
    const tab = opened ?? tabFromMeta(meta);
    const looking: Extract<RecallState, { step: "looking" }> = {
      step: "looking",
      tab: tabIdentity(tab),
      wasOpen: opened !== undefined,
      returnTo: this.state.activeTab,
    };
    if (opened === undefined) this.state.tabs.push(tab);
    const loaded = this.activateTab(looking.tab).then(() => this.showPassage());
    this.runAsync(loaded, "Open failed");
    await Promise.race([
      loaded.catch(() => undefined),
      new Promise((resolve) => window.setTimeout(resolve, LOOK_LOAD_WAIT_MS)),
    ]);
    if (this.state.recall !== recall) {
      await this.putTabsBack(looking);
      return;
    }
    if (!sameTabIdentity(this.state.activeTab, looking.tab)) return;
    this.look = look;
    this.hunt?.hunting.look(look.noteId, Date.now());
    this.keepsPassageInView = true;
    this.state.recall = looking;
    this.backLevels.push();
    this.render();
    this.showPassage();
    const main = this.root.querySelector<HTMLElement>(".main");
    if (main !== null) this.runAsync(growFrom(main, look.origin), "Open failed");
    if (look.accepted) {
      this.openLookedNote();
      void loaded.then(() => {
        if (this.state.activeOverlay === null && this.state.recall?.step === "opened" &&
          sameTabIdentity(this.state.activeTab, looking.tab)) this.editor?.focus();
      }).catch(() => undefined);
    }
  }

  private showPassage(): void {
    const look = this.look;
    const tab = activeTab(this.state);
    if (!this.keepsPassageInView || this.state.recall?.step !== "looking" || look === null || look.passage === null ||
      tab?.kind !== "saved" || tab.doc?.meta.revision !== look.revision || tabIsDirty(tab)) return;
    const { startUtf16: from, endUtf16: to } = look.passage.sourceRange;
    if (!look.isPicture) this.setFindHighlights([{ from, to }], 0);
    this.editor?.revealFindMatch({ from, to }, "center");
  }

  /** Touching the note is what opens it. */
  private openLookedNote(): void {
    const recall = this.state.recall;
    const look = this.look;
    if (recall?.step !== "looking" || look === null) return;
    this.state.recall = { step: "opened", tab: recall.tab };
    this.keepsPassageInView = false;
    this.clearFindHighlights();
    this.touchRecent(look.noteId);
    if (this.hunt === null && this.recallShown !== null && this.vaultClient !== null) {
      this.continueHunt(this.vaultClient, this.recallShown);
    }
    this.finishHunt({ noteId: look.noteId, atMs: Date.now() });
    this.render();
  }

  private stepBack(): void {
    if (!this.sourcesScreen.back()) {
      this.stepBackInRecall();
      return;
    }
    if (this.sourcesScreen.isOpen) return;
    this.render();
    this.recallScreen.focusCorner();
  }

  private stepBackInRecall(): void {
    const step = this.recallSteps.then(async () => {
      const recall = this.state.recall;
      if (recall?.step === "choosing") {
        this.endRecall();
        this.render();
      } else if (recall !== null) await this.returnToWall(recall);
    });
    this.recallSteps = step.catch(() => undefined);
    this.runAsync(step, "Could not go back");
  }

  private async returnToWall(recall: Exclude<RecallState, { step: "choosing" }>): Promise<void> {
    const main = this.root.querySelector<HTMLElement>(".main");
    const look = this.look;
    if (main === null || look === null) return;
    window.clearTimeout(this.openingTouch);
    if (document.activeElement instanceof HTMLElement && main.contains(document.activeElement)) document.activeElement.blur();
    this.keepsPassageInView = false;
    await shrinkInto(main, look.origin);
    if (this.state.recall === recall) {
      this.state.recall = { step: "choosing" };
      this.look = null;
      this.clearFindHighlights();
      this.render();
      look.origin.focus({ preventScroll: true });
      if (recall.step === "looking") await this.putTabsBack(recall);
    }
    for (const animation of main.getAnimations()) animation.cancel();
  }

  private async putTabsBack({ tab: looked, wasOpen, returnTo }: Extract<RecallState, { step: "looking" }>): Promise<void> {
    if (returnTo !== null && this.state.tabs.some((tab) => sameTabIdentity(tabIdentity(tab), returnTo))) {
      await this.activateTab(returnTo);
    }
    const tab = this.state.tabs.find((candidate) => sameTabIdentity(tabIdentity(candidate), looked));
    if (!wasOpen && tab !== undefined && !tabIsDirty(tab)) await this.closeTab(looked, "looked");
  }

  private watchMainTouches(): void {
    const main = this.root.querySelector<HTMLElement>(".main");
    if (main === null || main === this.touchedMain) return;
    this.touchedMain = main;
    const showsLook = () => this.state.recall !== null && this.state.recall.step !== "choosing";
    followSidewaysDrags(main, {
      enough: NOTE_SWIPE_PX,
      accepts: (event) => event.pointerType !== "mouse" && showsLook() && !this.editorMount.contains(document.activeElement),
      move: (by) => {
        main.style.transform = by === 0 ? "" : `translateX(${by}px) scale(${1 - Math.min(Math.abs(by), 300) / 3000})`;
        main.classList.toggle("recall-held", by !== 0);
      },
      done: () => this.backLevels.back(),
    });
    const onMoved = () => {
      this.keepsPassageInView = false;
    };
    main.addEventListener("pointerdown", onMoved);
    main.addEventListener("wheel", onMoved, { passive: true });
    const onTouched = () => {
      if (this.state.recall?.step !== "looking") return;
      window.clearTimeout(this.openingTouch);
      this.openingTouch = window.setTimeout(() => this.openLookedNote(), TAP_SETTLE_MS);
    };
    main.addEventListener("click", onTouched, true);
    main.addEventListener("focusin", onTouched);
  }

  private async openRecentNote(noteId: ReturnType<typeof toNoteId>): Promise<void> {
    const atMs = Date.now();
    await this.openNote(noteId);
    this.finishHunt({ noteId, atMs });
    if (this.state.activeOverlay === "command") this.state.activeOverlay = null;
    this.overlayReturn = null;
    this.editor?.focus();
    this.render();
  }

  private refreshSearchResults(): void {
    if (this.state.activeOverlay === "command") this.scheduleCommandSearch();
  }

  private async openSearchHit(hit: V2SearchHit): Promise<void> {
    const identity = hit.identity;
    const atMs = Date.now();
    if (identity.kind === "newLocalDraft") {
      const tab = this.state.tabs.find((candidate) => candidate.kind === "local-draft" && candidate.localDraftId === identity.localId);
      const source = tab === undefined ? null : loadedDraft(tab);
      if (tab === undefined || source === null || await canonicalSourceHash(source) !== identity.sourceHash) {
        this.refreshSearchResults();
        return;
      }
      await this.openLocalDraft(localDraftId(identity.localId));
    } else if (identity.kind === "savedOverlay") {
      const tab = tabById(this.state, identity.noteId);
      const source = tab === undefined ? null : loadedDraft(tab);
      if (tab === undefined || source === null || await canonicalSourceHash(source) !== identity.sourceHash) {
        this.refreshSearchResults();
        return;
      }
      await this.openNote(toNoteId(identity.noteId));
    } else {
      const client = this.vaultClient;
      const serverIdentity = this.identity;
      if (client === null || serverIdentity === null) return;
      const existing = tabById(this.state, identity.noteId);
      const known = this.state.notes.get(identity.noteId);
      if ((existing !== undefined && existing.doc !== null) || known?.sourceHash !== identity.sourceHash) {
        const document = await client.openNote(identity.noteId);
        if (!this.isCurrentVault(serverIdentity, client)) return;
        if (document.meta.sourceHash !== identity.sourceHash) {
          this.refreshSearchResults();
          return;
        }
        this.state.notes.set(document.meta.noteId, document.meta);
      }
      await this.openNote(toNoteId(identity.noteId));
    }
    const active = activeTab(this.state);
    const source = active === undefined ? null : loadedDraft(active);
    if (source === null || await canonicalSourceHash(source) !== identity.sourceHash) {
      this.refreshSearchResults();
      return;
    }
    if (identity.kind === "newLocalDraft") this.hunt = null;
    else this.finishHunt({ noteId: identity.noteId, atMs });
    if (hit.sourceRange !== null) {
      this.editor?.revealSelection({ anchor: hit.sourceRange.startUtf16, head: hit.sourceRange.endUtf16 });
    }
    if (this.state.activeOverlay === "command" || this.state.activeOverlay === "find") {
      this.state.activeOverlay = null;
    }
    this.overlayReturn = null;
    this.editor?.focus();
    this.render();
  }

  private searchOverlays(): V2SearchOverlay[] {
    const overlays: V2SearchOverlay[] = [];
    for (const tab of this.state.tabs) {
      const source = loadedDraft(tab);
      if (source === null || !tabIsDirty(tab)) continue;
      if (tab.kind === "saved") {
        const session = tab.session?.state;
        const revision = session !== null && session !== undefined && "base" in session ? session.base.revision : tab.doc?.meta.revision;
        const sourceHash = session !== null && session !== undefined && "base" in session ? session.base.sourceHash : tab.doc?.meta.sourceHash;
        const localRevision = session !== null && session !== undefined && "draft" in session && session.draft !== null ? session.draft.localRevision : 1;
        if (revision === undefined || sourceHash === undefined) continue;
        overlays.push({ kind: "saved", noteId: tab.noteId, baseRevision: revision, baseSourceHash: sourceHash, localRevision, title: tab.title, path: tab.path, content: source });
        continue;
      }
      overlays.push({ kind: "new", localId: tab.localDraftId, localRevision: tab.session?.state.localRevision ?? 0, title: tab.title, path: tab.path || uniqueNotePath(tab.title, this.state.notes.values()), content: source });
    }
    return overlays;
  }

  private isCurrentVault(
    identity: ServerIdentity,
    client: ReturnType<AppServices["api"]["forVault"]>,
  ): boolean {
    return !this.disposed && this.identity?.serverInstanceId === identity.serverInstanceId &&
      this.identity.vaultId === identity.vaultId && this.vaultClient === client;
  }

  private isTabLive(tab: Tab, identity: ServerIdentity, client: ReturnType<AppServices["api"]["forVault"]>): boolean {
    return this.isCurrentVault(identity, client) && this.state.tabs.includes(tab);
  }

  private isCurrentTab(
    tab: SavedTab,
    identity: ServerIdentity,
    client: ReturnType<AppServices["api"]["forVault"]>,
  ): boolean {
    return this.isCurrentVault(identity, client) && this.state.tabs.includes(tab) &&
      tab.session?.identity.serverInstanceId === identity.serverInstanceId &&
      tab.session.identity.vaultId === identity.vaultId && tab.session.identity.noteId === tab.noteId;
  }

  private async commandCreate(): Promise<void> {
    if (!this.acceptsWorkspaceEdits()) return;
    const tab = this.localDraftTab(localDraftId(mutationId()), "", "");
    this.state.tabs.push(tab);
    this.state.activeTab = { kind: "local-draft", localDraftId: tab.localDraftId };
    await this.loadLocalDraft(tab);
    if (this.disposed || !this.state.tabs.includes(tab)) return;
    this.render();
    this.editorMount.querySelector<HTMLElement>(".note-header .document-title")?.focus();
  }

  private scheduleDraftPromotion(tab: Extract<Tab, { kind: "local-draft" }>): void {
    window.clearTimeout(this.draftPromotionTimers.get(tab.localDraftId));
    this.draftPromotionTimers.delete(tab.localDraftId);
    if (!this.state.workspaceOwned) return;
    const session = tab.session;
    if (session === null || session.state.promotionPending || session.state.source.trim() === "") return;
    const delay = this.state.boot?.settings.autosaveDelayMs ?? 900;
    this.draftPromotionTimers.set(tab.localDraftId, window.setTimeout(() => {
      this.draftPromotionTimers.delete(tab.localDraftId);
      this.runAsync(this.promoteDraftFromSource(tab), "Create failed");
    }, delay));
  }

  private async promoteDraftFromSource(tab: Extract<Tab, { kind: "local-draft" }>): Promise<void> {
    if (!this.state.workspaceOwned) return;
    window.clearTimeout(this.draftPromotionTimers.get(tab.localDraftId));
    this.draftPromotionTimers.delete(tab.localDraftId);
    const session = tab.session;
    if (this.disposed || session === null || !this.state.tabs.includes(tab)) return;
    const source = session.exportSource();
    if (source.trim() === "") return;
    const title = tab.title.trim() === "" ? titleFromSource(source) : tab.title.trim();
    if (session.state.promotionPending && session.state.createRequest === null) {
      throw new Error("This pending create has no stored request. Export its source before retrying.");
    }
    const path = session.state.createRequest?.path ?? uniqueNotePath(title, this.state.notes.values());
    tab.title = title;
    tab.path = path;
    await this.promoteLocalDraft(tab, title, path);
  }

  private localDraftTab(id: LocalDraftId, title: string, source: string) {
    const tab: Extract<Tab, { kind: "local-draft" }> = {
      kind: "local-draft",
      key: toTabKey({ kind: "local-draft", localDraftId: id }),
      localDraftId: id,
      title,
      path: "",
      session: null,
      doc: null,
      draft: source,
      dirty: true,
      saving: false,
      conflict: false,
      selection: null,
      scrollTop: 0,
      sourceMode: false,
      editorSession: null,
      editorRevision: 0,
    };
    return tab;
  }

  private async promoteLocalDraft(tab: Extract<Tab, { kind: "local-draft" }>, title: string, path: string): Promise<V2NoteMeta | null> {
    const serverIdentity = this.identity;
    const client = this.vaultClient;
    if (serverIdentity === null || client === null || tab.session === null) return null;
    if (!tab.session.state.promotionPending) tab.session.editTitle(title);
    else if (tab.session.state.titleDraft !== title) throw new Error("A pending local create cannot change its title");
    if (tab.session.state.promotionPending && tab.session.state.createRequest === null) {
      throw new Error("This pending create has no stored request. Export its source before retrying.");
    }
    const ready = await tab.session.beginPromotion(tab.session.state.createRequest?.path ?? path);
    if (!ready || tab.session.state.storage === "failed") {
      throw new Error("Local draft checkpoint failed; export its source before retrying");
    }
    const request = tab.session.state.createRequest;
    if (request === null) {
      throw new Error("This pending create has no stored request. Export its source before retrying.");
    }
    tab.path = request.path;
    const response = await client.createNote({
      mutationId: request.mutationId,
      path: request.path,
      content: request.content,
      sourceHash: request.sourceHash,
    });
    if (response.outcome.state === "pendingMaterialization") {
      this.notify("Note creation is still being applied. Retry the same save to finish promotion.");
      return null;
    }
    if (response.outcome.state !== "accepted" || response.outcome.result === null) {
      if (response.outcome.state === "conflict") throw new Error("Another program changed this note's file. The server kept your text as a conflict draft.");
      throw new Error("Create response omitted its note metadata");
    }
    const noteMeta = response.outcome.result;
    const document = await client.openNote(noteMeta.noteId);
    const documentIdentity: DocumentIdentity = { ...serverIdentity, noteId: noteId(noteMeta.noteId) };
    const promoted = await this.gate.run(
      () => this.services.workspace.promoteLocalDraftCheckpoint(documentIdentity, this.workspaceId, tab.localDraftId, document),
      null,
    );
    if (promoted === null) throw new Error("Local draft checkpoint changed before promotion completed");
    if (!this.isCurrentVault(serverIdentity, client)) return null;
    this.state.notes.set(document.meta.noteId, document.meta);
    const index = this.state.tabs.indexOf(tab);
    if (index !== -1) {
      const wasActive = sameTabIdentity(this.state.activeTab, tabIdentity(tab));
      const saved = tabFromDocument(document);
      saved.selection = selectionWithin(tab.selection, document.content.length);
      saved.scrollTop = tab.scrollTop;
      saved.sourceMode = tab.sourceMode;
      saved.session = this.createDocumentSession(saved, promoted);
      this.state.tabs.splice(index, 1, saved);
      if (wasActive) this.state.activeTab = { kind: "saved", noteId: saved.noteId };
    }
    tab.session = null;
    this.state.noteDialog = null;
    this.render();
    const active = activeTab(this.state);
    if (active?.kind === "saved" && active.noteId === document.meta.noteId) this.flashRenamedTitle();
    return document.meta;
  }

  private createDocumentSession(tab: SavedTab, checkpoint: DraftJournalRecord | null): DocumentSession {
    const serverIdentity = this.identity;
    if (serverIdentity === null) throw new Error("Server identity is unavailable");
    const client = this.vaultClient;
    if (client === null) throw new Error("Vault client is unavailable");
    const identity: DocumentIdentity = { ...serverIdentity, noteId: tab.noteId };
    const services = this.documentSessionServices(client);
    const session = new DocumentSession(identity, ++this.sessionGeneration, this.workspaceId, services);
    tab.session = session;
    this.documents.for(tab.noteId).attachSession(session, (value) => this.onDocumentSessionState(tab, session, serverIdentity, client, value));
    if (tab.doc !== null && checkpoint !== null) session.recover(tab.doc, checkpoint);
    else if (tab.doc !== null) {
      tab.selection = selectionWithin(tab.selection, tab.doc.content.length);
      session.loaded(tab.doc, tab.selection);
    }
    return session;
  }

  private async submitNoteDialog(): Promise<void> {
    const dialog = this.state.noteDialog;
    if (dialog === null) return;
    if (dialog.kind === "delete") await this.deleteNote(dialog.noteId);
  }

  private async commitActiveNoteTitle(request: { title: string; intent: "rename" | "submit" }): Promise<boolean> {
    if (!this.acceptsWorkspaceEdits()) return false;
    const tab = activeTab(this.state);
    const title = request.title.trim();
    const submit = request.intent === "submit";
    if (tab?.kind === "local-draft") {
      if (tab.session === null || tab.session.state.promotionPending) {
        this.notify("Rename failed: note is not ready");
        return false;
      }
      if (submit && title === "") {
        this.notify("Create failed: note name cannot be empty");
        return false;
      }
      tab.session.editTitle(title);
      if (submit) {
        try {
          const created = await this.promoteLocalDraft(tab, title, uniqueNotePath(title, this.state.notes.values()));
          if (created === null) return false;
        } catch (error) {
          this.notify(`Create failed: ${errorSummary(error)}`);
          return false;
        }
      }
      return true;
    }
    const identity = this.identity;
    const client = this.vaultClient;
    if (tab?.kind !== "saved" || tab.session === null || identity === null || client === null) {
      this.notify("Rename failed: note is not ready");
      return false;
    }
    if (title === "") {
      this.notify("Rename failed: note name cannot be empty");
      return false;
    }
    if (title === tab.title) return true;

    const session = tab.session;
    const before = session.state;
    if (!("base" in before)) {
      this.notify("Rename failed: note is not ready");
      return false;
    }

    const controller = this.documents.for(tab.noteId);
    const task = controller.beginTask(session);
    const rename = (async () => {
      this.pendingRenames.add(tab.noteId);
      let accepted: V2NoteMeta | null = null;
      try {
        session.editTitle(title);
        const pending = session.state;
        if (!("base" in pending) || pending.titleMutationId === null) return true;
        const path = renamedPath(tab.path, title, this.state.notes.values(), tab.noteId);
        const response = await client.renameNote(tab.noteId, {
          mutationId: pending.titleMutationId,
          precondition: {
            baseRevision: pending.base.revision,
            baseSourceHash: pending.base.sourceHash,
            baseDiskHash: pending.base.diskHash,
          },
          path,
        });
        if (response.outcome.state !== "accepted" || response.outcome.result === null) {
          throw new Error("Rename was not accepted");
        }
        const renamed = response.outcome.result;
        accepted = renamed;
        task.deliver(() => {
          if (!this.isCurrentTab(tab, identity, client)) return;
          tab.title = title;
          tab.path = renamed.path;
          if (tab.doc !== null) tab.doc = { ...tab.doc, meta: renamed };
          this.state.notes.set(tab.noteId, renamed);
          this.pendingRenames.delete(tab.noteId);
        });
        await session.acceptRename(renamed, pending.titleRevision, pending.titleMutationId);
        let delivered = false;
        if (!task.deliver(() => {
          if (!this.isCurrentTab(tab, identity, client)) return;
          delivered = true;
          tab.title = title;
          tab.path = renamed.path;
          this.persistWorkspace();
          this.render();
          this.flashRenamedTitle();
        })) return false;
        return delivered;
      } catch (error) {
        let result = false;
        if (!task.deliver(() => {
          if (!this.isCurrentTab(tab, identity, client)) return;
          this.pendingRenames.delete(tab.noteId);
          if (accepted === null) {
            try {
              if (tab.session === session) session.editTitle(null);
            } catch (cleanupError) {
              logClientEvent("error", "client.error", { error: errorSummary(cleanupError), message: "Could not restore the previous note name" });
            }
            this.render();
            this.notify(`Rename failed: ${errorSummary(error)}`);
            return;
          }
          tab.title = title;
          tab.path = accepted.path;
          if (tab.doc !== null) tab.doc = { ...tab.doc, meta: accepted };
          this.state.notes.set(tab.noteId, accepted);
          this.persistWorkspace();
          this.render();
          this.flashRenamedTitle();
          this.notify(`Rename succeeded, but local recovery cleanup failed: ${errorSummary(error)}`);
          result = true;
        })) return false;
        return result;
      } finally {
        this.pendingRenames.delete(tab.noteId);
      }
    })();
    return controller.track(rename).finally(() => task.finish());
  }

  private flashRenamedTitle(): void {
    const title = this.editorMount.querySelector<HTMLElement>(".document-title");
    if (title === null) return;
    const successColor = getComputedStyle(document.documentElement).getPropertyValue("--color-success").trim();
    const originalColor = getComputedStyle(title).color;
    title.animate([
      { color: originalColor, offset: 0 },
      { color: successColor, offset: 0.28 },
      { color: successColor, offset: 0.62 },
      { color: originalColor, offset: 1 },
    ], { duration: 850, easing: "ease-out" });
  }

  private async deleteNote(id: ReturnType<typeof toNoteId>): Promise<void> {
    if (!this.acceptsWorkspaceEdits()) return;
    const tab = tabById(this.state, id);
    const status = tab?.session?.state;
    if (tab === undefined || status === undefined || !("base" in status)) return;
    const response = await this.vaultClient!.deleteNote(id, {
      mutationId: mutationId(),
      precondition: { baseRevision: status.base.revision, baseSourceHash: status.base.sourceHash, baseDiskHash: status.base.diskHash },
    });
    if (response.outcome.state !== "accepted") throw new Error("Delete was not accepted");
    this.state.notes.delete(id);
    this.state.pinned.delete(id);
    this.state.recent = this.state.recent.filter((item) => item !== id);
    this.state.noteDialog = null;
    this.render();
    await this.closeTab({ kind: "saved", noteId: id }, "deleted");
  }

  private async togglePin(id: ReturnType<typeof toNoteId>): Promise<void> {
    if (!this.acceptsWorkspaceEdits()) return;
    if (this.state.pinned.has(id)) this.state.pinned.delete(id);
    else this.state.pinned.add(id);
    this.persistWorkspace();
    this.render();
  }

  private async commandRevisions(): Promise<void> {
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    const identity = this.identity;
    const client = this.vaultClient;
    if (tab?.kind !== "saved" || identity === null || client === null) return;
    const requestToken = ++this.revisionRequestToken;
    this.state.activeOverlay = "revisions";
    this.state.revisionNoteId = tab.noteId;
    this.state.revisionList = null;
    this.state.revisionSelectedEventId = null;
    this.state.revisionDocument = null;
    this.render();
    let revisions: V2RevisionMeta[];
    try {
      revisions = await client.listRevisions(tab.noteId);
    } catch (error) {
      if (!this.isCurrentRevisionRequest(requestToken, identity, client, tab)) return;
      throw error;
    }
    if (!this.isCurrentRevisionRequest(requestToken, identity, client, tab)) return;
    this.state.revisionList = revisions;
    this.render();
  }

  private async selectRevision(revision: number): Promise<void> {
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    const identity = this.identity;
    const client = this.vaultClient;
    if (tab?.kind !== "saved" || identity === null || client === null || this.state.revisionNoteId !== tab.noteId ||
      !this.state.revisionList?.some((item) => item.noteId === tab.noteId && item.revision === revision)) return;
    const requestToken = ++this.revisionRequestToken;
    const eventId = toRevisionEventId(revision);
    this.state.revisionSelectedEventId = eventId;
    this.state.revisionDocument = null;
    this.render();
    let document: V2RevisionDocument;
    try {
      document = await client.openRevision(tab.noteId, revision);
    } catch (error) {
      if (!this.isCurrentRevisionRequest(requestToken, identity, client, tab, eventId)) return;
      this.state.revisionSelectedEventId = null;
      this.render();
      throw error;
    }
    if (!this.isCurrentRevisionRequest(requestToken, identity, client, tab, eventId) ||
      document.revision.noteId !== tab.noteId || document.revision.revision !== revision) return;
    this.state.revisionDocument = document;
    this.render();
  }

  private isCurrentRevisionRequest(
    requestToken: number,
    identity: ServerIdentity,
    client: VaultClient,
    tab: SavedTab,
    selectedEventId?: RevisionEventId,
  ): boolean {
    return requestToken === this.revisionRequestToken && this.isCurrentVault(identity, client) &&
      activeTab(this.state) === tab && this.state.activeOverlay === "revisions" && this.state.revisionNoteId === tab.noteId &&
      (selectedEventId === undefined || this.state.revisionSelectedEventId === selectedEventId);
  }

  private async branchFromSelectedRevision(): Promise<void> {
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    const selected = this.state.revisionDocument;
    if (tab?.kind !== "saved" || selected === null || selected.revision.noteId !== tab.noteId ||
      this.state.revisionNoteId !== tab.noteId ||
      this.state.revisionSelectedEventId !== toRevisionEventId(selected.revision.revision)) return;
    const title = `${tab.title} branch`;
    this.revisionRequestToken += 1;
    if (this.state.activeOverlay === "revisions") this.state.activeOverlay = null;
    this.state.revisionNoteId = null;
    this.state.revisionList = null;
    this.state.revisionSelectedEventId = null;
    this.state.revisionDocument = null;
    this.render();
    await this.createNoteWithContent(title, selected.content);
  }

  private async restoreSelectedRevision(): Promise<void> {
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    const selected = this.state.revisionDocument;
    const session = tab?.kind === "saved" ? tab.session : null;
    const status = session?.state;
    const identity = this.identity;
    const client = this.vaultClient;
    if (tab?.kind !== "saved" || selected === null || selected.revision.noteId !== tab.noteId ||
      this.state.revisionNoteId !== tab.noteId || session === null || status === undefined || !("base" in status) ||
      this.state.revisionSelectedEventId !== toRevisionEventId(selected.revision.revision) ||
      identity === null || client === null) return;
    await this.documents.for(tab.noteId).track((async () => {
      const response = await client.restoreRevision(tab.noteId, selected.revision.revision, {
        mutationId: mutationId(),
        precondition: { baseRevision: status.base.revision, baseSourceHash: status.base.sourceHash, baseDiskHash: status.base.diskHash },
      });
      await this.handleMutation(response, { identity, client, tab, session }, status.draft.localRevision, selected.content);
    })());
    if (this.isCurrentVault(identity, client) && activeTab(this.state) === tab && this.state.revisionNoteId === tab.noteId &&
      this.state.activeOverlay === "revisions") {
      this.state.activeOverlay = null;
    }
  }

  private async saveConflictMerge(): Promise<void> {
    this.captureActiveEditor();
    const tab = activeTab(this.state);
    const session = tab?.kind === "saved" ? tab.session : null;
    const status = session?.state;
    if (tab?.kind !== "saved" || session === null || status?.status !== "conflict") return;
    await this.documents.for(tab.noteId).track(session.saveConflictMerge());
  }

  private async handleMutation(
    response: V2MutationResponse,
    target: MutationTarget,
    expectedLocalRevision: number,
    content: string,
  ): Promise<void> {
    const { identity, client, tab, session } = target;
    if (response.outcome.state === "accepted") {
      if (response.outcome.result === null) throw new Error("Accepted restore response omitted note metadata");
      const document: V2NoteDocument = { meta: response.outcome.result, content };
      const sessionState = session.state;
      const matchesRevision = sessionState !== undefined && "draft" in sessionState &&
        sessionState.draft !== null && sessionState.draft.localRevision === expectedLocalRevision;
      const tabIsCurrent = () => this.isCurrentTab(tab, identity, client) && tab.session === session;
      if (tabIsCurrent()) tab.doc = document;
      if (tabIsCurrent() && matchesRevision && tab.editorSession !== null) {
        const snapshot = this.activeEditorKey === tab.key ? this.editor?.getSnapshot() : null;
        const editorRevision = snapshot?.noteId === tab.key ? snapshot.revision : tab.editorRevision;
        if (this.editor?.markSaved(tab.editorSession, editorRevision)) {
          this.editor.reloadIfClean(tab.editorSession, document.content);
        }
      }
      session.applyAcceptedMutation(document, expectedLocalRevision);
      this.unresolvedConflicts.delete(tab.noteId);
      if (!tabIsCurrent()) return;
      this.state.notes.set(tab.noteId, document.meta);
    } else if (response.outcome.state === "conflict") {
      const { content: aside } = await client.openConflictDraft(tab.noteId, response.outcome.draft.draftId);
      if (!this.isCurrentTab(tab, identity, client) || tab.session !== session) return;
      this.adoptConflict(tab, session, response.outcome, aside);
    }
    this.render();
  }

  private async saveSettings(form: SettingsFormValue): Promise<void> {
    const current = this.state.boot?.settings;
    if (current === undefined || this.vaultClient === null) return;
    const next = applySettingsForm(current, form);
    const response = await this.vaultClient.saveSettings({ mutationId: mutationId(), settings: next });
    if (this.state.boot !== null) this.state.boot.settings = response.settings;
    if (this.state.activeOverlay === "settings") this.state.activeOverlay = null;
    this.render();
  }

  private async createNoteWithContent(title: string, markdown: string): Promise<void> {
    const path = uniqueNotePath(title, this.state.notes.values());
    const tab = this.localDraftTab(localDraftId(mutationId()), title, markdown);
    tab.path = path;
    this.state.tabs.push(tab);
    this.state.activeTab = tabIdentity(tab);
    const meta = await this.trackAction((async () => {
      await this.loadLocalDraft(tab);
      return this.promoteLocalDraft(tab, title, path);
    })());
    if (meta === null) throw new Error("The note was not created");
  }

  private dispatch(event: ViewEvent): void {
    if (this.disposed || this.transitioningVault && event.type !== "vault.switch") return;
    if (this.state.recall?.step === "choosing" && (event.type === "tab.activate" || event.type === "command.run")) this.endRecall();
    switch (event.type) {
      case "vault.switch": {
        this.runAsync(this.boot(event.vaultId), "Load failed", false);
        return;
      }
      case "search.open": {
        this.openRecall({ overNote: this.state.tabs.length > 0, focus: true });
        return;
      }
      case "search.hitOpen": {
        this.runAsync(this.openSearchHit(event.hit), "Search result could not be opened");
        return;
      }
      case "search.recentOpen": {
        this.runAsync(this.openRecentNote(event.noteId), "Open failed");
        return;
      }
      case "find.open": {
        this.captureOverlayReturn();
        this.state.activeOverlay = "find";
        this.state.findIndex = 0;
        this.setFindHighlights(this.editor?.find(this.state.findQuery) ?? [], 0);
        this.render();
        return;
      }
      case "find.input": {
        this.state.findQuery = event.query;
        this.state.findIndex = 0;
        const matches = this.editor?.find(event.query) ?? [];
        const match = matches[0];
        this.setFindHighlights(matches, 0);
        if (match !== undefined) this.editor?.revealFindMatch(match);
        this.render();
        return;
      }
      case "find.move": {
        const matches = this.editor?.find(this.state.findQuery) ?? [];
        if (matches.length === 0) return;
        this.state.findIndex = (this.state.findIndex + event.direction + matches.length) % matches.length;
        const match = matches[this.state.findIndex];
        this.setFindHighlights(matches, this.state.findIndex);
        if (match !== undefined) this.editor?.revealFindMatch(match);
        this.render();
        return;
      }
      case "find.close": {
        if (this.state.activeOverlay === "find") this.state.activeOverlay = null;
        this.clearFindHighlights();
        this.render();
        this.restoreOverlayReturn();
        return;
      }
      case "find.select": {
        const matches = this.editor?.find(this.state.findQuery) ?? [];
        this.state.findIndex = matches.findIndex((match) => match.from === event.match.from && match.to === event.match.to);
        this.setFindHighlights(matches, this.state.findIndex);
        this.editor?.revealFindMatch(event.match);
        this.render();
        return;
      }
      case "outline.select": {
        this.editor?.revealOutlineHeading(event.heading);
        return;
      }
      case "auth.capability": {
        this.state.authCapability = event.value;
        return;
      }
      case "auth.login": {
        this.runAsync(this.performPasskeyAction("login"), "Sign in failed", false);
        return;
      }
      case "auth.enroll": {
        this.runAsync(this.performPasskeyAction("enroll"), "Passkey registration failed", false);
        return;
      }
      case "auth.logout": {
        this.runAsync(this.logout(), "Lock session failed", false);
        return;
      }
      case "storage.persist": {
        this.runAsync(this.requestPersistentStorage(), "Storage permission request failed");
        return;
      }
      case "command.open": {
        this.captureOverlayReturn();
        this.clearFindHighlights();
        this.state.activeOverlay = "command";
        this.state.commandFilter = "";
        this.state.commandHits = null;
        this.state.commandIndex = 0;
        this.cancelCommandSearch();
        this.render();
        return;
      }
      case "command.filter": {
        this.state.commandFilter = event.query;
        this.state.commandIndex = 0;
        this.scheduleCommandSearch();
        this.render();
        return;
      }
      case "command.move": {
        const count = paletteEntries(this.state, commandItems(this.state)).length;
        if (count === 0) return;
        this.state.commandIndex = (Math.min(this.state.commandIndex, count - 1) + event.delta + count) % count;
        this.render();
        return;
      }
      case "command.run": {
        this.executeCommand(event.id);
        return;
      }
      case "dialog.submit": {
        this.runAsync(this.submitNoteDialog(), "Action failed");
        return;
      }
      case "settings.submit": {
        this.runAsync(this.saveSettings(event.settings), "Settings failed");
        return;
      }
      case "overlay.close": {
        this.runAsync(this.closeOverlays(), "Local recovery storage failed");
        return;
      }
      case "context.close": {
        this.state.contextMenu = null;
        this.render();
        return;
      }
      case "context.open": {
        this.state.contextMenu = { noteId: event.noteId, x: event.x, y: event.y };
        this.render();
        return;
      }
      case "tab.activate": {
        this.runAsync(this.activateTab(event.tab), "Open failed");
        return;
      }
      case "tab.close": {
        this.runAsync(this.closeTab(event.tab), "Close failed");
        return;
      }
      case "note.open": {
        this.runAsync(this.openNote(event.noteId), "Open failed");
        return;
      }
      case "note.retry": {
        this.runAsync(this.retryNote(event.noteId), "Retry failed");
        return;
      }
      case "localDraft.open": {
        this.runAsync(this.openLocalDraft(event.localDraftId), "Open failed");
        return;
      }
      case "workspace.requestOwnership": {
        if (this.lockName !== null && !this.state.workspaceLockUnavailable) requestWorkspaceTransfer(this.lockName);
        return;
      }
      case "note.delete": {
        if (!this.acceptsWorkspaceEdits()) return;
        const current = activeTab(this.state);
        const id = event.noteId ?? (current?.kind === "saved" ? current.noteId : undefined);
        if (id !== undefined) { this.state.noteDialog = { kind: "delete", noteId: id }; this.render(); }
        return;
      }
      case "note.pin": {
        if (!this.acceptsWorkspaceEdits()) return;
        const current = activeTab(this.state);
        const id = event.noteId ?? (current?.kind === "saved" ? current.noteId : undefined);
        if (id !== undefined) this.runAsync(this.togglePin(id), "Pin failed");
        return;
      }
      case "reading.toggle": {
        this.state.readingMode = !this.state.readingMode;
        this.render();
        return;
      }
      case "focus.toggle": {
        this.toggleFocusMode();
        return;
      }
      case "theme.toggle": {
        const theme = nextTheme(this.state.theme);
        window.localStorage.setItem(THEME_STORAGE_KEY, theme);
        this.state.theme = theme;
        document.documentElement.dataset["theme"] = theme;
        this.render();
        return;
      }
      case "revisions.open": {
        this.runAsync(this.commandRevisions(), "Revisions failed");
        return;
      }
      case "tags.suggest": {
        this.runAsync(this.suggestTags(), "Tag suggestions failed");
        return;
      }
      case "tags.close": {
        this.cancelTagSuggestions();
        this.render();
        return;
      }
      case "tags.apply": {
        this.runAsync(this.applySuggestedTag(event.tag), "Tag could not be applied");
        return;
      }
      case "revisions.select": {
        this.runAsync(this.selectRevision(event.eventId), "Revision failed");
        return;
      }
      case "revisions.restore": {
        this.runAsync(this.restoreSelectedRevision(), "Restore failed");
        return;
      }
      case "revisions.branch": {
        this.runAsync(this.branchFromSelectedRevision(), "Branch failed");
        return;
      }
      case "continued.dismiss": {
        this.state.continuedNotes.delete(event.noteId);
        this.render();
        return;
      }
      case "start.retry": {
        void this.start();
        return;
      }
      case "draft.export": {
        this.exportActiveDraft();
        return;
      }
      case "draft.recreate": {
        this.runAsync(this.recreateUnavailableDraft(), "Recreate failed");
        return;
      }
      case "render.request": {
        this.render();
        return;
      }
    }
  }

  private toggleFocusMode(): void {
    this.state.focusMode = !this.state.focusMode;
    this.render();
  }

  private executeCommand(id: CommandId): void {
    if (this.state.activeOverlay === "command") {
      this.state.activeOverlay = null;
      this.hunt = null;
    }
    this.render();
    if (["save", "pin", "reopen", "reading", "focus", "source"].includes(id)) this.restoreOverlayReturn();
    switch (id) {
      case "create": {
        if (!this.acceptsWorkspaceEdits()) break;
        this.runAsync(this.commandCreate(), "Create failed");
        break;
      }
      case "save": {
        if (!this.acceptsWorkspaceEdits()) break;
        this.runAsync(this.manualSave(), "Save failed");
        break;
      }
      case "rename": {
        if (!this.acceptsWorkspaceEdits()) break;
        const tab = activeTab(this.state);
        if (tab?.kind === "saved") this.editorMount.querySelector<HTMLElement>(".document-title")?.click();
        break;
      }
      case "close": {
        const tab = activeTab(this.state);
        if (tab !== undefined) this.runAsync(this.closeTab(tabIdentity(tab)), "Close failed");
        break;
      }
      case "delete": {
        if (!this.acceptsWorkspaceEdits()) break;
        const tab = activeTab(this.state);
        if (tab?.kind === "saved") this.dispatch({ type: "note.delete", noteId: tab.noteId });
        break;
      }
      case "pin": {
        if (!this.acceptsWorkspaceEdits()) break;
        const tab = activeTab(this.state);
        if (tab?.kind === "saved") this.runAsync(this.togglePin(tab.noteId), "Pin failed");
        break;
      }
      case "reopen": {
        this.reopenClosed();
        break;
      }
      case "reading": {
        this.state.readingMode = !this.state.readingMode;
        this.render();
        break;
      }
      case "focus": {
        this.toggleFocusMode();
        break;
      }
      case "search": {
        this.dispatch({ type: "search.open" });
        break;
      }
      case "find": {
        this.dispatch({ type: "find.open" });
        break;
      }
      case "revisions":
      case "restore": {
        this.runAsync(this.commandRevisions(), "Revisions failed");
        break;
      }
      case "settings": {
        this.state.activeOverlay = "settings";
        this.render();
        break;
      }
      case "source": {
        this.toggleSourceMode();
        break;
      }
    }
  }

  private reopenClosed(): void {
    const closed = this.state.closedTabs.shift();
    if (closed === undefined) return;
    const tab = tabFromWorkspace(closed);
    this.state.tabs.push(tab);
    if (tab.kind === "saved") this.touchRecent(tab.noteId);
    this.runAsync(this.activateTab(tabIdentity(tab)), "Open failed");
  }

  private toggleSourceMode(): void {
    const tab = activeTab(this.state);
    if (tab === undefined) return;
    tab.sourceMode = !tab.sourceMode;
    this.editor?.setMode(tab.sourceMode ? "source" : "live");
    this.persistWorkspace();
    this.render();
  }

  private async prefetchAssets(tab: Tab, source: string): Promise<void> {
    this.abortAssetLoads();
    const task = tab.kind === "saved" && tab.session !== null
      ? this.documents.for(tab.noteId).beginTask(tab.session)
      : null;
    const localController = task === null ? new AbortController() : null;
    const signal = task?.signal ?? localController?.signal;
    if (signal === undefined) return;
    this.assetTask = task;
    this.localAssetController = localController;
    const key = tab.key;
    const generation = this.bootGeneration;
    const names = embeddedAssetNames(source);
    if (!document.hidden) await waitForAnimationFrame(signal);
    if (signal.aborted || generation !== this.bootGeneration || activeTab(this.state)?.key !== key) return;
    const visible = new Set(this.editor?.visibleWikiImageNames().map(assetName));
    try {
      const client = this.vaultClient;
      if (client === null) return;
      const visibleMissing: string[] = [];
      const missing: string[] = [];
      for (const name of names) {
        const url = this.assetScope.get(name);
        if (url === undefined) (visible.has(name) ? visibleMissing : missing).push(name);
        else {
          this.assetScope.delete(name);
          this.assetScope.set(name, url);
        }
      }
      const isCurrent = () => !signal.aborted && generation === this.bootGeneration && activeTab(this.state)?.key === key;
      const deliver = (completion: () => void) => {
        if (!isCurrent()) return false;
        if (task !== null) return task.deliver(completion);
        completion();
        return true;
      };
      const orderedMissing = [...visibleMissing, ...missing];
      for (let start = 0; start < orderedMissing.length; start += ASSET_PREFETCH_CONCURRENCY) {
        const batch = orderedMissing.slice(start, start + ASSET_PREFETCH_CONCURRENCY);
        const loaded = await Promise.all(batch.map(async (name) => {
          try {
            return { name, blob: await client.loadAsset(name, signal) };
          } catch (error) {
            if (!signal.aborted) logClientEvent("warn", "client.asset", { error: errorSummary(error) });
            return null;
          }
        }));
        let changed = false;
        if (!deliver(() => {
          for (const entry of loaded) {
            if (entry === null) continue;
            this.assetScope.set(entry.name, URL.createObjectURL(entry.blob));
            changed = true;
          }
          if (!changed) return;
          this.evictAssetsBeyondLimit(names);
          this.assetScopeRevision += 1;
          this.editor?.updateConfiguration(this.editorConfig());
        })) return;
      }
    } finally {
      task?.finish();
      if (this.assetTask === task) this.assetTask = null;
      if (this.localAssetController === localController) this.localAssetController = null;
    }
  }

  private evictAssetsBeyondLimit(keep: ReadonlySet<string>): void {
    for (const [name, url] of this.assetScope) {
      if (this.assetScope.size <= ASSET_CACHE_LIMIT) return;
      if (keep.has(name)) continue;
      URL.revokeObjectURL(url);
      this.assetScope.delete(name);
    }
  }

  private resolveAssetUrl(name: string): string | null {
    for (const known of [assetName(name), assetName(decodedPath(name))]) {
      const url = known === null ? undefined : this.assetScope.get(known);
      if (url !== undefined) return url;
    }
    return null;
  }

  private abortAssetLoads(): void {
    this.assetTask?.cancel();
    this.assetTask = null;
    this.localAssetController?.abort();
    this.localAssetController = null;
  }

  private clearAssetScope(): void {
    this.abortAssetLoads();
    if (this.assetScope.size > 0) this.assetScopeRevision += 1;
    for (const url of this.assetScope.values()) URL.revokeObjectURL(url);
    this.assetScope.clear();
  }

  private touchRecent(id: string): void {
    if (!this.state.notes.has(id)) return;
    this.state.recent = [id, ...this.state.recent.filter((item) => item !== id)].slice(0, 50);
    this.scheduleWorkspaceSave();
  }

  private filteredCommands() {
    return commandItems(this.state);
  }

  private viewActions(): ViewActions {
    return {
      dispatch: (event) => this.dispatch(event),
      commandItems: () => this.filteredCommands(),
      findMatches: () => this.editor?.find(this.state.findQuery) ?? [],
      outline: () => this.editor?.outline() ?? { headings: [], complete: true },
      activeHeadingFrom: this.activeOutlineHeadingFrom,
      tagControls: (tab) => this.tagFeature?.renderNoteTags(this.state, (event) => this.dispatch(event), tab) ?? null,
    };
  }

  private updateActiveOutlineHeading(heading: OutlineHeading | null): void {
    this.activeOutlineHeadingFrom = heading?.from ?? null;
    let activeRow: HTMLButtonElement | null = null;
    for (const row of this.root.querySelectorAll<HTMLButtonElement>(".outline-row")) {
      if (row.dataset["headingFrom"] === String(this.activeOutlineHeadingFrom)) {
        row.setAttribute("aria-current", "location");
        activeRow = row;
      } else {
        row.removeAttribute("aria-current");
      }
    }
    activeRow?.scrollIntoView({ block: "nearest" });
  }

  private notify(message: string): void {
    if (this.disposed) return;
    this.state.notice = message;
    this.render();
    if (this.noticeTimer !== undefined) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      this.noticeTimer = undefined;
      if (this.state.notice === message) {
        this.state.notice = null;
        this.render();
      }
    }, 2400);
  }

  private notifyStorageFailure(error: unknown): void {
    logClientEvent("error", "client.storage", { error: errorSummary(error) });
    measureFailure("web.storage", errorCode(error));
    this.notify("Local recovery storage failed. Export your draft before closing this tab.");
  }

  private exportActiveDraft(): void {
    const tab = activeTab(this.state);
    if (tab === undefined) return;
    const source = tab.kind === "local-draft"
      ? tab.session?.exportSource() ?? tab.draft
      : tab.session === null ? tab.draft : tab.session.exportSource();
    if (source === null) return;
    const filename = (tab.path || `${tab.title || "untitled"}.md`).replace(/[\\/?%*:|"<>]/g, "-");
    const url = URL.createObjectURL(new Blob([source], { type: "text/markdown;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  private async recreateUnavailableDraft(): Promise<void> {
    if (!this.acceptsWorkspaceEdits()) return;
    const original = activeTab(this.state);
    if (original?.kind !== "saved" || original.session?.state.status !== "unavailable" ||
      original.session.state.reason.kind !== "unresolved" || original.session.state.draft === null ||
      this.identity === null) return;
    const recovered = original.session.state.draft;
    const local = this.localDraftTab(localDraftId(mutationId()), original.title, recovered.source);
    local.path = original.path;
    local.selection = recovered.selection;
    const index = this.state.tabs.indexOf(original);
    this.state.tabs.splice(index + 1, 0, local);
    this.state.activeTab = tabIdentity(local);
    await this.loadLocalDraft(local);
    const copied = await local.session!.persist();
    if (!copied) throw new Error("Could not checkpoint recreated draft locally");
    const identity = { ...this.identity, noteId: original.noteId };
    const cleared = await this.journal.get().clearCheckpoint(
      identity,
      this.workspaceId,
      original.noteId,
      recovered.localRevision,
      recovered.mutationId,
    );
    if (!cleared) {
      this.notify("The original recovery copy changed; both drafts are preserved.");
      return;
    }
    original.session.close();
    this.state.tabs.splice(this.state.tabs.indexOf(original), 1);
    this.render();
  }

  private runAsync(promise: Promise<unknown>, message: string, track = true): void {
    const handled = promise.catch((error: unknown) => {
      if (error instanceof V2ApiError && error.kind?.code === "auth_required") {
        void this.lockForAuthentication();
        return;
      }
      logClientEvent("error", "client.error", { error: errorSummary(error), message });
      measureFailure("web.action", errorCode(error), 0, errorPlace(error));
      this.notify(message);
    });
    if (track) this.trackAction(handled);
    else void handled;
  }

  private async closeOverlays(): Promise<void> {
    this.revisionRequestToken += 1;
    this.clearFindHighlights();
    this.state.activeOverlay = null;
    this.state.revisionSelectedEventId = null;
    this.state.revisionDocument = null;
    this.state.noteDialog = null;
    this.state.contextMenu = null;
    if (this.state.activeTab === null && this.state.recall === null) this.showHome();
    this.render();
    this.restoreOverlayReturn();
  }

  private hasOverlay(): boolean {
    return this.state.activeOverlay !== null || this.state.noteDialog !== null || this.state.contextMenu !== null;
  }

  private captureOverlayReturn(): void {
    if (this.overlayReturn !== null) return;
    const element = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const tab = activeTab(this.state);
    const snapshot = this.editor?.getSnapshot();
    this.overlayReturn = {
      element,
      tab,
      editorFocused: element !== null && this.editorMount.contains(element),
      selection: snapshot?.selection ?? tab?.selection ?? null,
    };
  }

  private setFindHighlights(matches: ReturnType<EditorHandle["find"]>, selectedIndex: number): void {
    const selected = matches[selectedIndex] ?? null;
    this.editor?.setFindHighlights({ matches, selected });
  }

  private clearFindHighlights(): void {
    this.editor?.setFindHighlights({ matches: [], selected: null });
  }

  private restoreOverlayReturn(): void {
    const target = this.overlayReturn;
    this.overlayReturn = null;
    if (target === null) return;
    if (target.editorFocused && target.tab !== undefined && activeTab(this.state) === target.tab && target.selection !== null) {
      this.editor?.revealSelection(target.selection);
      this.editor?.focus();
      return;
    }
    if (target.element?.isConnected) target.element.focus();
  }

  private async performPasskeyAction(action: "login" | "enroll"): Promise<void> {
    if (this.state.authBusy !== null) return;
    const capability = action === "enroll" && this.state.authRequired
      ? this.state.authCapability.trim()
      : undefined;
    this.state.authBusy = action;
    this.state.authError = null;
    this.render();
    try {
      if (action === "login") await this.services.passkeys.login();
      else await this.services.passkeys.enroll(capability === "" ? undefined : capability);
      this.state.authCapability = "";
      this.state.authRequired = false;
      if (this.state.boot === null) await this.start();
      else this.notify("Passkey registered");
    } catch (error) {
      this.state.authError = error instanceof Error ? error.message : String(error);
    } finally {
      this.state.authBusy = null;
      this.render();
    }
  }

  private async logout(): Promise<void> {
    if (this.state.authBusy !== null) return;
    this.cancelTagSuggestions();
    this.state.authBusy = "logout";
    this.transitioningVault = true;
    this.configureActiveEditor(true);
    this.render();
    try {
      await this.drainInFlightActions();
      if (this.identity !== null) await this.flushOutgoingWorkspace(this.identity);
      await this.services.passkeys.logout();
      this.eventSubscription?.close();
      this.eventSubscription = null;
      this.cancelAutoSaves();
      this.transitioningVault = false;
      this.state.boot = null;
      this.state.authRequired = true;
      this.state.authError = null;
      this.render();
    } catch (error) {
      this.transitioningVault = false;
      this.configureActiveEditor(false);
      throw error;
    } finally {
      this.state.authBusy = null;
      this.render();
    }
  }

  private async lockForAuthentication(): Promise<void> {
    if (this.disposed || this.state.authRequired) return;
    this.cancelTagSuggestions();
    this.captureActiveEditor();
    const identity = this.identity;
    const pending = identity === null ? Promise.resolve() : this.flushOutgoingWorkspace(identity);
    this.state.authRequired = true;
    this.state.authBusy = null;
    this.state.authError = null;
    this.state.boot = null;
    this.closePhotos();
    this.state.activeOverlay = null;
    this.state.noteDialog = null;
    this.state.contextMenu = null;
    this.eventSubscription?.close();
    this.eventSubscription = null;
    this.cancelAutoSaves();
    this.transitioningVault = false;
    this.render();
    try {
      await pending;
    } catch (error) {
      this.state.authError = `Recovery state could not be flushed: ${error instanceof Error ? error.message : String(error)}`;
      this.render();
    }
  }

  private async requestPersistentStorage(): Promise<void> {
    this.state.storagePersisted = await this.services.storage.requestPersistent();
    this.render();
  }

}

function blankWorkspace(identity: ServerIdentity, workspace: WorkspaceId): WorkspaceState {
  return {
    formatVersion: 1,
    serverInstanceId: identity.serverInstanceId,
    vaultId: identity.vaultId,
    workspaceId: workspace,
    tabs: [],
    activeTab: null,
    closedTabs: [],
    pinnedNoteIds: [],
    recentNoteIds: [],
    searchHistory: [],
    savedAtMs: 0,
  };
}

function uniqueNotePath(title: string, notes: Iterable<{ path: string }>): string {
  const base = slugifyTitle(title);
  const existing = new Set([...notes].map((note) => note.path.toLowerCase()));
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? "" : `-${index}`;
    const path = `${base}${suffix}.md`;
    if (!existing.has(path.toLowerCase())) return path;
  }
}

function renamedPath(currentPath: string, title: string, notes: Iterable<V2NoteMeta>, except: string): string {
  const slash = currentPath.lastIndexOf("/");
  const directory = slash === -1 ? "" : currentPath.slice(0, slash + 1);
  const base = slugifyTitle(title);
  const existing = new Set([...notes].filter((note) => note.noteId !== except).map((note) => note.path.toLowerCase()));
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? "" : `-${index}`;
    const path = `${directory}${base}${suffix}.md`;
    if (!existing.has(path.toLowerCase())) return path;
  }
}

function slugifyTitle(title: string): string {
  return title.trim().toLowerCase().replaceAll(/["']/g, "").replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-+|-+$/g, "") || "untitled";
}

function identityOfWorkspace(tab: WorkspaceState["tabs"][number]): TabIdentity {
  return tab.kind === "saved" ? { kind: "saved", noteId: toNoteId(tab.noteId) } : tab;
}

function identityOfWorkspaceIdentity(tab: NonNullable<WorkspaceState["activeTab"]>): TabIdentity {
  return tab.kind === "saved" ? { kind: "saved", noteId: toNoteId(tab.noteId) } : tab;
}

function mutationId(): string {
  const value = globalThis.crypto?.randomUUID();
  if (value === undefined) throw new Error("Secure random mutation identity is unavailable");
  return value;
}

function selectionWithin(selection: SavedTab["selection"], sourceLength: number): SavedTab["selection"] {
  if (selection === null) return null;
  return {
    anchor: Math.max(0, Math.min(sourceLength, selection.anchor)),
    head: Math.max(0, Math.min(sourceLength, selection.head)),
  };
}

function sameSelection(left: { anchor: number; head: number } | null, right: { anchor: number; head: number } | null): boolean {
  return left?.anchor === right?.anchor && left?.head === right?.head;
}

function errorSummary(error: unknown): Record<string, unknown> {
  return error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) };
}

export function startApp(root: HTMLElement): TansuApp {
  const app = new TansuApp(root);
  app.bindGlobalEvents();
  void app.start();
  return app;
}
