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
  const select = (anchor: number, head = anchor) => view.dispatch({ selection: { anchor, head } });
  const snapshot = () => editor.getSessionSnapshot(session);
  return { editor, select, snapshot };
}

describe("formatting the selection", () => {
  afterEach(() => {
    while (disposers.length > 0) disposers.pop()!();
  });

  it("changes only the formatted range and reselects the text", () => {
    const { editor, select, snapshot } = mounted("say hello now");
    select(4, 9);
    editor.formatSelection("bold");
    expect(snapshot()).toMatchObject({ source: "say **hello** now", selection: { anchor: 6, head: 11 }, dirty: true });

    editor.formatSelection("bold");
    expect(snapshot()).toMatchObject({ source: "say hello now", selection: { anchor: 4, head: 9 } });

    editor.undo();
    expect(snapshot().source).toBe("say **hello** now");
    editor.undo();
    expect(snapshot().source).toBe("say hello now");
  });

  it("applies each format command to a repeated word in the middle of the note", () => {
    const cases: Array<[Parameters<ReturnType<typeof mounted>["editor"]["formatSelection"]>[0], string]> = [
      ["bold", "ab **ab** ab"],
      ["italic", "ab *ab* ab"],
      ["strikethrough", "ab ~~ab~~ ab"],
      ["highlight", "ab ==ab== ab"],
    ];
    for (const [command, expected] of cases) {
      const { editor, select, snapshot } = mounted("ab ab ab");
      select(3, 5);
      editor.formatSelection(command);
      expect(snapshot().source).toBe(expected);
    }
  });

  it("turns the cursor line into a heading", () => {
    const { editor, select, snapshot } = mounted("intro\nbody\nend");
    select(8);
    editor.formatSelection("heading");
    expect(snapshot()).toMatchObject({ source: "intro\n# body\nend", selection: { anchor: 10, head: 10 } });
  });

  it("makes no change when the format result equals the source", () => {
    const { editor, select, snapshot } = mounted("a\n\n\n\nb");
    select(1, 5);
    editor.formatSelection("bold");
    expect(snapshot()).toMatchObject({ source: "a\n\n\n\nb", dirty: false, revision: 0 });
  });

  it("ignores formatting in a read-only session", () => {
    const { editor, select, snapshot } = mounted("hello", true);
    select(0, 5);
    editor.formatSelection("bold");
    expect(snapshot().source).toBe("hello");
  });
});

describe("tag edits", () => {
  afterEach(() => {
    while (disposers.length > 0) disposers.pop()!();
  });

  it("change only the frontmatter, so a cursor in the body stays on its text", async () => {
    const created = mounted("# Title\n\nbody text");
    created.select(13);
    await expect(created.editor.addTag("x")).resolves.toStrictEqual({ kind: "applied" });
    expect(created.snapshot()).toMatchObject({
      source: "---\ntags: [x]\n---\n# Title\n\nbody text",
      selection: { anchor: 31, head: 31 },
    });

    const extended = mounted("---\ntags: [a]\n---\n\nbody");
    extended.select(23);
    await expect(extended.editor.addTag("b")).resolves.toStrictEqual({ kind: "applied" });
    expect(extended.snapshot()).toMatchObject({
      source: "---\ntags: [a, b]\n---\n\nbody",
      selection: { anchor: 26, head: 26 },
    });

    extended.editor.undo();
    expect(extended.snapshot()).toMatchObject({ source: "---\ntags: [a]\n---\n\nbody", selection: { anchor: 23, head: 23 } });
  });
});
