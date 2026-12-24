import { vi, expect, describe, it } from "vitest";

import type { CommandItem, ViewEvent } from "./app/events.ts";
import { serverInstanceId, vaultId } from "./app/identity.ts";
import { SETTINGS_LIMITS } from "./app/settings-policy.ts";
import {
  createState,
  tabFromDocument,
  tabFromMeta,
  tabIdentity,
  toNoteId,
  toRevisionEventId,
  type State,
} from "./state.ts";
import type { Settings, V2ConflictDraftDocument, V2NoteMeta, V2RevisionMeta } from "./types.generated.ts";
import { renderApp, renderAuthGate, renderLoading, renderStatusBar, renderSyncStatus } from "./view.ts";
import type { Outline } from "./editor/source-navigation.js";

const VAULT_ID = vaultId("vault-1");

describe("view rendering", () => {
  it("renders loading, empty, loading-note, dirty, saving, and degraded states", () => {
    expect(renderLoading().textContent).toBe("Loading");

    const state = baseState();
    let root = render(state);
    expect(root.textContent).toContain("No note selected");

    const tab = tabFromMeta(note("n1", "one.md", "One"));
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    root = render(state);
    expect(root.textContent).toContain("Loading");

    tab.doc = { meta: note("n1", "one.md", "One", ["alpha"]), content: "# One\n" };
    tab.draft = "# Changed\n";
    tab.dirty = true;
    state.boot!.searchStatus.degraded = true;
    state.boot!.skippedEntries = [{ path: "Bad.md", error: "permission denied" }];
    expect(renderStatusBar(state).textContent).toContain("Unsaved");
    expect(renderStatusBar(state).textContent).toContain("Search degraded");
    expect(renderStatusBar(state).textContent).toContain("1 unreadable file skipped");

    tab.saving = true;
    expect(renderStatusBar(state).textContent).toContain("Saving");
  });

  it.each([
    [false, 0, ""],
    [true, 0, "Offline"],
    [false, 1, "1 note changed only on this device"],
    [true, 2, "Offline · 2 notes changed only on this device"],
  ])("shows how far the server is behind when offline is %s with %i unsent notes", (offline, unsentNotes, text) => {
    const state = baseState();
    state.syncStatus = { offline, unsentNotes };
    expect(renderSyncStatus(state).textContent).toBe(text);
  });

  it("wires floating navigation, tabs, tags, and context menu actions", () => {
    const state = baseState();
    const active = tabFromDocument({
      meta: note("n1", "one.md", "One", ["alpha"]),
      content: "---\ntags:\n  - alpha\n---\n\n# One\n",
    });
    const other = tabFromDocument({ meta: note("n2", "two.md", "Two"), content: "# Two\n" });
    active.dirty = true;
    active.conflict = true;
    state.tabs = [active, other];
    state.activeTab = tabIdentity(active);
    state.notes.set(active.noteId, active.doc!.meta);
    state.pinned.add("n1");
    state.contextMenu = { noteId: toNoteId("n1"), x: 12, y: 24 };
    state.activeOverlay = "search";
    const actions = actionSpies();
    const root = render(state, actions);

    root.querySelector<HTMLSelectElement>(".vault-select")!.value = "vault-1";
    root.querySelector<HTMLSelectElement>(".vault-select")!.dispatchEvent(new Event("change"));
    root.querySelector<HTMLButtonElement>(".recent-search-result")!.click();
    root.querySelector<HTMLButtonElement>('[title="New note"]')!.click();
    root.querySelectorAll<HTMLButtonElement>(".tab-close")[1]!.click();
    root.querySelector<HTMLButtonElement>('[title="Two"]')!.click();
    root
      .querySelector<HTMLButtonElement>('[title="One"]')!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 3, clientY: 4 }));
    root.querySelector<HTMLButtonElement>('[title="View conflict draft"]')!.click();
    root.querySelector<HTMLButtonElement>('[title="Restore conflict draft"]')!.click();
    root.querySelector<HTMLButtonElement>('[title="Unpin note"]')!.click();
    root.querySelector<HTMLButtonElement>('[title="Delete note"]')!.click();

    expectDispatched(actions, { type: "vault.switch", vaultId: VAULT_ID });
    expectDispatched(actions, { type: "search.recentOpen", noteId: toNoteId("n1") });
    expectDispatched(actions, { type: "command.run", id: "create" });
    expectDispatched(actions, { type: "tab.close", tab: tabIdentity(other) });
    expectDispatched(actions, { type: "tab.activate", tab: tabIdentity(other) });
    expectDispatched(actions, { type: "context.open", noteId: toNoteId("n1"), x: 3, y: 4 });
    expectDispatched(actions, { type: "note.pin", noteId: toNoteId("n1") });
    expect(root.querySelector('[title="Rename note"]')).toBeNull();
    expectDispatched(actions, { type: "note.delete", noteId: toNoteId("n1") });
    expect(root.textContent).toContain("Save conflict");
    expect(root.querySelector(".sidebar")).toBeNull();
    expect(root.querySelector(".toolbar")).toBeNull();
    expect(root.querySelector<HTMLButtonElement>(".tab.active")?.title).toBe("One");
  });

  it("opens a custom animated vault menu", () => {
    const state = baseState();
    state.boot!.vaults = [
      { vaultId: "vault-1", name: "Main", error: null },
      { vaultId: "vault-2", name: "Work", error: null },
    ];
    const actions = actionSpies();
    const root = render(state, actions);
    const vaultControl = root.querySelector<HTMLElement>(".vault-control")!;
    const vaultOptions = root.querySelectorAll<HTMLButtonElement>(".vault-option");

    vaultControl.click();
    expect(vaultControl.classList.contains("open")).toBeTruthy();
    expect(vaultControl.getAttribute("aria-expanded")).toBe("true");
    expect([...vaultOptions].map((option) => option.textContent)).toStrictEqual(["Work"]);

    vaultOptions[0]!.click();
    expectDispatched(actions, { type: "vault.switch", vaultId: vaultId("vault-2") });
    expect(root.querySelector<HTMLElement>(".vault-label")!.textContent).toBe("Work");
    expect(vaultControl.classList.contains("open")).toBeFalsy();
  });

  it("renders reading and theme toggles beside the vault picker", () => {
    const state = baseState();
    const actions = actionSpies();
    const root = render(state, actions);
    const controls = root.querySelector<HTMLElement>(".floating-controls")!;
    const reading = controls.querySelector<HTMLButtonElement>(".reading-mode-toggle")!;
    const theme = controls.querySelector<HTMLButtonElement>(".theme-toggle")!;

    expect(controls.querySelector(".vault-control")).not.toBeNull();
    expect(reading.getAttribute("aria-label")).toBe("Switch to reading mode");
    expect(theme.getAttribute("aria-label")).toBe("Switch to dark mode");
    reading.click();
    theme.click();

    expectDispatched(actions, { type: "reading.toggle" });
    expectDispatched(actions, { type: "theme.toggle" });
  });

  it("renders outline and current-note find controls without replacing the editor region", () => {
    const state = baseState();
    const tab = tabFromDocument({ meta: note("n1", "one.md", "One"), content: "# One\nbody\n" });
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    state.activeOverlay = "find";
    state.findQuery = "body";
    const actions = actionSpies();
    actions.outline.mockReturnValue({
      complete: true,
      headings: [{ level: 1, line: 1, text: "One", from: 0, to: 5 }],
    });
    actions.findMatches.mockReturnValue([{ from: 6, to: 10 }]);
    const root = render(state, actions);

    expect(root.querySelector(".outline-row")?.textContent).toBe("One");
    expect(root.querySelector<HTMLInputElement>(".find-bar input")?.value).toBe("body");
    expect(root.querySelector(".find-count")?.textContent).toBe("1 of 1");
    root.querySelector<HTMLButtonElement>(".outline-row")?.click();
    root.querySelector<HTMLButtonElement>(".find-next")?.click();
    expectDispatched(actions, { type: "outline.select", heading: { level: 1, line: 1, text: "One", from: 0, to: 5 } });
    expectDispatched(actions, { type: "find.move", direction: 1 });
    expect(root.querySelector("#editor-mount")).not.toBeNull();
  });

  it("renders the initial passkey enrollment capability gate", () => {
    const state = createState(VAULT_ID);
    state.authRequired = true;
    state.authError = "Credential was rejected";
    const actions = actionSpies();
    const gate = renderAuthGate(state, actions);
    gate.querySelector<HTMLInputElement>("input")!.value = "capability";
    gate.querySelector<HTMLInputElement>("input")!.dispatchEvent(new Event("input", { bubbles: true }));

    expect(gate.textContent).toContain("Credential was rejected");
    expectDispatched(actions, { type: "auth.capability", value: "capability" });
  });

  it("renders reading mode with minimal editing chrome", () => {
    const state = baseState();
    const tab = tabFromDocument({ meta: note("n1", "one.md", "One"), content: "# One\n" });
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    state.readingMode = true;
    state.activeOverlay = "command";
    state.commandFilter = "reading";
    const actions = actionSpies();
    actions.commandItems.mockReturnValue([{ id: "reading", label: "Reading mode" }]);
    const root = render(state, actions);

    expect(root.querySelector(".main")?.className).toContain("reading-mode");
    expect(root.querySelector(".topbar")).not.toBeNull();
    expect(root.querySelector(".toolbar")).toBeNull();
    expect(root.querySelector(".editor-meta")).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-command-id="reading"]')!.click();
    expectDispatched(actions, { type: "command.run", id: "reading" });
  });

  it("shows the mode chip and clears the mode with backspace on empty text", () => {
    const state = baseState();
    state.activeOverlay = "command";
    state.commandFilter = ">";
    const actions = actionSpies();
    const root = render(state, actions);

    expect(root.querySelector(".palette-mode-chip")?.textContent).toBe(">");
    expect(root.querySelector<HTMLInputElement>(".command-input")?.placeholder).toBe("Run an action");
    root.querySelector<HTMLInputElement>(".command-input")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", cancelable: true }),
    );
    expectDispatched(actions, { type: "command.filter", query: "" });
  });

  it("moves the selection with arrows and opens the selected row on enter", () => {
    const state = baseState();
    state.activeOverlay = "command";
    const actions = actionSpies();
    const root = render(state, actions);
    const input = root.querySelector<HTMLInputElement>(".command-input")!;

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    expectDispatched(actions, { type: "command.move", delta: 1 });
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    expectDispatched(actions, { type: "command.run", id: "save" });
  });

  it("shows tab close hint and captures x before editor key handlers", () => {
    const state = baseState();
    const tab = tabFromDocument({ meta: note("n1", "one.md", "One"), content: "# One\n" });
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    const actions = actionSpies();
    const root = render(state, actions);
    document.body.append(root);
    const editorKeydown = vi.fn();
    const editor = document.createElement("div");
    editor.className = "md-editor-content";
    editor.contentEditable = "true";
    editor.addEventListener("keydown", editorKeydown);
    document.body.append(editor);

    try {
      const tabButton = root.querySelector<HTMLButtonElement>(".tab")!;
      const hint = root.querySelector<HTMLElement>(".tab-close-tooltip")!;
      tabButton.dispatchEvent(new MouseEvent("mouseenter", { clientX: 112, clientY: 18 }));
      expect(hint.classList.contains("visible")).toBeTruthy();
      expect(hint.parentElement).toBe(document.body);
      expect(hint.style.left).toBe("112px");
      expect(hint.style.top).toBe("18px");

      tabButton.dispatchEvent(new MouseEvent("mousemove", { clientX: 121, clientY: 34 }));
      expect(hint.style.left).toBe("121px");
      expect(hint.style.top).toBe("34px");

      root.querySelector<HTMLButtonElement>(".tab-close")!.click();
      expectDispatched(actions, { type: "tab.close", tab: tabIdentity(tab) });
      expect(hint.parentElement).toBeNull();
      expect(hint.classList.contains("visible")).toBeFalsy();
      actions.dispatch.mockClear();

      tabButton.dispatchEvent(new MouseEvent("mouseenter", { clientX: 112, clientY: 18 }));
      const closeEvent = new KeyboardEvent("keydown", {
        key: "x",
        bubbles: true,
        cancelable: true,
      });
      editor.dispatchEvent(closeEvent);
      expectDispatched(actions, { type: "tab.close", tab: tabIdentity(tab) });
      expect(closeEvent.defaultPrevented).toBeTruthy();
      expect(editorKeydown).not.toHaveBeenCalled();
    } finally {
      root.remove();
      editor.remove();
    }
  });

  it("renders command, search, revision, settings, conflict, dialog, and notice overlays", () => {
    const state = baseState();
    const revision = revisionMeta(7);
    const noteData = note("n1", "one.md", "One");
    state.notes.set("n1", noteData);
    const tab = tabFromDocument({ meta: noteData, content: "# One\n" });
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    state.commandFilter = "open";
    state.activeOverlay = "command";
    const actions = actionSpies();
    let root = render(state, actions);

    root.querySelector<HTMLInputElement>(".command-input")!.value = "save";
    root.querySelector<HTMLInputElement>(".command-input")!.dispatchEvent(new Event("input"));
    root.querySelector<HTMLButtonElement>(".command-row")!.click();
    expect(actions.commandItems).toHaveBeenCalledWith();

    state.activeOverlay = "search";
    state.searchOverlayQuery = "alpha";
    state.searchOverlayHits = [searchHit(noteData, "hit alpha", [{ startUtf16: 4, endUtf16: 9 }])];
    root = render(state, actions);
    root.querySelector<HTMLInputElement>(".command-input")!.value = "beta";
    root.querySelector<HTMLInputElement>(".command-input")!.dispatchEvent(new Event("input"));
    root.querySelector<HTMLButtonElement>(".search-result-row")!.click();
    expectDispatched(actions, { type: "search.overlayInput", query: "beta" });
    expect(actions.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "search.hitOpen",
      hit: expect.objectContaining({ excerpt: "hit alpha", identity: expect.objectContaining({ noteId: "n1" }) }),
    }));

    state.activeOverlay = "revisions";
    state.revisionNoteId = toNoteId(noteData.noteId);
    state.revisionList = [revision];
    state.revisionSelectedEventId = toRevisionEventId(revision.revision);
    state.revisionDocument = { revision, content: "# Old\n" };
    root = render(state, actions);
    root.querySelector<HTMLButtonElement>(".revision-row")!.click();
    root.querySelector<HTMLInputElement>(".revision-timeline-range")!.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>('[title="Branch from selected revision"]')!.click();
    root.querySelector<HTMLButtonElement>('[title="Restore selected revision"]')!.click();
    expect(root.textContent).toContain("Revision preview");
    expect(root.querySelector(".diff-added")?.textContent).toContain("# Old");
    expect(root.querySelector(".diff-removed")?.textContent).toContain("# One");
    expectDispatched(actions, { type: "revisions.select", eventId: toRevisionEventId(7) });
    expectDispatched(actions, { type: "revisions.branch" });
    expectDispatched(actions, { type: "revisions.restore" });

    state.activeOverlay = "settings";
    state.noteDialog = { kind: "delete", noteId: toNoteId("n1") };
    state.notice = "Saved";
    root = render(state, actions);
    root.querySelector<HTMLButtonElement>('[title="Save settings"]')!.click();
    root.querySelector<HTMLButtonElement>(".note-dialog-panel .danger-button")!.click();
    root.querySelector<HTMLButtonElement>(".overlay-backdrop")!.click();
    expect(root.textContent).toContain("Settings");
    expect(root.textContent).toContain("Saved");
    expectDispatched(actions, { type: "overlay.close" });
    expectDispatched(actions, {
      type: "settings.submit",
      settings: {
        excludedFoldersText: "node_modules",
        autosaveDelayMs: 900,
        undoStackMax: 100,
        imageWebpQuality: 0.8,
      },
    });
    expectDispatched(actions, { type: "dialog.submit" });

    state.activeOverlay = null;
    state.conflictDraft = conflictDocument("n1");
    tab.conflict = true;
    const conflictRoot = render(state, actions);
    expect(conflictRoot.querySelector('[data-key="history-edge:conflict"]')).not.toBeNull();
    expect(conflictRoot.textContent).toContain("Conflict merge");
    expect(conflictRoot.querySelector<HTMLDetailsElement>(".conflict-draft-recovery")?.open).toBeTruthy();
    expect(conflictRoot.querySelector(".conflict-draft-recovery pre")?.textContent).toBe("# Draft\n");
    conflictRoot.querySelector<HTMLButtonElement>('[title="Restore conflict draft"]')!.click();
    conflictRoot.querySelector<HTMLButtonElement>('[title="Save merge against the latest canonical revision"]')!.click();
    expectDispatched(actions, { type: "conflict.restore" });
    expectDispatched(actions, { type: "conflict.merge" });
  });

  it("scrubs revisions in chronological order and aligns inserted and removed lines", () => {
    const state = baseState();
    const noteData = note("n1", "one.md", "One");
    const older = revisionMeta(3);
    const newer = revisionMeta(7);
    const tab = tabFromDocument({ meta: noteData, content: "before\nkeep\nafter\n" });
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    state.activeOverlay = "revisions";
    state.revisionNoteId = toNoteId(noteData.noteId);
    state.revisionList = [newer, older];
    state.revisionSelectedEventId = toRevisionEventId(newer.revision);
    state.revisionDocument = { revision: newer, content: "before\ninserted\nafter\n" };
    const actions = actionSpies();

    const root = render(state, actions);
    const range = root.querySelector<HTMLInputElement>(".revision-timeline-range")!;
    expect(range.getAttribute("aria-label")).toBe("Revision timeline");
    expect(range.max).toBe("1");
    expect(root.querySelectorAll(".revision-row")[0]?.textContent).toContain("revision 3");
    expect(root.querySelector(".diff-added")?.textContent).toContain("inserted");
    expect(root.querySelector(".diff-removed")?.textContent).toContain("keep");
    expect([...root.querySelectorAll(".diff-preview .diff-line")].map((line) =>
      line.classList.contains("diff-removed") ? "removed" : line.classList.contains("diff-added") ? "added" : "other"
    )).toStrictEqual(["removed", "added"]);

    range.value = "0";
    range.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>('[title="Branch from selected revision"]')!.click();

    expectDispatched(actions, { type: "revisions.select", eventId: toRevisionEventId(3) });
    expectDispatched(actions, { type: "revisions.branch" });
  });

  it("bounds large revision diffs while showing additions and removals", () => {
    const state = baseState();
    const noteData = note("n1", "one.md", "One");
    const before = Array.from({ length: 100 }, (_, index) => `before ${index}`).join("\n");
    const after = Array.from({ length: 100 }, (_, index) => `after ${index}`).join("\n");
    const revision = revisionMeta(7);
    const tab = tabFromDocument({ meta: noteData, content: before });
    state.tabs = [tab];
    state.activeTab = tabIdentity(tab);
    state.activeOverlay = "revisions";
    state.revisionNoteId = toNoteId(noteData.noteId);
    state.revisionList = [revision];
    state.revisionSelectedEventId = toRevisionEventId(revision.revision);
    state.revisionDocument = { revision, content: after };

    const root = render(state);
    const diffLines = [...root.querySelectorAll(".diff-preview .diff-line")];
    expect(diffLines).toHaveLength(159);
    expect(diffLines.some((line) => line.classList.contains("diff-removed"))).toBeTruthy();
    expect(diffLines.some((line) => line.classList.contains("diff-added"))).toBeTruthy();
    expect(diffLines.some((line) => line.textContent?.includes("Additional changes omitted"))).toBeTruthy();
  });

  it("bounds the settings inputs with the shared limits", () => {
    const state = baseState();
    state.activeOverlay = "settings";
    const root = render(state, actionSpies());
    const attributes = (title: string) => {
      const field = root.querySelector<HTMLInputElement>(`input[title="${title}"]`)!;
      return { min: field.min, max: field.max, step: field.step };
    };

    expect(attributes("Autosave delay")).toStrictEqual({
      min: String(SETTINGS_LIMITS.autosaveDelayMs.min),
      max: String(SETTINGS_LIMITS.autosaveDelayMs.max),
      step: "",
    });
    expect(attributes("Undo stack")).toStrictEqual({
      min: String(SETTINGS_LIMITS.undoStackMax.min),
      max: String(SETTINGS_LIMITS.undoStackMax.max),
      step: "",
    });
    expect(attributes("Image quality")).toStrictEqual({
      min: String(SETTINGS_LIMITS.imageWebpQuality.min),
      max: String(SETTINGS_LIMITS.imageWebpQuality.max),
      step: String(SETTINGS_LIMITS.imageWebpQuality.step),
    });
  });

  it("shows an inline error and dispatches nothing for an invalid excluded folder", () => {
    const state = baseState();
    state.activeOverlay = "settings";
    const actions = actionSpies();
    const root = render(state, actions);
    root.querySelector<HTMLInputElement>('input[title="Excluded folders"]')!.value = "ok, a/b";
    root.querySelector<HTMLButtonElement>('[title="Save settings"]')!.click();

    expect(root.querySelector(".settings-panel .settings-error")?.textContent).toMatch(/single folder name/);
    expect(actions.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "settings.submit" }));

    root.querySelector<HTMLInputElement>('input[title="Excluded folders"]')!.value = "ok";
    root.querySelector<HTMLButtonElement>('[title="Save settings"]')!.click();
    expect(root.querySelector(".settings-panel .settings-error")?.textContent).toBe("");
    expect(actions.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "settings.submit" }));
  });

  it("shows stored values outside the server range clamped", () => {
    const state = baseState();
    state.activeOverlay = "settings";
    state.boot!.settings = { ...state.boot!.settings, autosaveDelayMs: 0, undoStackMax: 10_000_000 };
    const root = render(state, actionSpies());

    expect(root.querySelector<HTMLInputElement>('input[title="Autosave delay"]')!.value)
      .toBe(String(SETTINGS_LIMITS.autosaveDelayMs.min));
    expect(root.querySelector<HTMLInputElement>('input[title="Undo stack"]')!.value)
      .toBe(String(SETTINGS_LIMITS.undoStackMax.max));
  });

  it("renders empty search and delete dialogs", () => {
    const state = baseState();
    state.notes.set("n1", note("n1", "one.md", "One"));
    state.activeOverlay = "search";
    state.searchOverlayQuery = "no matching note";
    state.noteDialog = { kind: "delete", noteId: toNoteId("n1") };
    const actions = actionSpies();
    const root = render(state, actions);
    expect(root.querySelector(".search-result-row")).toBeNull();
    root.querySelector<HTMLButtonElement>(".danger-button")!.click();
    expectDispatched(actions, { type: "dialog.submit" });

  });

  it("tells the user how many notes search cannot find because they are too large", () => {
    const state = baseState();
    state.activeOverlay = "search";
    state.searchOverlayQuery = "alpha";
    state.searchOverlayHits = [];
    expect(render(state).querySelector(".search-unindexed")).toBeNull();

    state.boot!.searchStatus.unindexedOversizeNotes = 1;
    expect(render(state).querySelector(".search-unindexed")?.textContent)
      .toBe("1 note is too large to search.");

    state.boot!.searchStatus.unindexedOversizeNotes = 3;
    expect(render(state).querySelector(".search-unindexed")?.textContent)
      .toBe("3 notes are too large to search.");
  });

  it("renders search excerpts as text and preserves highlighted ranges", () => {
    const state = baseState();
    state.activeOverlay = "search";
    state.searchOverlayQuery = "quote";
    state.searchOverlayHits = [searchHit(note("n1", "one.md", "One"), '"quote" <tag>', [{ startUtf16: 1, endUtf16: 6 }])];

    const root = render(state);
    const snippet = root.querySelector(".search-snippet")!;

    expect(snippet.textContent).toBe('"quote" <tag>');
    expect(snippet.querySelector("mark")?.textContent).toBe("quote");
    expect(snippet.querySelector("tag")).toBeNull();
  });

  it("keeps search snippets within the matched paragraph and removes a repeated heading", () => {
    const state = baseState();
    state.activeOverlay = "search";
    state.searchOverlayQuery = "Claude";
    const excerpt = "# Claude Search Notes\n\nSearch in Tansu should keep the surrounding text visible.\nA second Claude result makes the result list geometry stable.\nThis fixture covers source context.\n\nAnother paragraph.";
    const headingStart = excerpt.indexOf("Claude");
    const bodyStart = excerpt.indexOf("Claude", headingStart + 1);
    state.searchOverlayHits = [searchHit(
      note("n1", "Claude Search Notes.md", "Claude Search Notes"),
      excerpt,
      [
        { startUtf16: headingStart, endUtf16: headingStart + "Claude".length },
        { startUtf16: bodyStart, endUtf16: bodyStart + "Claude".length },
      ],
    )];

    const root = render(state);
    const snippet = root.querySelector(".search-snippet")!;

    expect(snippet.textContent).toBe("Search in Tansu should keep the surrounding text visible.\nA second Claude result makes the result list geometry stable.\nThis fixture covers source context.");
    expect(snippet.querySelectorAll("mark")).toHaveLength(1);
    expect(snippet.querySelector("mark")?.textContent).toBe("Claude");
  });

  it("does not show a detached note outline when no tab is active", () => {
    const actions = actionSpies();
    actions.outline.mockReturnValue({
      headings: [{ level: 1, line: 1, text: "Previous note", from: 0, to: 15 }],
      complete: true,
    });

    const root = render(baseState(), actions);

    expect(root.querySelector(".note-outline")).toBeNull();
    expect(actions.outline).not.toHaveBeenCalled();
  });
});

