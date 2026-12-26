import {
  applyNoteEvent,
  beginSending,
  canEdit,
  isVisible,
  newNote,
  nextStep,
  type Note,
  type NoteEvent,
  referencedTexts,
  serverNote,
  visiblePath,
  visibleText,
} from "./note.js";
import {
  handle,
  interruptedCreate,
  interruptedSave,
  type ModelServer,
  newServer,
  read,
  requestKey,
  restored,
  versionOf,
} from "./model-server.js";

type Client = {
  name: string;
  epoch: number;
  ids: number;
  cursor: number;
  notes: Record<string, Note>;
  response: { noteId: string; event: NoteEvent | "epochChanged" } | null;
};

type Budget = {
  edits: number;
  /** Edits of the first text, made after the note shows another one. */
  lateEdits: number;
  creates: number;
  renames: number;
  deletes: number;
  losses: number;
  restores: number;
  outsideEdits: number;
  crashes: number;
  reconnects: number;
};

type World = {
  server: ModelServer;
  backup: ModelServer | null;
  clients: Client[];
  /** Each edit writes a new token in one region; its parent is the token it replaced. */
  parents: Record<string, string | null>;
  /**
   * Tokens that need not survive. A person deleted a note while the device showed them in it, or
   * no surviving device or server held them after a restore.
   */
  released: string[];
  budget: Budget;
};

type Step = { name: string; world: World };

const FIRST_NOTE = "shared";
const FIRST_TEXT = "x0|y0";
const PATH = "a.md";

function start(budget: Partial<Budget>): World {
  const server = newServer();
  handle(server, FIRST_NOTE, { kind: "create", mutationId: "first", path: PATH, sourceHash: FIRST_TEXT });
  const version = versionOf(server, FIRST_NOTE);
  if (version === null) throw new Error("the first note exists");
  const note = settled(applyNoteEvent(serverNote(FIRST_NOTE, version), { kind: "read", version }, "unused"));
  const client = (name: string): Client => ({
    name,
    epoch: 1,
    ids: 0,
    cursor: server.events.length,
    notes: { [FIRST_NOTE]: note },
    response: null,
  });
  return {
    server,
    backup: null,
    clients: [client("A"), client("B")],
    parents: { x0: null, y0: null },
    released: [],
    budget: {
      edits: 0,
      lateEdits: 0,
      creates: 0,
      renames: 0,
      deletes: 0,
      losses: 0,
      restores: 0,
      outsideEdits: 0,
      crashes: 0,
      reconnects: 0,
      ...budget,
    },
  };
}

function settled(notes: Note[]): Note {
  const [note] = notes;
  if (note === undefined || notes.length !== 1) throw new Error("one note is left");
  return note;
}

/** Worlds are plain JSON, and this is several times faster than `structuredClone`. */
function copy<T>(value: T): T {
  const json = JSON.stringify(value);
  return JSON.parse(json) as T;
}

function selected<T>(record: Record<string, T>, keep: (key: string) => boolean): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)));
}

function nextId(client: Client): string {
  client.ids += 1;
  return `${client.name}${client.ids}`;
}

function apply(client: Client, noteId: string, event: NoteEvent) {
  const note = client.notes[noteId];
  if (note === undefined) throw new Error(`the client has no note ${noteId}`);
  const newNoteId = `n${client.name}${client.ids + 1}`;
  const next = applyNoteEvent(note, event, newNoteId);
  if (next.some((kept) => kept.noteId === newNoteId)) client.ids += 1;
  client.notes = selected(client.notes, (key) => key !== noteId);
  for (const kept of next) client.notes[kept.noteId] = kept;
}

function enterEpoch(world: World, client: Client) {
  const from = String(client.epoch);
  for (const noteId of Object.keys(client.notes)) {
    apply(client, noteId, { kind: "epochChanged", from, listed: versionOf(world.server, noteId) });
  }
  addListed(world.server, client);
  client.response = null;
  client.epoch = world.server.epoch;
  client.cursor = world.server.events.length;
}

