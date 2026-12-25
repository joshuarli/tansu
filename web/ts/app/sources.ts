import { button, el, span } from "../dom.ts";
import { updateAppView } from "../view.ts";
import { followSidewaysDrags } from "./sideways-drag.ts";
import type { PhotoQueue } from "./photo-queue.ts";
import {
  type Need,
  needsOf,
  oneTimeRows,
  photoProblemLines,
  photosSay,
  photosTitle,
  scheduledRows,
  type SourceRow,
  type Trouble,
  unreadableTitle,
} from "./sources-report.ts";

const SWIPE_PX = 80;
const RUNNING_REFRESH_MS = 5_000;
const IDLE_REFRESH_MS = 60_000;

type Page = "needs" | "sources" | "files" | "photos";

export type SourcesHost = {
  trouble: () => Trouble;
  /** Null while no vault is open. */
  photos: () => PhotoQueue | null;
  addPhotos: (files: File[]) => void;
  retryPhotos: () => void;
  leavePhotosOut: () => void;
  /** Asks the server again, then calls `update`. Never rejects. */
  refresh: () => Promise<void>;
  /** Called once for each page that the way back must close. */
  onPageOpened: () => void;
  goBack: () => void;
  openNote: (noteId: string) => void;
};

/** Where notes come from, and whatever needs the owner. Pages stack, and the way back closes them one at a time. */
export class SourcesScreen {
  readonly element = el("section", "sources");
  private readonly picker = el("input", "");
  private readonly pages: Page[] = [];
  private openedRow: string | null = null;
  private refreshing: number | undefined;

  constructor(private readonly host: SourcesHost) {
    this.element.setAttribute("aria-label", "Sources");
    this.picker.type = "file";
    this.picker.accept = "image/*";
    this.picker.multiple = true;
    this.picker.hidden = true;
    this.picker.addEventListener("change", () => {
      const files = [...this.picker.files ?? []];
      this.picker.value = "";
      if (files.length === 0) return;
      this.host.addPhotos(files);
      this.show("photos");
    });
    this.element.append(this.picker);
    followSidewaysDrags(this.element, {
      enough: SWIPE_PX,
      accepts: (event) => event.pointerType !== "mouse",
      move: (by) => {
        this.element.style.transform = by === 0 ? "" : `translateX(${by}px)`;
      },
      done: () => this.host.goBack(),
    });
  }

  get isOpen(): boolean {
    return this.pages.length > 0;
  }

  /** A single need opens its own fix, several open a list, and none opens the sources. */
  open(): void {
    this.host.photos()?.forgetSaved();
    const needs = needsOf(this.host.trouble());
    const [only] = needs;
    if (only === undefined) this.show("sources");
    else if (needs.length === 1) this.follow(only);
    else this.show("needs");
  }

  /** Closes the page on top. False when no page was open. */
  back(): boolean {
    if (this.pages.pop() === undefined) return false;
    this.element.style.transform = "";
    if (this.isOpen) this.update();
    else this.close();
    return true;
  }

  /** Returns how many pages it closed. */
  close(): number {
    window.clearTimeout(this.refreshing);
    this.openedRow = null;
    this.element.remove();
    this.element.style.transform = "";
    return this.pages.splice(0).length;
  }

  update(): void {
    const page = this.pages.at(-1);
    if (page === undefined) return;
    const content = {
      needs: () => this.needs(),
      sources: () => this.sources(),
      files: () => this.files(),
      photos: () => this.photos(),
    }[page]();
    const close = button("×", this.pages.length === 1 ? "Close" : "Back", () => this.host.goBack(), "sources-close");
    const view = el("div", "sources-page", el("div", "sources-top", close), el("div", "sources-body", ...content));
    view.dataset["viewRegion"] = page;
    updateAppView(this.element, [view]);
  }

  private show(page: Page): void {
    const isFirst = !this.isOpen;
    this.pages.push(page);
    this.host.onPageOpened();
    this.update();
    this.element.querySelector<HTMLElement>(".sources-title")?.focus();
    if (isFirst) this.refreshLater(0);
  }

  private refreshLater(delay: number): void {
    window.clearTimeout(this.refreshing);
    this.refreshing = window.setTimeout(() => {
      void this.host.refresh().finally(() => {
        const isRunning = this.host.trouble().list?.sources.some(({ running }) => running) === true;
        if (this.isOpen) this.refreshLater(isRunning ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS);
      });
    }, delay);
  }

