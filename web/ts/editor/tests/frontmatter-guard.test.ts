import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createCodeMirrorEditor } from "../codemirror-adapter.js";

const disposers: (() => void)[] = [];

function mounted(source: string, readOnly = false) {
  const container = document.createElement("div");
  document.body.append(container);
  const editor = createCodeMirrorEditor(container, { readOnly });
  const session = editor.createSession("note", source, { readOnly });
  editor.attachSession(session);
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
  disposers.push(() => {
    editor.dispose();
    container.remove();
  });
  const edit = (from: number, to: number, insert: string) => {
    view.dispatch({ changes: { from, to, insert }, userEvent: "input.type" });
    return editor.getSessionSnapshot(session).source;
  };
  return { editor, session, edit };
}

const CLOSED = "---\ntags: [a]\n---\n\nbody\n";

describe("frontmatter edit guard", () => {
  afterEach(() => {
    while (disposers.length > 0) disposers.pop()!();
  });

  it("rejects typing and deleting anywhere inside a closed frontmatter block and its trailing blank lines", () => {
    expect(CLOSED.indexOf("body")).toBe(19);
    for (const [from, to, insert] of [
      [0, 0, "x"],
      [5, 5, "x"],
      [17, 17, "x"],
      [18, 18, "x"],
      [10, 24, ""],
      [3, 4, ""],
      [0, 19, ""],
    ] as const) {
      const { edit } = mounted(CLOSED);
      expect(edit(from, to, insert), `${from}-${to}`).toBe(CLOSED);
    }
  });

  it("accepts edits that start exactly where the frontmatter ends or later", () => {
    expect(mounted(CLOSED).edit(19, 19, "x")).toBe("---\ntags: [a]\n---\n\nxbody\n");
    expect(mounted(CLOSED).edit(19, 23, "BODY")).toBe("---\ntags: [a]\n---\n\nBODY\n");
    expect(mounted(CLOSED).edit(23, 23, "x")).toBe("---\ntags: [a]\n---\n\nbodyx\n");
  });

  it("rejects typing at the end of an unterminated frontmatter block", () => {
    const source = "---\ntags: [a]";
    expect(mounted(source).edit(source.length, source.length, "\n")).toBe(source);
    expect(mounted(source).edit(source.length, source.length, "x")).toBe(source);
  });

  it("rejects an edit that would create frontmatter in a note without it", () => {
    expect(mounted("body\n").edit(0, 0, "---\n")).toBe("body\n");
    expect(mounted("body\n").edit(0, 0, "---\nx: 1\n---\n")).toBe("body\n");
    expect(mounted("body\n").edit(0, 0, "x")).toBe("xbody\n");
  });

  it("accepts a reload that rewrites the frontmatter of a clean session and refuses user edits when read-only", () => {
    const { editor, session } = mounted(CLOSED);
    const next = "---\ntags: [a, b]\n---\n\nbody\n";
    expect(editor.reloadIfClean(session, next)).toMatchObject({ kind: "reloaded" });
    expect(editor.getSessionSnapshot(session).source).toBe(next);

    const readOnly = mounted("body\n", true);
    expect(readOnly.edit(0, 0, "x")).toBe("body\n");
    expect(readOnly.editor.reloadIfClean(readOnly.session, "other\n")).toMatchObject({ kind: "reloaded" });
    expect(readOnly.editor.getSessionSnapshot(readOnly.session).source).toBe("other\n");
  });
});