function receiveEvent(world: World, client: Client) {
  if (client.epoch !== world.server.epoch) return enterEpoch(world, client);
  const event = world.server.events[client.cursor];
  if (event === undefined) throw new Error("an event is waiting");
  client.cursor += 1;
  if (client.notes[event.noteId] === undefined) {
    if (event.kind === "changed") client.notes[event.noteId] = serverNote(event.noteId, event.version);
    return;
  }
  apply(
    client,
    event.noteId,
    event.kind === "changed"
      ? { kind: "serverChanged", version: event.version }
      : { kind: "serverDeleted" },
  );
}

/** Reads the current note list in place of the events that a broken stream did not deliver. */
function reconnect({ server }: World, client: Client) {
  client.cursor = server.events.length;
  for (const [noteId, { server: known }] of Object.entries(client.notes)) {
    const version = versionOf(server, noteId);
    const revision = known.state === "live" ? known.version.revision : 0;
    if (version !== null && version.revision > revision) apply(client, noteId, { kind: "serverChanged", version });
    if (version === null && revision > 0) apply(client, noteId, { kind: "serverDeleted" });
  }
  addListed(server, client);
}

function addListed(server: ModelServer, client: Client) {
  for (const noteId of Object.keys(server.notes)) {
    const version = versionOf(server, noteId);
    if (version !== null && client.notes[noteId] === undefined) client.notes[noteId] = serverNote(noteId, version);
  }
}

function hasEvent(world: World, client: Client): boolean {
  return client.epoch !== world.server.epoch || client.cursor < world.server.events.length;
}

function receiveResponse(world: World, client: Client) {
  const { response } = client;
  if (response === null) throw new Error("a response is waiting");
  client.response = null;
  if (response.event === "epochChanged") {
    if (client.epoch !== world.server.epoch) enterEpoch(world, client);
  } else if (client.notes[response.noteId] !== undefined) {
    apply(client, response.noteId, response.event);
  }
}

function request(world: World, client: Client, noteId: string, arrives: boolean) {
  const note = client.notes[noteId];
  if (note === undefined) throw new Error("the note exists");
  if (nextStep(note) === "read") {
    const event = client.epoch === world.server.epoch ? read(world.server, noteId) : "epochChanged";
    client.response = { noteId, event };
    return;
  }
  if (note.sending === null) client.ids += 1;
  const begun = beginSending(note, `m${client.name}${client.ids}`);
  client.notes[noteId] = begun;
  if (!arrives) return;
  const event =
    client.epoch === world.server.epoch || begun.sending.kind === "recover"
      ? handle(world.server, noteId, begun.sending)
      : "epochChanged";
  client.response = { noteId, event };
}

function requestInterruptedSave(world: World, client: Client, noteId: string) {
  request(world, client, noteId, false);
  const sending = client.notes[noteId]?.sending;
  if (sending?.kind === "save" && client.epoch === world.server.epoch) interruptedSave(world.server, noteId, sending);
}

function requestInterruptedCreate(world: World, client: Client, noteId: string) {
  const note = client.notes[noteId];
  if (note === undefined) throw new Error("the note exists");
  if (note.sending === null) client.ids += 1;
  const begun = beginSending(note, `m${client.name}${client.ids}`);
  const { sending } = begun;
  if (sending.kind !== "create") throw new Error("the request creates a note");
  client.notes[noteId] = begun;
  if (client.epoch !== world.server.epoch) {
    client.response = { noteId, event: "epochChanged" };
    return;
  }
  const event = interruptedCreate(world.server, noteId, sending, "xo|yo");
  if (versionOf(world.server, noteId)?.sourceHash === "xo|yo") Object.assign(world.parents, { xo: null, yo: null });
  client.response = { noteId, event };
}

