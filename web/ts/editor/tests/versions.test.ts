import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodeMirrorEditor, type EditorHandle } from "../codemirror-adapter.js";

const mounted: { editor: EditorHandle; container: HTMLElement }[] = [];

function open(aside: string, inNote: string, readOnly = false) {
  const container = document.createElement("div");
  document.body.append(container);
  const onVersionsSettled = vi.fn();
  const editor = createCodeMirrorEditor(container, { onVersionsSettled });
  mounted.push({ editor, container });
  editor.attachSession(editor.createSession("note", aside, { readOnly }));
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
  const asked = editor.showVersions({ inNote, asideLabel: "Written at 9:14, set aside" });
  const pairs = () => [...container.querySelectorAll(".version-pair")];
  return {
    asked,
    editor,
    onVersionsSettled,
    view,
    pairs: () => pairs().map((pair) => [...pair.querySelectorAll(".version-choice span")].map((text) => text.textContent)),
    source: () => editor.getSnapshot()!.source,
    press: (name: string, index = 0) => {
      const buttons = [...container.querySelectorAll("button")].filter((button) => button.textContent!.startsWith(name));
      buttons[index]!.click();
    },
  };
}

const NOW = "# Beans\n\nBloom the paprika.\n\nFinish with vinegar.\n";
const ASIDE = "# Beans\n\nBloom the paprika.\n\nFinish with lemon.\n";

