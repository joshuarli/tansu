import { button, el, span } from "../dom.ts";
import type { ClueCandidate, CluePassage, ClueRequest } from "../types.generated.ts";
import { assetName, decodedPath } from "./asset-names.ts";
import { parsePaletteQuery } from "./commands.ts";
import type { FoundClues } from "./v2-api.ts";
import { arrangeWall, clueRequest, markTyped, newHunt, type Hunt, type Wall } from "./recall-hunt.ts";
import { glide, prefersStillness } from "./recall-motion.ts";
import type { ShownNotes } from "./search-hunt.ts";
import { followSidewaysDrags } from "./sideways-drag.ts";
import { errorCode } from "../telemetry/error-code.ts";
import { measureFailure, measurePainted } from "../telemetry/measure.ts";

const TYPING_PAUSE_MS = 60;
const SWIPE_PX = 80;
const SWIPE_HINT_PX = 40;
const MAX_WORDS_LENGTH = 300;
const WIDE = "(min-width: 720px)";
const SEARCH_IS_BEHIND = "Search is catching up. Your newest notes may be missing.";
const FOUND_OFFLINE = "Offline, so this only matches exact words.";
const OPENED_OFFLINE = "You’re offline. Search matches exact words for now.";
const SWIPED_KEY = "tansu.recall.swiped.v1";

export type Look = {
  noteId: string;
  title: string;
  /** Grows into the note, and takes it back. */
  origin: HTMLElement;
  revision: number;
  /** What the scrap showed, so that the note opens at it. */
  passage: CluePassage | null;
  isPicture: boolean;
  /** Chosen with Enter, which opens the note instead of only showing it. */
  accepted: boolean;
};

export type RecallHost = {
  findClues: (request: ClueRequest, signal: AbortSignal) => Promise<FoundClues>;
  loadAsset: (name: string, signal: AbortSignal) => Promise<Blob>;
  look: (look: Look) => void;
  leave: () => void;
  openActions: () => void;
  onShown: (shown: ShownNotes) => void;
  onStartOver: () => void;
  /** Notes that are too large to index. */
  unsearchableNotes: () => number;
  onFailure: (error: unknown) => void;
  searchIsBehind: () => boolean;
  isOffline: () => boolean;
  openSources: () => void;
};

function isWide(): boolean {
  return window.matchMedia(WIDE).matches;
}