function steps(world: World): Step[] {
  const found: Step[] = [];
  const step = (name: string, change: (next: World) => void) => {
    const next = copy(world);
    change(next);
    found.push({ name, world: next });
  };
  const spend = (kind: keyof Budget, name: string, change: (next: World) => void) => {
    if (world.budget[kind] === 0) return;
    step(name, (next) => {
      next.budget[kind] -= 1;
      change(next);
    });
  };
  const { budget } = world;
  const unedited = Object.values(world.parents).every((parent) => parent === null);
  const regions = unedited ? [0] : [0, 1];
  if (budget.restores > 0 && world.backup?.epoch !== world.server.epoch) {
    step("back up", (next) => {
      next.backup = copy(next.server);
    });
  }
  if (world.backup !== null) spend("restores", "restore", restore);
  for (const [index, client] of world.clients.entries()) {
    const at = (next: World): Client => next.clients[index] as Client;
    if (client.response !== null) {
      step(`${client.name} receives a response`, (next) => receiveResponse(next, at(next)));
      spend("losses", `${client.name} loses a response`, (next) => {
        at(next).response = null;
      });
    }
    if (hasEvent(world, client)) step(`${client.name} receives an event`, (next) => receiveEvent(next, at(next)));
    if (client.response === null && client.epoch === world.server.epoch && hasEvent(world, client)) {
      spend("reconnects", `${client.name} reconnects`, (next) => reconnect(next, at(next)));
    }
    spend("creates", `${client.name} creates a note`, (next) => {
      const creator = at(next);
      const id = nextId(creator);
      next.parents[`x${id}`] = null;
      next.parents[`y${id}`] = null;
      creator.notes[`n${id}`] = newNote(`n${id}`, "b.md", `x${id}|y${id}`);
    });
    for (const [noteId, note] of Object.entries(client.notes)) {
      if (client.response === null && nextStep(note) !== "idle") {
        step(`${client.name} requests ${noteId}`, (next) => request(next, at(next), noteId, true));
        if (note.sending?.kind === "create" || (note.sending === null && note.server.state === "absent")) {
          spend("outsideEdits", `${client.name} requests ${noteId} and another program edits its file`, (next) =>
            requestInterruptedCreate(next, at(next), noteId),
          );
        }
        if (nextStep(note) === "send" && (note.sending ?? beginSending(note, "next").sending).kind === "save") {
          spend("crashes", `${client.name} requests ${noteId} and the server crashes`, (next) =>
            requestInterruptedSave(next, at(next), noteId),
          );
        }
        if (note.sending === null && nextStep(note) === "send") {
          spend("losses", `${client.name} loses a request for ${noteId}`, (next) =>
            request(next, at(next), noteId, false),
          );
        }
      }
      if (!isVisible(note)) continue;
      const text = visibleText(note);
      if (text !== null) {
        for (const region of regions) {
          spend("edits", `${client.name} edits region ${region} of ${noteId}`, (next) => edit(next, at(next), noteId, text, region));
        }
        if (noteId === FIRST_NOTE && text !== FIRST_TEXT && canEdit(note, FIRST_TEXT)) {
          for (const region of regions) {
            spend("lateEdits", `${client.name} edits region ${region} of the first text`, (next) =>
              edit(next, at(next), noteId, FIRST_TEXT, region),
            );
          }
        }
        spend("deletes", `${client.name} deletes ${noteId}`, (next) => {
          next.released.push(...text.split("|"));
          apply(at(next), noteId, { kind: "removed" });
        });
      }
      spend("renames", `${client.name} renames ${noteId}`, (next) =>
        apply(at(next), noteId, { kind: "renamed", path: `c${client.name}.md` }),
      );
    }
  }
  return found;
}

function edit(world: World, client: Client, noteId: string, text: string, region: number) {
  const regions = text.split("|");
  const replaced = regions[region];
  if (replaced === undefined) throw new Error("the region exists");
  const token = `${replaced.slice(0, 1)}${nextId(client)}`;
  world.parents[token] = replaced;
  regions[region] = token;
  apply(client, noteId, { kind: "edited", from: text, sourceHash: regions.join("|") });
}

