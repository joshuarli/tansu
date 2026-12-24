import { invertedEffects, isolateHistory } from "@codemirror/commands";
import {
  Annotation,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type ChangeDesc,
  type Extension,
  type Range,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, type ViewUpdate, WidgetType } from "@codemirror/view";
import { lineChanges, type LineChange } from "../line-diff.js";
import { frontmatterEndOffset } from "./frontmatter.js";
import { readOnlyFacet } from "./vendor/atomic/read-only.js";

export type Versions = {
  /** The whole text that the note has now. The document holds the text that was set aside. */
  inNote: string;
  asideLabel: string;
};

type Choice = "inNote" | "aside" | "both";

type Difference = {
  id: number;
  from: number;
  to: number;
  aside: string;
  inNote: string;
  isFrontmatter: boolean;
  choice: Choice | null;
};

type VersionsState = Versions & { differences: readonly Difference[] };

/** Marks a choice, which may rewrite text that typing cannot reach. */
export const versionChoice = Annotation.define<true>();
const LIST_OR_BLOCK = /^\s*(?:[-*+]\s|\d+[.)]\s|[>|#])/;
let nextId = 1;

const setVersions = StateEffect.define<VersionsState>();
const setChoice = StateEffect.define<{ id: number; choice: Choice | null }>();

const versionsField = StateField.define<VersionsState | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setVersions)) return effect.value;
    }
    if (value === null) return null;
    const choices = new Map(transaction.effects.flatMap((effect) =>
      effect.is(setChoice) ? [[effect.value.id, effect.value.choice] as const] : []));
    if (!transaction.docChanged && choices.size === 0) return value;
    if (choices.size === 0 && unresolvedIn(value) === 0) return null;
    const differences = value.differences.flatMap((difference): Difference[] => {
      const choice = choices.get(difference.id);
      if (choice !== undefined) {
        return [{
          ...difference,
          from: transaction.changes.mapPos(difference.from, -1),
          to: transaction.changes.mapPos(difference.to, 1),
          choice,
        }];
      }
      if (!transaction.docChanged) return [difference];
      if (difference.choice !== null) {
        return transaction.changes.touchesRange(difference.from, difference.to) === false
          ? [moved(difference, transaction.changes, transaction.startState.doc)]
          : [];
      }
      return [realigned(moved(difference, transaction.changes, transaction.startState.doc), transaction.newDoc)];
    });
    return { ...value, differences };
  },
});

function moved(difference: Difference, changes: ChangeDesc, before: Text): Difference {
  if (difference.from === difference.to) {
    const at = changes.mapPos(difference.from, startsLine(before, difference.from) ? -1 : 1);
    return { ...difference, from: at, to: at };
  }
  const from = changes.mapPos(difference.from, 1);
  return { ...difference, from, to: Math.max(from, changes.mapPos(difference.to, -1)) };
}

/** Undoing older typing can change a hidden range, which has to stay whole lines. */
function realigned(difference: Difference, doc: Text): Difference {
  if (difference.aside === "") return difference;
  const from = doc.lineAt(difference.from).from;
  const last = doc.lineAt(Math.max(from, difference.to - 1));
  const to = difference.to === from ? from : Math.min(doc.length, last.to + 1);
  return { ...difference, from, to, aside: doc.sliceString(from, to) };
}

function startsLine(doc: Text, position: number): boolean {
  return doc.lineAt(position).from === position;
}

function unresolvedIn(versions: VersionsState | null): number {
  return versions?.differences.filter(({ choice }) => choice === null).length ?? 0;
}

/** Refuses typing that would reach into or join onto lines that wait for a choice. */
function reachesUnresolved(transaction: Transaction, versions: VersionsState): boolean {
  const doc = transaction.startState.doc;
  let reaches = false;
  transaction.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
    const endsLine = inserted.length > 0
      ? inserted.line(inserted.lines).length === 0
      : from === 0 || startsLine(doc, from);
    for (const difference of versions.differences) {
      if (difference.choice !== null || difference.isFrontmatter) continue;
      const isPoint = difference.from === difference.to;
      const last = isPoint || !difference.aside.endsWith("\n") ? difference.to : difference.to - 1;
      const joins = to === difference.from && !endsLine && !(isPoint && from === to);
      const overlaps = isPoint
        ? from < difference.from && to > difference.from
        : from <= last && to > difference.from;
      reaches ||= joins || overlaps;
    }
  });
  return reaches;
}