function render(state: State, actions = actionSpies()): HTMLElement {
  const root = document.createElement("div");
  root.append(...renderApp(state, actions));
  return root;
}

type ViewActionSpies = {
  dispatch: ReturnType<typeof vi.fn<(event: ViewEvent) => void>>;
  commandItems: ReturnType<typeof vi.fn<() => CommandItem[]>>;
  recentPreview: ReturnType<typeof vi.fn<(noteId: string) => string | null>>;
  findMatches: ReturnType<typeof vi.fn<() => readonly { from: number; to: number }[]>>;
  outline: ReturnType<typeof vi.fn<() => Outline>>;
  activeHeadingFrom: number | null;
  tagControls: ReturnType<typeof vi.fn<() => HTMLElement | null>>;
};

function actionSpies(): ViewActionSpies {
  const commands: CommandItem[] = [{ id: "save", label: "Save note" }];
  return {
    dispatch: vi.fn<(event: ViewEvent) => void>(),
    commandItems: vi.fn<() => CommandItem[]>(() => commands),
    recentPreview: vi.fn<(noteId: string) => string | null>(() => null),
    findMatches: vi.fn<() => readonly { from: number; to: number }[]>(() => []),
    outline: vi.fn<() => Outline>(() => ({ headings: [], complete: true })),
    activeHeadingFrom: null,
    tagControls: vi.fn(() => null),
  };
}