function restore(world: World) {
  if (world.backup === null) throw new Error("a backup exists");
  world.server = restored(world.backup, world.server.epoch + 1);
  for (const client of world.clients) client.response = null;
  const held = heldTokens(world);
  world.released.push(...Object.keys(world.parents).filter((token) => !held.has(token)));
}

function heldTokens(world: World): Set<string> {
  const texts = [
    ...world.server.snapshots.map((snapshot) => snapshot.slice(snapshot.indexOf(":") + 1)),
    ...world.server.drafts,
    ...world.clients.flatMap((client) =>
      Object.values(client.notes).flatMap((note) => [...referencedTexts(note)]),
    ),
  ];
  return new Set(texts.flatMap((text) => text.split("|")));
}

function shownTokens(world: World): Set<string> {
  const { drafts, notes } = world.server;
  const live = Object.values(notes).filter((note) => !note.deleted);
  const known = world.clients.flatMap((client) => Object.values(client.notes).flatMap((note) => note.conflictDrafts));
  const offered = known.flatMap((draftId) => drafts[draftId - 1] ?? []);
  return new Set([...live.map((note) => note.text), ...offered].flatMap((text) => text.split("|")));
}

/** A token is safe when it, or an edit made over it, is present or was released. */
function lostTokens(world: World, present: Set<string>): string[] {
  const safe = new Set<string>();
  for (const token of [...present, ...world.released]) {
    for (let at: string | null = token; at !== null && !safe.has(at); at = world.parents[at] ?? null) {
      safe.add(at);
    }
  }
  return Object.keys(world.parents).filter((token) => !safe.has(token));
}

/** Drops what no later step can read, so that equivalent worlds have one key. */
function keyOf(world: World): string {
  const { server, clients } = world;
  const current = clients.filter((client) => client.epoch === server.epoch);
  const seen = Math.min(server.events.length, ...current.map((client) => client.cursor));
  server.events.splice(0, seen);
  for (const client of clients) client.cursor = client.epoch === server.epoch ? client.cursor - seen : 0;
  const unanswered = new Set(
    clients.flatMap((client) =>
      Object.values(client.notes).flatMap(({ noteId, sending }) => sending === null ? [] : [requestKey(noteId, sending)]),
    ),
  );
  server.outcomes = selected(server.outcomes, (id) => unanswered.has(id));
  server.epochBases = selected(server.epochBases, (from) =>
    clients.some((client) => client.epoch <= Number(from) || recoversFrom(client, from)),
  );
  if (world.budget.restores === 0) world.backup = null;
  server.snapshots = server.snapshots.toSorted();
  server.accepted = server.accepted.toSorted();
  for (const client of clients) client.notes = sorted(client.notes);
  server.notes = sorted(server.notes);
  world.parents = sorted(world.parents);
  world.released = [...new Set(world.released)].toSorted();
  return JSON.stringify(world);
}

function recoversFrom(client: Client, epoch: string): boolean {
  return Object.values(client.notes).some(
    ({ sending }) => sending?.kind === "recover" && sending.epoch === epoch,
  );
}

function sorted<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).toSorted(([a], [b]) => (a < b ? -1 : 1)));
}

/** Two 32-bit FNV-1a hashes; a collision among a million worlds has a chance of about 1 in 10^7. */
function digest(key: string): string {
  let first = 0x811c9dc5;
  let second = 0x1000193;
  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x5bd1e995);
    second ^= second >>> 15;
  }
  return `${(first >>> 0).toString(36)}.${(second >>> 0).toString(36)}`;
}

function drainStep(world: World): World | null {
  const next = copy(world);
  for (const client of next.clients) {
    if (client.response !== null) {
      receiveResponse(next, client);
      return next;
    }
    if (hasEvent(next, client)) {
      receiveEvent(next, client);
      return next;
    }
    const waiting = Object.values(client.notes).find((note) => nextStep(note) !== "idle");
    if (waiting !== undefined) {
      request(next, client, waiting.noteId, true);
      return next;
    }
  }
  return null;
}