function decorationsOf(versions: VersionsState | null, doc: Text): DecorationSet {
  if (versions === null) return Decoration.none;
  return Decoration.set(versions.differences.map((difference) => {
    const { choice, from, isFrontmatter, to } = difference;
    const widget = choice === null ? new PairWidget(difference, versions.asideLabel) : new KeptWidget(difference.id);
    if (from === to || isFrontmatter) return blockAt(widget, to, startsLine(doc, to) ? "before" : "after");
    const end = doc.lineAt(to - 1).to;
    if (choice !== null) return blockAt(widget, end, "after");
    return end === from ? blockAt(widget, from, "before") : Decoration.replace({ widget, block: true }).range(from, end);
  }), true);
}

function blockAt(widget: WidgetType, position: number, place: "before" | "after"): Range<Decoration> {
  return Decoration.widget({ widget, block: true, side: place === "before" ? 0 : 1 }).range(position);
}

function hiddenRanges(versions: VersionsState | null): DecorationSet {
  return Decoration.set((versions?.differences ?? []).flatMap(({ choice, from, isFrontmatter, to }) =>
    choice === null && !isFrontmatter && to > from ? [Decoration.mark({}).range(from, to)] : []), true);
}

/** A cursor at hidden lines would be drawn as tall as the pair, and typing there is refused. */
function cursorIsHidden(state: EditorState): boolean {
  const { head } = state.selection.main;
  return state.field(versionsField)?.differences.some(({ choice, from, isFrontmatter, to }) =>
    choice === null && !isFrontmatter && to > from && head >= from && head < to) === true;
}

class PairWidget extends WidgetType {
  constructor(readonly difference: Difference, readonly asideLabel: string) {
    super();
  }

  override eq(other: PairWidget): boolean {
    return this.difference.id === other.difference.id && this.difference.aside === other.difference.aside &&
      this.asideLabel === other.asideLabel;
  }

