import type { SourceList, SourceStatus, V2SkippedEntry } from "../types.generated.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** What the names that importers give their sources mean to a person. */
const NAMES: Readonly<Record<string, { label: string; items: string }>> = {
  "x-bookmarks": { label: "X bookmarks", items: "bookmarks" },
  chatgpt: { label: "ChatGPT", items: "conversations" },
};
const APPLE_NOTES = "apple-notes";

export type Trouble = {
  /** Null until the server has answered once. */
  list: SourceList | null;
  unreadable: readonly V2SkippedEntry[];
  /** Notes that hold two versions of the same text. */
  doubled: readonly { noteId: string; title: string }[];
};

export type Need = { line: string; detail: string } & (
  | { kind: "source"; name: string }
  | { kind: "files" }
  | { kind: "versions"; noteId: string }
);

export type SourceRow = {
  name: string;
  label: string;
  says: string;
  /** What the owner must do before anything new arrives. */
  action: string | null;
  details: string[];
};

export function needsOf({ list, unreadable, doubled }: Trouble): Need[] {
  const needs: Need[] = doubled.map(({ noteId, title }) => ({ kind: "versions", noteId, line: "One note has two versions", detail: title }));
  for (const { name, health } of list?.sources ?? []) {
    if (health.kind !== "healthy") needs.push({ kind: "source", name, line: `${labelOf(name)} stopped`, detail: health.action });
  }
  const [first] = unreadable;
  if (first !== undefined) needs.push({ kind: "files", line: unreadableTitle(unreadable.length), detail: first.path });
  return needs;
}

export function cornerLine(needs: readonly Need[]): { text: string; needsYou: boolean } {
  const [first] = needs;
  if (first === undefined) return { text: "Sources", needsYou: false };
  return { text: needs.length === 1 ? first.line : `${needs.length} things need you`, needsYou: true };
}

export function unreadableTitle(count: number): string {
  return count === 1 ? "One file can’t be read" : `${count} files can’t be read`;
}

export function scheduledRows({ sources, collections }: SourceList, now: number): SourceRow[] {
  const running = sources.find((source) => source.running);
  return sources.map((source) => {
    const { name, health } = source;
    const count = collections.find((collection) => collection.source === name)?.noteCount ?? 0;
    return {
      name,
      label: labelOf(name),
      says: saysOf(source, count, running, now),
      action: health.kind === "healthy" ? null : health.action,
      details: detailsOf(source, count, now),
    };
  });
}

/** Apple Notes are brought in once, by hand, so no schedule reports on them. */
export function oneTimeRows({ collections }: SourceList, now: number): SourceRow[] {
  return collections.filter(({ source }) => source === APPLE_NOTES).map(({ source, noteCount, lastArrivedAtMs }) => ({
    name: source,
    label: "Apple Notes",
    says: `Brought in once, ${dayOf(lastArrivedAtMs, now)}`,
    action: null,
    details: [notes(noteCount), "This was a one-time import. New Apple Notes don’t arrive."],
  }));
}

function saysOf(source: SourceStatus, count: number, running: SourceStatus | undefined, now: number): string {
  const { health, lastSuccessAtMs, name } = source;
  if (source.running) {
    if (health.kind !== "healthy") return "Trying again now";
    if (lastSuccessAtMs !== null) return "Checking now";
    return `Bringing in older ${NAMES[name]?.items ?? "items"}${count === 0 ? "" : `, ${count.toLocaleString("en-GB")} so far`}`;
  }
  if (health.kind !== "healthy") {
    return lastSuccessAtMs === null ? "Stopped before its first run finished" : `Nothing new since ${momentOf(lastSuccessAtMs, now)}`;
  }
  if (lastSuccessAtMs !== null) return `Checked ${ago(lastSuccessAtMs, now)}`;
  return running === undefined ? "Waiting for its first run" : `Waiting for ${labelOf(running.name)} to finish`;
}

function detailsOf({ health, running, lastSuccessAtMs, dueAtMs, lastClient }: SourceStatus, count: number, now: number): string[] {
  if (running && lastSuccessAtMs === null) {
    return ["You can close Tansu. If the other browser closes, it continues where it stopped.", `Read by: ${lastClient}`];
  }
  return [
    ...health.kind === "failing" ? [`What went wrong: ${health.error}`] : [],
    ...lastSuccessAtMs === null ? [] : [`Last worked: ${momentOf(lastSuccessAtMs, now)}`],
    ...running ? [] : [`Next: ${until(dueAtMs, now)}`],
    `Read by: ${lastClient}`,
    ...count === 0 ? [] : [notes(count)],
  ];
}

function labelOf(name: string): string {
  return NAMES[name]?.label ?? name;
}

function notes(count: number): string {
  return count === 1 ? "1 note" : `${count.toLocaleString("en-GB")} notes`;
}

function ago(at: number, now: number): string {
  const past = now - at;
  if (past < MINUTE_MS) return "just now";
  if (past < HOUR_MS) return `${counted(past, MINUTE_MS, "minute")} ago`;
  return past < DAY_MS ? `${counted(past, HOUR_MS, "hour")} ago` : momentOf(at, now);
}

function until(at: number, now: number): string {
  const wait = at - now;
  if (wait < MINUTE_MS) return "any moment now";
  if (wait < HOUR_MS) return `in ${counted(wait, MINUTE_MS, "minute")}`;
  return wait < DAY_MS ? `in ${counted(wait, HOUR_MS, "hour")}` : momentOf(at, now);
}

function counted(time: number, unit: number, name: string): string {
  const count = Math.floor(time / unit);
  return `${count} ${name}${count === 1 ? "" : "s"}`;
}

/** Names the version of a note that lost to the text in the note. */
export function asideLabel(writtenAt: number, now: number): string {
  const day = dayOf(writtenAt, now);
  return `Written ${day === "today" ? `at ${clockOf(writtenAt)}` : day}, set aside`;
}

function momentOf(at: number, now: number): string {
  return `${dayOf(at, now)} at ${clockOf(at)}`;
}

function clockOf(at: number): string {
  const time = new Date(at);
  return `${time.getHours()}:${String(time.getMinutes()).padStart(2, "0")}`;
}

function dayOf(at: number, now: number): string {
  const day = new Date(at);
  const today = new Date(now);
  const daysAway = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY_MS);
  if (daysAway === 0) return "today";
  if (daysAway === -1) return "yesterday";
  if (daysAway === 1) return "tomorrow";
  return `on ${day.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    ...day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" },
  })}`;
}