function convergenceProblem(world: World): string | null {
  const lost = lostTokens(world, shownTokens(world));
  if (lost.length > 0) return `${lost.join(", ")} is not in a note or in a conflict draft that a client knows`;
  const onServer = Object.entries(world.server.notes)
    .filter(([, note]) => !note.deleted)
    .map(([noteId, note]) => `${noteId} ${note.path} ${note.text}`)
    .toSorted();
  for (const client of world.clients) {
    const shown = Object.values(client.notes)
      .filter(isVisible)
      .map((note) => `${note.noteId} ${visiblePath(note)} ${visibleText(note)}`)
      .toSorted();
    if (shown.join("\n") !== onServer.join("\n")) {
      return `${client.name} shows [${shown.join(", ")}] and the server has [${onServer.join(", ")}]`;
    }
  }
  return null;
}

type Visit = { from: string | null; step: string };

function after(world: World, names: string[]): World {
  let at = world;
  for (const name of names) {
    const next = steps(at).find((step) => step.name === name);
    if (next === undefined) throw new Error(`the step "${name}" is possible`);
    at = next.world;
  }
  return at;
}

function explore(first: World): number {
  const firstKey = keyOf(first);
  const visits = new Map<string, Visit>([[digest(firstKey), { from: null, step: "start" }]]);
  const converging = new Set<string>();
  let frontier = [firstKey];
  while (frontier.length > 0) {
    const found: string[] = [];
    for (const key of frontier) {
      const id = digest(key);
      try {
        check(key, converging);
        for (const { name, world } of steps(JSON.parse(key) as World)) {
          const nextKey = keyOf(world);
          const nextId = digest(nextKey);
          if (visits.has(nextId)) continue;
          visits.set(nextId, { from: id, step: name });
          found.push(nextKey);
        }
      } catch (error) {
        throw new Error(`after ${traceTo(id, visits).join(", ")}`, { cause: error });
      }
    }
    frontier = found;
  }
  return visits.size;
}

function check(key: string, converging: Set<string>) {
  const world = JSON.parse(key) as World;
  const lost = lostTokens(world, heldTokens(world));
  if (lost.length > 0) throw new Error(`${lost.join(", ")} is lost`);
  const drained: string[] = [];
  let at = world;
  for (let id = digest(key); !converging.has(id); id = digest(keyOf(at))) {
    drained.push(id);
    if (drained.length > 200) throw new Error("the clients never settle");
    const next = drainStep(at);
    if (next === null) {
      const problem = convergenceProblem(at);
      if (problem !== null) throw new Error(problem);
      break;
    }
    at = next;
  }
  for (const id of drained) converging.add(id);
}

function traceTo(id: string, visits: Map<string, Visit>): string[] {
  const visit = visits.get(id);
  if (visit === undefined) throw new Error("the world was visited");
  return visit.from === null ? [visit.step] : [...traceTo(visit.from, visits), visit.step];
}