export function hasTouchKeyboard(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * The search screen: type a word or two, then tap, keep or drop what turns up.
 * It owns its elements, so the app's renderer never rebuilds a scrap during a swipe.
 */
export class RecallScreen {
  readonly element = el("section", "recall");
  private hunt = newHunt();
  private request: AbortController | null = null;
  private pause: number | undefined;
  /** When the person last changed the hunt, on the clock of `performance.now()`. */
  private changedAt = 0;
  private pictures = new AbortController();
  private readonly pictureUrls = new Map<string, Promise<string>>();
  private readonly chips = el("div", "recall-chips");
  private readonly stage = el("div", "recall-stage");
  private readonly hint = el("p", "recall-hint");
  private readonly input = document.createElement("input");
  private readonly corner = button("", "Sources", () => this.host.openSources(), "recall-corner");
  private readonly restart = button("Start over", "Start over", () => this.clear(), "recall-restart");

  constructor(private readonly host: RecallHost) {
    this.input.type = "search";
    this.input.enterKeyHint = "search";
    this.input.autocomplete = "off";
    this.input.autocapitalize = "off";
    this.input.spellcheck = false;
    this.input.maxLength = MAX_WORDS_LENGTH;
    this.input.placeholder = "What do you remember?";
    this.input.setAttribute("aria-label", "What you remember");
    this.input.addEventListener("input", () => {
      if (parsePaletteQuery(this.input.value).mode === "actions") {
        this.host.openActions();
        return;
      }
      this.changedAt = performance.now();
      this.hunt.startedAtMs ??= Date.now();
      this.hunt.words = this.input.value;
      window.clearTimeout(this.pause);
      this.pause = window.setTimeout(() => void this.update(false), TYPING_PAUSE_MS);
    });
    const field = el("form", "recall-field", this.input, this.restart);
    field.addEventListener("submit", (event) => {
      event.preventDefault();
      if (hasTouchKeyboard()) this.input.blur();
      else void this.openFirst();
    });
    this.element.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") this.moveFocus(event, 1);
      else if (event.key === "ArrowUp") this.moveFocus(event, -1);
    });
    const close = button("×", "Close search", () => this.host.leave(), "recall-close");
    this.element.append(el("div", "recall-top", this.corner, close), el("div", "recall-head", field, el("div", "recall-under", this.chips, this.hint)), this.stage);
  }

  /** Starts a new hunt. Focus needs the tap that opened the screen, or phones keep the keyboard closed. */
  open({ overNote, focus }: { overNote: boolean; focus: boolean }): void {
    this.element.classList.toggle("recall-over-note", overNote);
    this.fitKeyboard();
    window.visualViewport?.addEventListener("resize", this.fitKeyboard);
    window.visualViewport?.addEventListener("scroll", this.fitKeyboard);
    this.hunt = newHunt();
    this.input.value = "";
    this.showOpening();
    if (focus) this.input.focus({ preventScroll: true });
  }

  /** One quiet line while nothing is typed. */
  setCorner({ text, needsYou }: { text: string; needsYou: boolean }): void {
    this.corner.textContent = text;
    this.corner.title = text;
    this.corner.classList.toggle("recall-corner-needs", needsYou);
  }

  focusCorner(): void {
    this.corner.focus({ preventScroll: true });
  }

  close(): void {
    window.visualViewport?.removeEventListener("resize", this.fitKeyboard);
    window.visualViewport?.removeEventListener("scroll", this.fitKeyboard);
    window.clearTimeout(this.pause);
    this.request?.abort();
    this.hunt = newHunt();
    this.pictures.abort();
    this.pictures = new AbortController();
    for (const url of this.pictureUrls.values()) void url.then(URL.revokeObjectURL).catch(() => undefined);
    this.pictureUrls.clear();
    this.stage.replaceChildren();
    this.element.remove();
  }

  private readonly fitKeyboard = (): void => {
    const viewport = window.visualViewport;
    this.element.style.setProperty("--recall-top", `${viewport?.offsetTop ?? 0}px`);
    this.element.style.setProperty("--recall-height", `${viewport?.height ?? window.innerHeight}px`);
  };

  /** Empties the field. False when it was empty already. */
  clear(): boolean {
    if (this.hunt.words === "") return false;
    this.hunt.words = "";
    this.input.value = "";
    void this.update(false);
    this.input.focus({ preventScroll: true });
    return true;
  }

  private change(next: Partial<Hunt>): void {
    this.changedAt = performance.now();
    Object.assign(this.hunt, next);
    this.input.value = this.hunt.words;
    void this.update(true);
  }

  /** After a tap or a swipe, what stays on screen glides to its new place. Typing redraws at once. True once the wall shows the current words. */
  private async update(gliding: boolean): Promise<boolean> {
    window.clearTimeout(this.pause);
    this.request?.abort();
    const request = clueRequest(this.hunt);
    if (request === null) {
      this.request = null;
      if (this.hunt.words.trim() === "") {
        this.hunt = { ...newHunt(), words: this.hunt.words };
        this.host.onStartOver();
      }
      this.showOpening();
      return false;
    }
    const abort = new AbortController();
    this.request = abort;
    const { changedAt } = this;
    try {
      const found = await this.host.findClues(request, abort.signal);
      if (abort.signal.aborted) return false;
      this.host.onShown({
        startedAtMs: this.hunt.startedAtMs ?? Date.now(),
        query: request.fragments.join(" "),
        noteIds: found.candidates.map(({ noteId }) => noteId),
        close: request.close,
        dropped: request.dropped,
        offline: found.offline,
        addedWords: this.hunt.addedWords,
      });
      const caveat = found.offline ? FOUND_OFFLINE : this.host.searchIsBehind() ? SEARCH_IS_BEHIND : null;
      const show = () => this.showWall(arrangeWall(this.hunt, found, isWide()), caveat);
      if (gliding) glide(show);
      else show();
      measurePainted(found.offline ? "web.search.offline" : "web.search", changedAt, { candidates: found.candidates.length });
      return true;
    } catch (error) {
      if (abort.signal.aborted) return false;
      measureFailure("web.search", errorCode(error), performance.now() - changedAt);
      this.host.onFailure(error);
      this.showMessage("Search needs the server, and it did not answer. Check your connection, then change a word to try again.", null);
      return false;
    }
  }

  private showOpening(): void {
    this.showChips();
    this.corner.classList.remove("recall-corner-away");
    this.stage.replaceChildren();
    this.showConnection();
  }

  /** Says on the empty screen when only the offline copy can be searched. */
  showConnection(): void {
    if (this.stage.childElementCount === 0) this.hint.textContent = this.host.isOffline() ? OPENED_OFFLINE : "";
  }

  /** Enter can come before the pause in typing ends, so it waits for the wall of the typed words. */
  private async openFirst(): Promise<void> {
    if (await this.update(false)) this.element.querySelector(".recall-piece")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  }

  private moveFocus(event: KeyboardEvent, by: -1 | 1): void {
    const stops = [this.input, ...this.stage.querySelectorAll<HTMLElement>(".recall-piece")];
    const next = stops[stops.findIndex((stop) => stop.matches(":focus")) + by];
    if (next === undefined) return;
    event.preventDefault();
    next.focus();
  }

  private showMessage(message: string, caveat: string | null): void {
    this.showChips();
    this.corner.classList.add("recall-corner-away");
    this.hint.textContent = caveat ?? "";
    this.stage.replaceChildren(el("p", "recall-message", message), ...this.unsearchable());
  }

  private showChips(): void {
    const { close, dropped } = this.hunt;
    this.chips.replaceChildren(...close.map((kept) => {
      const chip = button("", `Stop looking for notes like ${kept.title}`, () => this.change({
        close: this.hunt.close.filter((other) => other !== kept),
      }), "recall-chip recall-chip-close");
      chip.append(span(`Like ${kept.title}`, "recall-chip-label"), span("×"));
      return chip;
    }));
    if (dropped.length > 0) {
      const label = dropped.length === 1 ? "Bring back 1 note" : `Bring back the last of ${dropped.length}`;
      this.chips.append(button(label, label, () => this.change({ dropped: this.hunt.dropped.slice(0, -1) }), "recall-chip"));
    }
    this.restart.hidden = this.hunt.words === "";
  }

  private showWall(wall: Wall, caveat: string | null): void {
    if (wall.faces.length === 0) {
      this.showMessage("Nothing here fits. Try another word, or take something away.", caveat);
      return;
    }
    this.showChips();
    this.corner.classList.add("recall-corner-away");
    this.hint.textContent = caveat !== null ? caveat
      : wall.absent ? "Nothing mentions all of that. These come closest."
      : window.localStorage.getItem(SWIPED_KEY) !== null ? ""
      : hasTouchKeyboard() ? "Swipe right for more like it, left to drop it."
      : "Enter opens the first one. Drag a scrap right for more like it, left to drop it.";
    const board = el("div", "recall-wall");
    const [first, ...others] = wall.faces.map((note) => this.face(note));
    if (first !== undefined) board.append(first);
    board.append(el("div", "recall-words", ...wall.narrowing.map((word) => this.word(word))));
    board.append(...others);
    const columns = Array.from({ length: isWide() ? 3 : 2 }, () => ({ element: el("div", "recall-column"), filled: 0 }));
    const put = (element: HTMLElement, height: number) => {
      const shortest = Math.min(...columns.map(({ filled }) => filled));
      const column = columns.find(({ filled }) => filled === shortest)!;
      column.element.append(element);
      column.filled += height;
    };
    const looseWords = [...wall.looseWords];
    wall.scraps.forEach(({ note, picture }, index) => {
      put(this.scrap(note, picture), picture === null ? 40 + (note.phrase?.text ?? note.title).length : 170);
      const word = index % 2 === 0 ? looseWords.shift() : undefined;
      if (word !== undefined) put(this.word(word), 48);
    });
    board.append(el("div", "recall-columns", ...columns.map(({ element }) => element)), ...this.unsearchable());
    this.stage.replaceChildren(board);
  }

  private unsearchable(): HTMLElement[] {
    const count = this.host.unsearchableNotes();
    if (count === 0) return [];
    return [el("p", "recall-message", count === 1 ? "1 note is too large to search." : `${count} notes are too large to search.`)];
  }

  private word(word: string): HTMLElement {
    return button(word, `Add ${word}`, () => this.change({
      words: `${this.hunt.words.trim()} ${word}`,
      addedWords: this.hunt.addedWords + 1,
    }), "recall-word");
  }

  private face(note: ClueCandidate): HTMLElement {
    const body = el("div", "recall-face-body", ...note.phrase === null ? [] : [this.quote(note.phrase.text)],
      el("div", note.phrase === null ? "recall-quote" : "recall-name", ...this.marked(note.title)));
    if (note.missing.length > 0) body.append(el("div", "", `Doesn’t mention ${note.missing.join(", ")}`));
    const face = this.piece(note, "recall-face", note.phrase, false);
    if (note.image !== null) face.append(this.picture(note.image.text, () => null));
    face.append(body);
    return face;
  }

  private scrap(note: ClueCandidate, picture: CluePassage | null): HTMLElement {
    const said = () => el("div", "recall-said", this.quote(note.phrase?.text ?? note.title));
    const scrap = this.piece(note, "recall-scrap", picture ?? note.phrase, picture !== null);
    scrap.append(picture === null ? said() : this.picture(picture.text, said));
    return scrap;
  }

  private quote(text: string): HTMLElement {
    return el("div", "recall-quote", ...this.marked(text));
  }

  private marked(text: string): (Node | string)[] {
    return markTyped(text, this.hunt.words).map((part) => part.typed ? el("mark", "", part.text) : part.text);
  }

  private piece(note: ClueCandidate, kind: string, passage: CluePassage | null, isPicture: boolean): HTMLElement {
    const { noteId, title, revision } = note;
    const look = (accepted: boolean) => {
      this.input.blur();
      this.host.look({ noteId, title, origin: piece, revision, passage, isPicture, accepted });
    };
    const piece = button("", title, () => look(false), `recall-piece ${kind}`);
    piece.style.setProperty("view-transition-name", `recall-${noteId}`);
    const hunt = this.hunt;
    let judged = false;
    const judge = (direction: -1 | 1) => {
      if (judged || this.hunt !== hunt) return;
      judged = true;
      window.localStorage.setItem(SWIPED_KEY, "1");
      if (direction === 1) this.change({ close: [...this.hunt.close, { noteId, title }] });
      else this.change({ dropped: [...this.hunt.dropped, noteId] });
    };
    followSidewaysDrags(piece, {
      enough: SWIPE_PX,
      accepts: () => true,
      move: (by) => {
        piece.style.transform = by === 0 ? "" : `translateX(${by}px) rotate(${by / 40}deg)`;
        piece.dataset["pull"] = by > SWIPE_HINT_PX ? "close" : by < -SWIPE_HINT_PX ? "drop" : "";
      },
      done: (direction) => {
        piece.dataset["pull"] = "";
        piece.style.transform = `translateX(${direction * 120}vw) rotate(${direction * 8}deg)`;
        if (prefersStillness()) judge(direction);
        else {
          piece.classList.add("recall-leaving");
          window.setTimeout(() => judge(direction), 180);
        }
      },
    });
    piece.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        look(true);
      } else if (event.key === "ArrowRight") judge(1);
      else if (event.key === "ArrowLeft") judge(-1);
    });
    return piece;
  }

  private picture(embedded: string, otherwise: () => HTMLElement | null): HTMLElement {
    const image = document.createElement("img");
    image.alt = "";
    image.draggable = false;
    const frame = el("div", "recall-picture", image);
    const signal = this.pictures.signal;
    void this.pictureUrl(embedded).then((url) => {
      image.src = url;
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      this.host.onFailure(error);
      const replacement = otherwise();
      if (replacement === null) frame.remove();
      else frame.replaceWith(replacement);
    });
    return frame;
  }

  private pictureUrl(embedded: string): Promise<string> {
    const known = this.pictureUrls.get(embedded);
    if (known !== undefined) return known;
    const name = assetName(embedded) ?? assetName(decodedPath(embedded));
    const url = name === null
      ? Promise.reject(new Error("The picture is outside the vault's image folder"))
      : this.host.loadAsset(name, this.pictures.signal).then(URL.createObjectURL);
    this.pictureUrls.set(embedded, url);
    url.catch(() => this.pictureUrls.delete(embedded));
    return url;
  }
}