  override toDOM(view: EditorView): HTMLElement {
    const { aside, id, inNote, isFrontmatter } = this.difference;
    const pair = document.createElement("div");
    pair.className = "version-pair";
    pair.contentEditable = "false";
    pair.setAttribute("role", "group");
    pair.setAttribute("aria-label", "Two versions");
    pair.append(
      versionButton("In the note now", inNote, () => choose(view, id, "inNote")),
      versionButton(this.asideLabel, aside, () => choose(view, id, "aside")),
    );
    if (inNote.trim() !== "" && aside.trim() !== "" && !isFrontmatter) {
      pair.append(textButton("version-both", "Keep both lines", () => choose(view, id, "both")));
    }
    return pair;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class KeptWidget extends WidgetType {
  constructor(readonly id: number) {
    super();
  }

  override eq(other: KeptWidget): boolean {
    return this.id === other.id;
  }

  override toDOM(view: EditorView): HTMLElement {
    const kept = document.createElement("div");
    kept.className = "version-kept";
    kept.contentEditable = "false";
    kept.append("Kept.", textButton("version-undo", "Undo", () => choose(view, this.id, null)));
    return kept;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function versionButton(label: string, text: string, onChoose: () => void): HTMLButtonElement {
  const button = textButton("version-choice", "", onChoose);
  const caption = document.createElement("small");
  caption.textContent = label;
  const lines = document.createElement("span");
  const shown = text.replace(/^---\n([\s\S]*?)\n?---\n?$/, "$1").replaceAll(/^\n+|\n+$/g, "");
  lines.textContent = shown === "" ? "Without these lines" : shown;
  button.append(caption, lines);
  return button;
}

function textButton(className: string, label: string, onPress: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("pointerdown", (event) => event.preventDefault());
  button.addEventListener("click", onPress);
  return button;
}

function choose(view: EditorView, id: number, choice: Choice | null): void {
  const { state } = view;
  const difference = state.field(versionsField)?.differences.find((candidate) => candidate.id === id);
  if (difference === undefined || state.facet(readOnlyFacet)) return;
  const { from, to } = difference;
  const insert = choice === null ? difference.aside : textFor(difference, choice, state.doc);
  view.dispatch({
    ...(insert === state.sliceDoc(from, to) ? {} : { changes: { from, to, insert } }),
    effects: setChoice.of({ id, choice }),
    annotations: [versionChoice.of(true), isolateHistory.of("full"), Transaction.userEvent.of("input.version")],
  });
}

function textFor({ aside, from, inNote, to }: Difference, choice: Choice, doc: Text): string {
  if (choice === "aside") return aside;
  const gap = LIST_OR_BLOCK.test(aside) || inNote.endsWith("\n\n") || aside.startsWith("\n") ? "" : "\n";
  const text = choice === "inNote" ? inNote : inNote + gap + aside;
  const endsUnfinished = to === doc.length && !startsLine(doc, to);
  if (!endsUnfinished) return text;
  const unfinished = text.endsWith("\n") ? text.slice(0, -1) : text;
  return from === to && unfinished !== "" ? `\n${unfinished}` : unfinished;
}

function differencesBetween(doc: Text, inNote: string): Difference[] {
  const other = Text.of(inNote.split("\n"));
  const top = frontmatterEndOffset(doc);
  const otherTop = frontmatterEndOffset(other);
  const differences: Difference[] = [];
  const add = (from: number, to: number, otherText: string, isFrontmatter: boolean) => {
    const aside = doc.sliceString(from, to);
    if (aside.trim() === otherText.trim()) return;
    differences.push({ id: nextId, from, to, aside, inNote: otherText, isFrontmatter, choice: null });
    nextId += 1;
  };
  add(0, top, other.sliceString(0, otherTop), true);

  const lines = linesOf(doc.sliceString(top));
  const otherLines = linesOf(other.sliceString(otherTop));
  const linesAbove = top === 0 ? 0 : doc.lineAt(top).number - (startsLine(doc, top) ? 1 : 0);
  const offset = (index: number) => index < lines.length ? doc.line(linesAbove + index + 1).from : doc.length;
  for (const change of wholeTables(lineChanges(lines, otherLines), lines, otherLines)) {
    const text = otherLines.slice(change.otherFrom, change.otherTo).map((line) => `${line}\n`).join("");
    add(offset(change.from), offset(change.to), text, false);
  }
  return differences;
}

function linesOf(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A table is drawn as one block, so a choice covers the whole table. */
function wholeTables(changes: readonly LineChange[], lines: readonly string[], others: readonly string[]): LineChange[] {
  const isRow = (line: string | undefined) => line?.trimStart().startsWith("|") === true;
  const whole: LineChange[] = [];
  for (const change of changes) {
    const grown = { ...change };
    const touchesTable = lines.slice(change.from, change.to).some(isRow) ||
      others.slice(change.otherFrom, change.otherTo).some(isRow);
    const previous = whole.at(-1);
    if (touchesTable) {
      while (grown.from > (previous?.to ?? 0) && isRow(lines[grown.from - 1])) {
        grown.from -= 1;
        grown.otherFrom -= 1;
      }
      const next = changes.find(({ from }) => from >= change.to && from > change.from)?.from ?? lines.length;
      while (grown.to < next && isRow(lines[grown.to])) {
        grown.to += 1;
        grown.otherTo += 1;
      }
    }
    if (previous !== undefined && previous.to === grown.from && previous.otherTo === grown.otherFrom) {
      previous.to = grown.to;
      previous.otherTo = grown.otherTo;
    } else {
      whole.push(grown);
    }
  }
  return whole;
}

/** Shows every difference in place, unless they already show, and returns how many wait for a choice. */
export function showVersions(view: EditorView, versions: Versions): number {
  const shown = view.state.field(versionsField);
  if (shown?.inNote !== versions.inNote) {
    const differences = differencesBetween(view.state.doc, versions.inNote);
    view.dispatch({ effects: setVersions.of({ ...versions, differences }) });
  }
  return unresolvedIn(view.state.field(versionsField));
}

/** Whether this update made the last choice. */
export function settlesVersions(update: ViewUpdate): boolean {
  const versions = update.state.field(versionsField);
  return versions !== null && unresolvedIn(update.startState.field(versionsField)) > 0 && unresolvedIn(versions) === 0;
}

export function noteVersions(): Extension {
  return [
    versionsField,
    Prec.highest(EditorView.decorations.compute([versionsField, "doc"], (state) =>
      decorationsOf(state.field(versionsField), state.doc))),
    EditorView.atomicRanges.of((view) => hiddenRanges(view.state.field(versionsField))),
    EditorView.editorAttributes.compute([versionsField, "selection"], (state): Record<string, string> =>
      cursorIsHidden(state) ? { class: "version-hides-cursor" } : {}),
    invertedEffects.of((transaction) => {
      const before = transaction.startState.field(versionsField);
      return transaction.effects.flatMap((effect) => {
        if (!effect.is(setChoice)) return [];
        const difference = before?.differences.find(({ id }) => id === effect.value.id);
        return difference === undefined ? [] : [setChoice.of({ id: difference.id, choice: difference.choice })];
      });
    }),
    EditorState.transactionFilter.of((transaction) => {
      const versions = transaction.startState.field(versionsField);
      const isTyping = transaction.docChanged && transaction.annotation(versionChoice) === undefined;
      return versions !== null && isTyping && reachesUnresolved(transaction, versions) ? [] : transaction;
    }),
  ];
}
