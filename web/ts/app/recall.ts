import { button, el, span } from "../dom.ts";
import type { ClueCandidate, CluePassage, ClueRequest, ClueResponse } from "../types.generated.ts";
import { assetName, decodedPath } from "./asset-names.ts";
import { arrangeWall, clueRequest, markTyped, newHunt, type Hunt, type Wall } from "./recall-hunt.ts";
import { glide, prefersStillness } from "./recall-motion.ts";
import { followSidewaysDrags } from "./sideways-drag.ts";

const TYPING_PAUSE_MS = 90;
const SWIPE_PX = 80;
const SWIPE_HINT_PX = 40;
const MAX_WORDS_LENGTH = 300;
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
};

export type RecallHost = {
  findClues: (request: ClueRequest, signal: AbortSignal) => Promise<ClueResponse>;
  loadAsset: (name: string, signal: AbortSignal) => Promise<Blob>;
  look: (look: Look) => void;
  leave: () => void;
  onShown: (query: string, noteIds: string[]) => void;
  onStartOver: () => void;
  onFailure: (error: unknown) => void;
};

/**
 * The phone's search screen: type a word or two, then tap, keep or drop what turns up.
 * It owns its elements, so the app's renderer never rebuilds a scrap during a swipe.
 */
export class RecallScreen {
  readonly element = el("section", "recall");
  private hunt = newHunt();
  private request: AbortController | null = null;
  private pause: number | undefined;
  private pictures = new AbortController();
  private readonly pictureUrls = new Map<string, Promise<string>>();
  private readonly chips = el("div", "recall-chips");
  private readonly stage = el("div", "recall-stage");
  private readonly hint = el("p", "recall-hint", "Swipe right for more like it, left to drop it.");
  private readonly input = document.createElement("input");
  private readonly restart = button("Start over", "Start over", () => this.startOver(), "recall-restart");

  constructor(private readonly host: RecallHost) {
    this.input.type = "search";
    this.input.enterKeyHint = "search";
    this.input.autocomplete = "off";
    this.input.autocapitalize = "off";
    this.input.spellcheck = false;
    this.input.maxLength = MAX_WORDS_LENGTH;
    this.input.placeholder = "A word or two is enough";
    this.input.setAttribute("aria-label", "What you remember");
    this.input.addEventListener("input", () => {
      this.hunt.words = this.input.value;
      window.clearTimeout(this.pause);
      this.pause = window.setTimeout(() => void this.update(false), TYPING_PAUSE_MS);
    });
    const field = el("form", "recall-field", this.input, this.restart);
    field.addEventListener("submit", (event) => {
      event.preventDefault();
      this.input.blur();
    });
    const close = button("×", "Close search", () => this.host.leave(), "recall-close");
    this.element.append(el("div", "recall-top", this.chips, close), this.stage, el("div", "recall-foot", this.hint, field));
  }

  /** Starts a new hunt. Focus needs the tap that opened the screen, or phones keep the keyboard closed. */
  open(focus: boolean): void {
    this.fitKeyboard();
    window.visualViewport?.addEventListener("resize", this.fitKeyboard);
    window.visualViewport?.addEventListener("scroll", this.fitKeyboard);
    this.hunt = newHunt();
    this.input.value = "";
    this.showOpening();
    if (focus) this.input.focus({ preventScroll: true });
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

  private startOver(): void {
    this.hunt.words = "";
    this.input.value = "";
    void this.update(false);
    this.input.focus({ preventScroll: true });
  }

  private change(next: Partial<Hunt>): void {
    Object.assign(this.hunt, next);
    this.input.value = this.hunt.words;
    void this.update(true);
  }

  /** After a tap or a swipe, what stays on screen glides to its new place. Typing redraws at once. */
  private async update(gliding: boolean): Promise<void> {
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
      return;
    }
    const abort = new AbortController();
    this.request = abort;
    try {
      const found = await this.host.findClues(request, abort.signal);
      if (abort.signal.aborted) return;
      this.host.onShown(request.fragments.join(" "), found.candidates.map(({ noteId }) => noteId));
      const show = () => this.showWall(arrangeWall(this.hunt, found));
      if (gliding) glide(show);
      else show();
    } catch (error) {
      if (abort.signal.aborted) return;
      this.host.onFailure(error);
      this.showMessage("Search needs the server, and it did not answer. Check your connection, then change a word to try again.");
    }
  }

  private showOpening(): void {
    this.showChips();
    this.hint.hidden = true;
    this.stage.replaceChildren(el("p", "recall-question", "What do you remember?"));
  }

  private showMessage(message: string): void {
    this.showChips();
    this.hint.hidden = true;
    this.stage.replaceChildren(el("p", "recall-message", message));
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

  private showWall(wall: Wall): void {
    if (wall.faces.length === 0) {
      this.showMessage("Nothing here fits. Try another word, or take something away.");
      return;
    }
    this.showChips();
    this.hint.hidden = window.localStorage.getItem(SWIPED_KEY) !== null;
    const board = el("div", "recall-wall");
    if (wall.absent) board.append(el("p", "recall-absent", "Nothing here mentions all of that. These come closest."));
    const [first, ...others] = wall.faces.map((note) => this.face(note));
    if (first !== undefined) board.append(first);
    if (wall.narrowing.length > 0) board.append(el("div", "recall-words", ...wall.narrowing.map((word) => this.word(word))));
    board.append(...others);
    const columns = [
      { element: el("div", "recall-column"), filled: 0 },
      { element: el("div", "recall-column"), filled: 0 },
    ] satisfies [unknown, unknown];
    const put = (element: HTMLElement, height: number) => {
      const column = columns[0].filled <= columns[1].filled ? columns[0] : columns[1];
      column.element.append(element);
      column.filled += height;
    };
    const looseWords = [...wall.looseWords];
    wall.scraps.forEach(({ note, picture }, index) => {
      put(this.scrap(note, picture), picture === null ? 40 + (note.phrase?.text ?? note.title).length : 170);
      const word = index % 2 === 0 ? looseWords.shift() : undefined;
      if (word !== undefined) put(this.word(word), 48);
    });
    board.append(el("div", "recall-columns", ...columns.map(({ element }) => element)));
    this.stage.replaceChildren(board);
  }

  private word(word: string): HTMLElement {
    return button(word, `Add ${word}`, () => this.change({ words: `${this.hunt.words.trim()} ${word}` }), "recall-word");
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
    const piece = button("", title, () => {
      this.input.blur();
      this.host.look({ noteId, title, origin: piece, revision, passage, isPicture });
    }, `recall-piece ${kind}`);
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
      if (event.key === "ArrowRight") judge(1);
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
    return url;
  }
}