describe("two versions of a note", () => {
  afterEach(() => {
    for (const { editor, container } of mounted.splice(0)) {
      editor.dispose();
      container.remove();
    }
  });

  it("doubles only the lines that disagree", () => {
    const { asked, pairs, view } = open(ASIDE, NOW);
    expect(asked).toBe(1);
    expect(pairs()).toStrictEqual([["Finish with vinegar.", "Finish with lemon."]]);
    expect([...view.contentDOM.querySelectorAll(".cm-line")].map((line) => line.textContent)).not.toContain("Finish with lemon.");
    expect(view.dom.querySelector(".version-choice small")?.textContent).toBe("In the note now");
  });

  it("keeps the line that is chosen, and takes the choice back", () => {
    const { editor, onVersionsSettled, pairs, press, source } = open(ASIDE, NOW);
    press("In the note now");
    expect(source()).toBe(NOW);
    expect(onVersionsSettled).toHaveBeenCalledTimes(1);
    expect(pairs()).toStrictEqual([]);
    press("Undo");
    expect(source()).toBe(ASIDE);
    expect(pairs()).toHaveLength(1);
    press("Written at 9:14, set aside");
    expect(source()).toBe(ASIDE);
    expect(onVersionsSettled).toHaveBeenCalledTimes(2);
    expect(editor.showVersions({ inNote: NOW, asideLabel: "" })).toBe(0);
  });

  it("keeps both, as two paragraphs or as two items of one list", () => {
    const prose = open(ASIDE, NOW);
    prose.press("Keep both lines");
    expect(prose.source()).toBe("# Beans\n\nBloom the paprika.\n\nFinish with vinegar.\n\nFinish with lemon.\n");
    const list = open("- salt\n- lemon", "- salt\n- vinegar\n");
    list.press("Keep both lines");
    expect(list.source()).toBe("- salt\n- vinegar\n- lemon");
  });

  it.each([
    ["added at the end", "one\n", "one\ntwo\n"],
    ["added after an unfinished line", "one", "one\ntwo"],
    ["added at the start", "two\n", "one\ntwo\n"],
    ["removed at the end", "one\ntwo\n", "one\n"],
    ["removed from the middle", "one\ntwo\nthree\n", "one\nthree\n"],
    ["everything", "one\n", ""],
    ["written from nothing", "", "one\n"],
  ])("offers lines that only one version has: %s", (_name, aside, inNote) => {
    const { pairs, press, source } = open(aside, inNote);
    expect(pairs()).toHaveLength(1);
    expect(pairs()[0]).toContain("Without these lines");
    press("In the note now");
    expect(source().trimEnd()).toBe(inNote.trimEnd());
    press("Undo");
    expect(source()).toBe(aside);
  });

  it("settles once, after the last of several choices", () => {
    const { asked, onVersionsSettled, press, source } = open("a1\nsame\nb1\nsame too\nc1\n", "a2\nsame\nb2\nsame too\nc2\n");
    expect(asked).toBe(3);
    press("In the note now", 2);
    press("In the note now", 0);
    expect(onVersionsSettled).not.toHaveBeenCalled();
    press("Written at", 0);
    expect(onVersionsSettled).toHaveBeenCalledTimes(1);
    expect(source()).toBe("a2\nsame\nb1\nsame too\nc2\n");
  });

  it("asks nothing when only blank lines differ", () => {
    expect(open("one\n\n\ntwo", "one\n\ntwo\n").asked).toBe(0);
  });

  it("covers a whole table and hides no choice inside it", () => {
    const table = (cell: string) => `Before\n\n| a | b |\n| - | - |\n| 1 | ${cell} |\n| 3 | 4 |\n\nAfter\n`;
    const { pairs, press, source } = open(table("lemon"), table("vinegar"));
    expect(pairs()).toStrictEqual([[
      "| a | b |\n| - | - |\n| 1 | vinegar |\n| 3 | 4 |",
      "| a | b |\n| - | - |\n| 1 | lemon |\n| 3 | 4 |",
    ]]);
    press("In the note now");
    expect(source()).toBe(table("vinegar"));
  });

  it("asks once about tags, without offering both", () => {
    const { pairs, press, source, view } = open("---\ntags: [a]\n---\n# T\n", "---\ntags: [a, b]\n---\n# T\n");
    expect(pairs()).toStrictEqual([["tags: [a, b]", "tags: [a]"]]);
    expect(view.dom.querySelector(".version-both")).toBeNull();
    press("In the note now");
    expect(source()).toBe("---\ntags: [a, b]\n---\n# T\n");
  });

  it("lets the rest of the note be edited, and refuses typing into the pair", () => {
    const { pairs, press, source, view } = open(ASIDE, NOW);
    view.dispatch({ changes: { from: ASIDE.indexOf("paprika"), insert: "smoked " } });
    expect(source()).toContain("Bloom the smoked paprika.");
    const hidden = source().indexOf("Finish");
    for (const change of [{ from: hidden, insert: "x" }, { from: hidden - 2, to: hidden }, { from: 0, to: source().length }]) {
      const before = source();
      view.dispatch({ changes: change });
      expect(source()).toBe(before);
    }
    expect(pairs()).toHaveLength(1);
    press("In the note now");
    expect(source()).toBe(NOW.replace("paprika", "smoked paprika"));
    view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(view.dom.querySelector(".version-kept")).toBeNull();
  });

  it("shows no cursor beside the lines that a pair hides", () => {
    const { press, view } = open(ASIDE, NOW);
    view.dispatch({ selection: { anchor: ASIDE.indexOf("Finish") } });
    expect(view.dom.classList.contains("version-hides-cursor")).toBeTruthy();
    press("In the note now");
    expect(view.dom.classList.contains("version-hides-cursor")).toBeFalsy();
  });

  it("takes a choice back with the editor's own undo", () => {
    const { pairs, press, source, view } = open(ASIDE, NOW);
    press("In the note now");
    undo(view);
    expect(source()).toBe(ASIDE);
    expect(pairs()).toHaveLength(1);
  });

  it("asks again when the note changed elsewhere before the choices were made", () => {
    const { editor, pairs } = open(ASIDE, NOW);
    expect(editor.showVersions({ inNote: `${NOW}\nServe warm.\n`, asideLabel: "Written today" })).toBe(1);
    expect(pairs()).toStrictEqual([["Finish with vinegar.\n\nServe warm.", "Finish with lemon."]]);
  });

  it("changes nothing in a note that is only being read", () => {
    const { press, source } = open(ASIDE, NOW, true);
    press("In the note now");
    expect(source()).toBe(ASIDE);
  });
});
