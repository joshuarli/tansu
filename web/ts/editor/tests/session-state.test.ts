import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createCodeMirrorEditor } from "../codemirror-adapter.js";

const disposers: (() => void)[] = [];

function mounted(source: string) {
  const container = document.createElement("div");
  document.body.append(container);
  const editor = createCodeMirrorEditor(container);
  const session = editor.createSession("note", source);
  editor.attachSession(session);
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
  disposers.push(() => {
    editor.dispose();
    container.remove();
  });
  const type = (at: number, text: string) => view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.type" });
  return { editor, session, view, type, snapshot: () => editor.getSessionSnapshot(session) };
}

describe("session saved state", () => {
  afterEach(() => {
    while (disposers.length > 0) disposers.pop()!();
  });

  it("clears dirty only for the revision that was saved", () => {
    const { editor, session, type, snapshot } = mounted("note");
    type(4, "!");
    const saving = snapshot().revision;
    type(5, "?");

    expect(editor.markSaved(session, saving)).toBeFalsy();
    expect(snapshot()).toMatchObject({ source: "note!?", dirty: true });

    expect(editor.markSaved(session, snapshot().revision)).toBeTruthy();
    expect(snapshot()).toMatchObject({ source: "note!?", dirty: false });
  });

  it("reloads only a clean session and starts a fresh undo history", () => {
    const { editor, session, type, snapshot } = mounted("note");
    type(4, "!");
    expect(editor.reloadIfClean(session, "external")).toMatchObject({ kind: "dirty" });
    expect(snapshot().source).toBe("note!");

    editor.markSaved(session, snapshot().revision);
    expect(editor.reloadIfClean(session, "note!")).toMatchObject({ kind: "unchanged" });
    expect(editor.reloadIfClean(session, "external")).toMatchObject({ kind: "reloaded" });
    expect(snapshot()).toMatchObject({ source: "external", dirty: false });
    editor.undo();
    expect(snapshot().source).toBe("external");
  });
});

describe("position reveal bounds", () => {
  afterEach(() => {
    while (disposers.length > 0) disposers.pop()!();
  });

  it("accepts positions from the start to the end of the document and refuses others", () => {
    const { editor } = mounted("# One\n\nbody");
    const end = 11;
    expect(editor.revealSelection({ anchor: 0, head: end })).toBeTruthy();
    expect(editor.revealSelection({ anchor: end, head: 0 })).toBeTruthy();
    expect(editor.revealSelection({ anchor: -1, head: 2 })).toBeFalsy();
    expect(editor.revealSelection({ anchor: 2, head: -1 })).toBeFalsy();
    expect(editor.revealSelection({ anchor: end + 1, head: 2 })).toBeFalsy();
    expect(editor.revealSelection({ anchor: 2, head: end + 1 })).toBeFalsy();
    expect(editor.revealSelection({ anchor: 1.5, head: 2 })).toBeFalsy();

    const heading = (from: number) => ({ level: 1, line: 1, text: "One", from, to: from });
    expect(editor.revealOutlineHeading(heading(0))).toBeTruthy();
    expect(editor.revealOutlineHeading(heading(end))).toBeTruthy();
    expect(editor.revealOutlineHeading(heading(-1))).toBeFalsy();
    expect(editor.revealOutlineHeading(heading(end + 1))).toBeFalsy();
    expect(editor.revealOutlineHeading(heading(0.5))).toBeFalsy();

    expect(editor.revealFindMatch({ from: 0, to: end })).toBeTruthy();
    expect(editor.revealFindMatch({ from: 3, to: 3 })).toBeTruthy();
    expect(editor.revealFindMatch({ from: -1, to: 2 })).toBeFalsy();
    expect(editor.revealFindMatch({ from: 0, to: end + 1 })).toBeFalsy();
    expect(editor.revealFindMatch({ from: 4, to: 3 })).toBeFalsy();
  });

  it("keeps the cursor out of a hidden frontmatter block when revealing a selection inside it", () => {
    const { editor, view } = mounted("---\ntags: [a]\n---\n\nbody\n");

    expect(editor.revealSelection({ anchor: 6, head: 6 })).toBeTruthy();
    expect(view.state.selection.main.head).toBe(19);
  });
});