function expectDispatched(actions: ViewActionSpies, event: ViewEvent): void {
  expect(actions.dispatch).toHaveBeenCalledWith(event);
}

function baseState(): State {
  const state = createState(VAULT_ID);
  const notes: V2NoteMeta[] = [];
  state.boot = {
    serverInstanceId: serverInstanceId("server-1"),
    vaults: [{ vaultId: VAULT_ID, name: "Main", error: null }, { vaultId: vaultId("vault-2"), name: "Work", error: null }],
    vault: { vaultId: VAULT_ID, name: "Main", error: null },
    epoch: "epoch-1",
    eventVersion: 0,
    notes,
    settings: settings(),
    searchStatus: { dirty: false, degraded: false, unindexedOversizeNotes: 0 },
    skippedEntries: [],
  };
  return state;
}

function note(noteId: string, path: string, title: string, tags: string[] = []): V2NoteMeta {
  return {
    noteId,
    path,
    title,
    tags,
    revision: 1,
    sourceHash: `blake3-v3:${"a".repeat(64)}`,
    diskHash: `blake3-v2:${"b".repeat(64)}`,
    sourceHashFormatVersion: 3,
    diskHashFormatVersion: 2,
    updatedAtMs: 1,
  };
}

function searchHit(meta: V2NoteMeta, excerpt = meta.title, excerptRanges = [{ startUtf16: 0, endUtf16: meta.title.length }]) {
  return {
    identity: { kind: "canonical" as const, noteId: meta.noteId, revision: meta.revision, sourceHash: meta.sourceHash },
    title: meta.title,
    path: meta.path,
    score: 4,
    excerpt,
    excerptRanges,
    sourceRange: null,
  };
}

function revisionMeta(revision: number): V2RevisionMeta {
  return {
    revision,
    noteId: "n1",
    kind: "save",
    source: "user",
    sourceHash: `blake3-v3:${"c".repeat(64)}`,
    createdAtMs: 1,
  };
}

function conflictDocument(noteId: string): V2ConflictDraftDocument {
  return {
    draft: {
      draftId: 7,
      noteId,
      baseRevision: 1,
      baseSourceHash: `blake3-v3:${"a".repeat(64)}`,
      sourceHash: `blake3-v3:${"d".repeat(64)}`,
      createdAtMs: 1,
    },
    content: "# Draft\n",
  };
}

function settings(): Settings {
  return {
    excludedFolders: ["node_modules"],
    searchTitleWeight: 3,
    searchHeadingWeight: 2,
    searchTagWeight: 2,
    searchContentWeight: 1,
    recencyBoost: 0,
    autosaveDelayMs: 900,
    undoStackMax: 100,
    imageWebpQuality: 0.8,
    searchJournal: false,
  };
}