  private follow(need: Need): void {
    if (need.kind === "versions") {
      this.host.openNote(need.noteId);
      return;
    }
    if (need.kind === "source") this.openedRow = need.name;
    this.show(need.kind === "source" ? "sources" : need.kind);
  }

  private needs(): HTMLElement[] {
    const needs = needsOf(this.host.trouble());
    if (needs.length === 0) return [title("Nothing needs you now")];
    return [title("These need you"), ...needs.map((need) => {
      const row = button("", need.line, () => this.follow(need), "sources-row");
      row.dataset["key"] = `need:${need.kind}:${need.kind === "source" ? need.name : need.kind === "versions" ? need.noteId : ""}`;
      row.append(span(need.line), span(need.detail, "sources-says"));
      return row;
    })];
  }

  private files(): HTMLElement[] {
    const { unreadable } = this.host.trouble();
    if (unreadable.length === 0) return [title("Every file can be read")];
    return [
      title(unreadableTitle(unreadable.length)),
      ...unreadable.map(({ path, error }) => el("p", "sources-file", path, span(error, "sources-says"))),
      el("p", "", "Tansu leaves it alone, and search can’t find what’s in it. Your other notes are fine."),
      el("p", "sources-says", "Let Tansu’s server open it, then restart the server."),
    ];
  }

  private sources(): HTMLElement[] {
    const { list } = this.host.trouble();
    if (list === null) {
      return [title("Sources"), el("p", "", "The server isn’t answering, so there’s nothing to show yet."), ...this.photoRows()];
    }
    const now = Date.now();
    const scheduled = scheduledRows(list, now);
    const empty = scheduled.length > 0 ? [] : [
      el("p", "", "Nothing arrives by itself yet."),
      el("p", "sources-says", "Turn on X bookmarks or ChatGPT in the Tansu extension, in the browser on your computer. They show up here after they first run."),
    ];
    return [title("Sources"), ...empty, ...[...scheduled, ...oneTimeRows(list, now)].flatMap((row) => this.row(row)), ...this.photoRows()];
  }

  private photoRows(): HTMLElement[] {
    const { photos } = this.host.trouble();
    const add = button("Add photos", "Add photos", () => this.picker.click(), "sources-link");
    if (photos.length === 0) return [add];
    const row = button("", "Photos", () => this.show("photos"), "sources-row");
    row.append(span(photosTitle(photos)), span(photosSay(photos, this.host.photos()?.isStalled === true), "sources-says"));
    return [row, add];
  }

  private photos(): HTMLElement[] {
    const { photos } = this.host.trouble();
    if (photos.length === 0) return [title("No photos are waiting")];
    const grid = el("div", "photo-grid", ...photos.map(({ id, url, state }) => {
      const tile = el("div", `photo-tile ${state}`);
      if (url !== null) tile.style.backgroundImage = `url("${url}")`;
      tile.dataset["key"] = `photo:${id}`;
      return tile;
    }));
    const problems = photoProblemLines(photos);
    return [
      title(photosTitle(photos)),
      grid,
      el("p", "sources-says", photosSay(photos, this.host.photos()?.isStalled === true)),
      ...problems.map((line) => el("p", "", line)),
      ...problems.length === 0 ? [] : [el("div", "sources-links",
        button("Try again", "Try again", () => this.host.retryPhotos(), "sources-link"),
        button("Leave out", "Leave out", () => this.host.leavePhotosOut(), "sources-link"),
      )],
    ];
  }

  private row({ name, label, says, action, details }: SourceRow): HTMLElement[] {
    const isOpen = this.openedRow === name;
    const row = button("", label, () => {
      this.openedRow = this.openedRow === name ? null : name;
      this.update();
    }, "sources-row");
    row.dataset["key"] = `source:${name}`;
    row.setAttribute("aria-expanded", String(isOpen));
    row.append(span(label), span(says, action === null ? "sources-says" : "sources-says sources-stopped"));
    if (action !== null) row.append(span(action, "sources-action"));
    const inner = el("div", "", ...details.map((detail) => el("p", "", detail)));
    inner.toggleAttribute("inert", !isOpen);
    const fold = el("div", isOpen ? "sources-fold open" : "sources-fold", inner);
    fold.dataset["key"] = `fold:${name}`;
    return [row, fold];
  }
}

function title(text: string): HTMLElement {
  const heading = el("h2", "sources-title", text);
  heading.tabIndex = -1;
  return heading;
}