describe("two devices and a server", () => {
  type Scenario = [name: string, budget: Partial<Budget>, before?: string[]];
  const scenarios: Scenario[] = [
    ["edits with lost messages", { edits: 2, losses: 1 }],
    ["an edit, a delete and a lost message", { edits: 1, deletes: 1, losses: 1 }],
    ["an edit of an earlier text", { edits: 1, lateEdits: 1, losses: 1 }],
    ["an edit of an earlier text and a delete", { edits: 1, lateEdits: 1, deletes: 1 }],
    ["an edit of an earlier text and a restore", { edits: 1, lateEdits: 1, restores: 1 }],
    ["an edit and a rename", { edits: 1, renames: 1, losses: 1 }],
    ["two renames", { renames: 2 }],
    ["new notes at one path", { creates: 2 }],
    ["a new note with an edit", { creates: 1, edits: 1 }],
    ["an edit, a lost message and a restore", { edits: 1, losses: 1, restores: 1 }],
    ["a new note and a restore", { creates: 1, restores: 1 }],
    ["an interrupted create and a lost message", { creates: 1, losses: 1, outsideEdits: 1 }],
    ["a new note with a delete, a lost message and a broken stream", { creates: 1, deletes: 1, losses: 1, reconnects: 1 }],
    ["an interrupted create and an edit", { creates: 1, edits: 1, outsideEdits: 1 }],
  ];
  const large: Scenario[] = [
    ["a new note with an edit and a lost message", { creates: 1, edits: 1, losses: 1 }],
    ["edits and a restore", { edits: 2, restores: 1 }],
    ["an edit and two restores", { edits: 1, restores: 2 }],
    ["edits of an earlier text and a delete", { edits: 1, lateEdits: 2, deletes: 1 }],
    ["a rename, an edit of an earlier text and a lost message", { edits: 1, lateEdits: 1, renames: 1, losses: 1 }],
    ["a rename, an edit and a restore", { edits: 1, renames: 1, restores: 1 }],
    ["a delete, an edit and a restore", { edits: 1, deletes: 1, restores: 1 }],
    [
      "an edit of an earlier text, a delete and a restore that undoes a save",
      { edits: 1, lateEdits: 1, deletes: 1, restores: 1 },
      [
        "back up",
        "A edits region 0 of shared",
        "A requests shared",
        "A receives a response",
        "B receives an event",
        "B requests shared",
        "B receives a response",
        "A edits region 0 of the first text",
      ],
    ],
    ["an interrupted create, an edit and a lost message", { creates: 1, edits: 1, losses: 1, outsideEdits: 1 }],
    ["a delete, an edit, a lost message and a broken stream", { edits: 1, deletes: 1, losses: 1, reconnects: 1 }],
    ["a new note with an edit, a delete and a broken stream", { creates: 1, edits: 1, deletes: 1, reconnects: 1 }],
    ["an interrupted create and a delete", { creates: 1, deletes: 1, losses: 1, outsideEdits: 1 }],
  ];
  it.each(process.env["TANSU_SYNC_MODEL"] === "full" ? [...scenarios, ...large] : scenarios)(
    "lose nothing and converge after %s",
    (_name, budget, before = []) => {
      expect(explore(after(start(budget), before))).toBeGreaterThan(20);
    },
    1_800_000,
  );

  it("lose nothing when a save crashes after two restores took its base away", () => {
    const world = after(start({ edits: 2, restores: 2, crashes: 1, losses: 1 }), [
      "A edits region 0 of shared",
      "A requests shared",
      "back up",
      "B edits region 0 of shared",
      "restore",
      "B receives an event",
      "B requests shared",
      "B receives a response",
      "restore",
      "B receives an event",
    ]);
    expect(world.clients[1]?.notes[FIRST_NOTE]).toMatchObject({ base: null, local: { sourceHash: "xB1|y0" } });
    expect(explore(world)).toBeGreaterThan(20);
  });

  it("keep an edit of a new note that a restored backup lists as deleted", () => {
    const world = after(start({ creates: 1, edits: 1, deletes: 1, losses: 2, restores: 2 }), [
      "A creates a note",
      "A requests nA1",
      "A loses a response",
      "B receives an event",
      "B requests nA1",
      "B receives a response",
      "B deletes nA1",
      "B requests nA1",
      "back up",
      "A edits region 0 of nA1",
      "restore",
      "A receives an event",
      "A loses a request for nA1",
      "restore",
      "A receives an event",
    ]);
    expect(world.clients[0]?.notes["nA1"]).toMatchObject({ base: { revision: null }, server: { state: "absent" } });
    expect(explore(world)).toBeGreaterThan(20);
  });

  it("keep a recovered note deleted when the next restored backup does not have it", () => {
    const world = after(start({ creates: 1, edits: 1, deletes: 1, losses: 1, restores: 2 }), [
      "back up",
      "A creates a note",
      "A requests nA1",
      "A receives a response",
      "A requests nA1",
      "A receives a response",
      "restore",
      "A receives an event",
      "A requests nA1",
      "A receives a response",
      "A deletes nA1",
      "restore",
      "A receives an event",
    ]);
    expect(world.clients[0]?.notes).not.toHaveProperty("nA1");
    expect(explore(world)).toBeGreaterThan(20);
  });

  it("keeps the draft of an older edit after the deleted note is restored", () => {
    const beforeDelete = after(start({ edits: 1, lateEdits: 1, deletes: 1, restores: 3 }), [
      "A edits region 0 of shared",
      "A requests shared",
      "A receives a response",
      "B receives an event",
      "B requests shared",
      "B receives a response",
      "B edits region 0 of the first text",
      "B requests shared",
      "B receives a response",
    ]);
    const beforeRestore = after(beforeDelete, [
      "A deletes shared",
      "A requests shared",
      "A receives a response",
      "B receives an event",
      "back up",
    ]);
    expect(beforeRestore.clients[1]?.notes[FIRST_NOTE]).toMatchObject({
      server: { state: "deleted" }, conflictDrafts: [1],
    });
    expect(lostTokens(beforeRestore, shownTokens(beforeRestore))).toStrictEqual([]);
    const deletedCopy = after(beforeRestore, ["restore", "A receives an event", "B receives an event"]);
    expect(deletedCopy.clients[0]?.notes[FIRST_NOTE]).toBeUndefined();
    const hidden = deletedCopy.clients[1]!.notes[FIRST_NOTE]!;
    expect(isVisible(hidden)).toBeFalsy();
    expect(nextStep(hidden)).toBe("idle");
    expect(lostTokens(deletedCopy, shownTokens(deletedCopy))).toStrictEqual([]);
    const absentAgain = after(deletedCopy, ["restore", "B receives an event"]);
    expect(absentAgain.clients[1]?.notes[FIRST_NOTE]).toStrictEqual(hidden);
    expect(applyNoteEvent(
      { ...hidden, conflictDrafts: [] },
      { kind: "epochChanged", from: String(absentAgain.server.epoch), listed: null },
      "unused",
    )).toStrictEqual([]);

    const liveCopy = after({ ...absentAgain, backup: beforeDelete.server }, ["restore", "B receives an event"]);
    const listed = liveCopy.clients[1]!.notes[FIRST_NOTE]!;
    expect(isVisible(listed)).toBeTruthy();
    expect(listed.sending).toBeNull();
    expect(listed.conflictDrafts).toStrictEqual([1]);
  });

  it("does not treat an existing provisional revision zero as a draft-only owner", () => {
    const initial = start({});
    const previous = { ...initial.clients[0]!.notes[FIRST_NOTE]!, conflictDrafts: [1] };
    const pending = settled(applyNoteEvent(previous, { kind: "epochChanged", from: "1", listed: null }, "unused"));
    const recovered = settled(applyNoteEvent(pending, { kind: "recovered" }, "unused"));
    const unknown = settled(applyNoteEvent(recovered, { kind: "rejected", reason: "notFound" }, "unused"));
    expect(unknown.server).toMatchObject({ state: "deleted", revision: 0 });
    const listed = versionOf(initial.server, FIRST_NOTE);
    const entered = settled(applyNoteEvent(unknown, { kind: "epochChanged", from: "2", listed }, "unused"));
    expect(entered.sending).toStrictEqual({ kind: "recover", epoch: "2", revision: 0, live: null });
  });

  it("keep an edit whose note is in one restored backup and missing from the next", () => {
    const world = after(start({ edits: 2, deletes: 1, restores: 3 }), [
      "A edits region 0 of shared",
      "A requests shared",
      "A receives a response",
      "back up",
      "B edits region 0 of shared",
      "restore",
      "B receives an event",
      "B requests shared",
      "B receives a response",
      "restore",
      "B receives an event",
      "A receives an event",
      "A deletes shared",
      "A requests shared",
      "back up",
      "restore",
      "B receives an event",
    ]);
    expect(world.clients[1]?.notes[FIRST_NOTE]).toMatchObject({ server: { state: "absent" }, local: { path: PATH } });
    expect(explore(world)).toBeGreaterThan(20);
  });
});
