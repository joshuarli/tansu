import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import type { ServerIdentity } from "../../app/identity.ts";
import { isVisible, visibleText } from "../note.ts";
import { failureOf } from "../requests.ts";
import { delay, Device } from "./device.ts";
import { FAILURE_POINTS, SimulatedServer } from "./server.ts";

const STEPS = 90;
const LOSS = 0.08;
const DAY_MS = 86_400_000;
const PATHS = ["Inbox.md", "Recipes/Bread.md", "Recipes/Soup.md", "Travel.md", "Work/Plan.md"];

/** Every edit adds one marker, and nothing removes one, so a missing marker is a lost write. */
const MARKER = /\bmark-\d+\b/gu;

class Simulation {
  readonly trace: string[] = [];
  private readonly devices: Device[] = [];
  private required = new Set<string>();
  private backedUp: Set<string> | null = null;
  private markers = 0;
  /** The text that an open editor on a device may still show for a note. */
  private readonly opened = new Map<string, { hash: string; text: string }>();

  private constructor(
    private readonly server: SimulatedServer,
    private readonly vault: ServerIdentity,
    private readonly random: () => number,
  ) {}

  static async create(server: SimulatedServer, seed: number): Promise<Simulation> {
    const simulation = new Simulation(server, await server.identity(), generator(seed));
    const devices = ["a", "b", "c", "c2"].map((name) => new Device(name, server, simulation.vault, simulation.random));
    devices[3]!.shareStore(devices[2]!);
    for (const device of devices) {
      simulation.devices.push(device);
      await device.start();
    }
    for (const path of PATHS) await simulation.create_(simulation.devices[0]!, path);
    await simulation.converged();
    return simulation;
  }

  async run() {
    for (let step = 0; step < STEPS; step += 1) {
      await this.step();
      await delay(this.random() * 30);
    }
    await this.server.failAt(null);
    await this.server.kill();
    await this.server.start(0);
    for (const device of this.devices) device.connect(0);
    await this.converged();
  }

  async stop() {
    await Promise.all(this.devices.map((device) => device.stop()));
  }

  private async step() {
    if (!this.server.isRunning && this.random() < 0.6) {
      const offset = this.random() < 0.3 ? Math.round((this.random() - 0.5) * 2 * DAY_MS) : 0;
      this.log(`server starts, clock ${offset} ms`);
      await this.server.start(offset);
    }
    const device = this.pick(this.devices);
    const roll = this.random();
    if (roll < 0.45) await this.edit(device);
    else if (roll < 0.52) await this.create_(device, this.path());
    else if (roll < 0.59) await this.rename(device);
    else if (roll < 0.63) await this.remove(device);
    else if (roll < 0.75) this.toggleConnection(device);
    else if (roll < 0.79) await this.restart(device);
    else if (roll < 0.89) {
      const point = this.pick(FAILURE_POINTS);
      this.log(`the server will fail at ${point}`);
      await this.server.failAt(point);
    } else if (roll < 0.93) {
      this.log("the server is killed");
      await this.server.kill();
    } else if (roll < 0.95) await this.changeFile();
    else if (roll < 0.98 || this.backedUp === null) await this.backUp();
    else await this.restore(this.backedUp);
  }

  private async edit(device: Device) {
    const note = this.pickNote(device);
    const text = note === null ? null : await device.text(note);
    if (note === null || text === null) return;
    const editor = `${device.name} ${note.noteId}`;
    const shown = { hash: visibleText(note)!, text };
    const from = this.random() < 0.3 ? this.opened.get(editor) ?? shown : shown;
    if (this.random() < 0.3) this.opened.set(editor, shown);
    const [marker, changed] = this.addMarker(from.text);
    const noteId = await device.engine.edit(note.noteId, from.hash, changed);
    if (noteId === null) return;
    this.required.add(marker);
    this.log(`${device.name} adds ${marker} to ${from === shown ? "" : "an earlier text of "}${noteId}`);
  }

  private async create_(device: Device, path: string) {
    const [marker, text] = this.addMarker("# Note\n\nfirst\n\nsecond\n\nthird\n");
    const noteId = await device.engine.create(path, text);
    this.required.add(marker);
    this.log(`${device.name} creates ${noteId} at ${path} with ${marker}`);
  }

  private async rename(device: Device) {
    const note = this.pickNote(device);
    if (note === null) return;
    const path = this.path();
    if (!await this.change(device, note.noteId, () => device.engine.rename(note.noteId, path))) return;
    this.log(`${device.name} renames ${note.noteId} to ${path}`);
  }

  private async remove(device: Device) {
    const note = this.pickNote(device);
    const text = note === null ? null : await device.text(note);
    if (note === null || text === null || device.engine.note(note.noteId) !== note) return;
    let removedNote = false;
    const changed = await this.change(device, note.noteId, async () => {
      removedNote = await device.engine.remove(note.noteId, visibleText(note)!);
    });
    if (!changed || !removedNote) return;
    const removed = markersIn([text]);
    this.required = this.required.difference(removed);
    this.log(`${device.name} deletes ${note.noteId} with ${[...removed].join(" ")}`);
  }

  /** Returns false when the other tab has just taken away the note or its text. */
  private async change(device: Device, noteId: string, change: () => Promise<void>): Promise<boolean> {
    try {
      await change();
      return true;
    } catch (error) {
      await device.engine.refresh([noteId]);
      const note = device.engine.note(noteId);
      if (note !== undefined && visibleText(note) !== null) throw error;
      return false;
    }
  }

  private toggleConnection(device: Device) {
    this.log(`${device.name} goes ${device.isOnline ? "offline" : "online"}`);
    if (device.isOnline) device.disconnect();
    else device.connect(LOSS);
  }

  private async restart(device: Device) {
    this.log(`${device.name} restarts`);
    await device.stop();
    device.check();
    await device.start();
  }

  private async changeFile() {
    await this.server.kill();
    const files = await this.server.files();
    if (files.size === 0) return;
    const path = this.pick([...files.keys()].toSorted());
    const [marker, changed] = this.addMarker(files.get(path)!);
    this.log(`another program adds ${marker} to ${path}`);
    await this.server.writeFile(path, changed);
    this.required.add(marker);
  }

  private async backUp() {
    this.backedUp = await this.markersOnServer();
    this.log("the server is backed up");
    await this.server.backUp();
  }

  /** What only the server held after the backup is gone. What a device holds must come back. */
  private async restore(backedUp: Set<string>) {
    await this.server.kill();
    await delay(50);
    const held = await Promise.all(this.devices.map((device) => device.heldTexts()));
    this.required = this.required.intersection(markersIn(held.flat()).union(backedUp));
    this.log("the backup is restored");
    await this.server.restore();
  }

  private async markersOnServer(): Promise<Set<string>> {
    const drafts = await this.draftsOnServer();
    const files = await this.server.files();
    return markersIn([...files.values(), ...drafts.map(({ content }) => content)]);
  }

  private async draftsOnServer() {
    await this.server.failAt(null);
    await this.server.kill();
    await this.server.start();
    const drafts = await this.server.drafts(this.vault);
    await this.server.kill();
    return drafts;
  }

  private async converged() {
    const deadline = Date.now() + 60_000;
    let difference = await this.difference();
    while (difference !== null) {
      if (Date.now() > deadline) throw new Error(`the devices did not converge: ${difference}`);
      await delay(100);
      difference = await this.difference();
    }
  }

  private async difference(): Promise<string | null> {
    const client = this.server.client().forVault(this.vault.serverInstanceId, this.vault.vaultId);
    const listed = await client.bootstrap().catch((error: unknown) => {
      if (failureOf(error) === "incompatible") throw error;
      return String(error);
    });
    if (typeof listed === "string") return listed;
    const { notes } = listed;
    for (const device of this.devices) {
      const { engine, name } = device;
      device.check();
      const visible = engine.visibleNotes();
      const blocked = visible.find((note) => note.problem !== null);
      if (blocked !== undefined) {
        const answer = await client.openNote(blocked.noteId).catch((error: unknown) => error);
        return `${name} cannot sync ${JSON.stringify(blocked)}: ${JSON.stringify(answer)}`;
      }
      const [unsettled] = engine.unsettled();
      if (unsettled !== undefined) return `${name} still has work: ${JSON.stringify(unsettled)}`;
      if (visible.length !== notes.length) return `${name} shows ${visible.length} of ${notes.length} notes`;
      for (const { noteId, path, revision, sourceHash } of notes) {
        const note = engine.note(noteId);
        const known = note?.server.state === "live" ? note.server.version : null;
        if (
          note === undefined || visibleText(note) !== sourceHash ||
          known?.revision !== revision || known.path !== path
        ) return `${name} has ${JSON.stringify(note)} for revision ${revision} of ${path}`;
      }
    }
    return null;
  }

  /** What each device shows, what the files hold, and the markers in neither a file nor a draft that a device knows. */
  async outcome() {
    const shown = await Promise.all(this.devices.map(async (device) => {
      const notes = device.engine.visibleNotes();
      return new Map(await Promise.all(
        notes.map(async (note) => [note.server.state === "live" ? note.server.version.path : "", await device.text(note)] as const),
      ));
    }));
    const files = await this.server.files();
    const offered = new Set(this.devices.flatMap((device) =>
      [...device.engine.storedNotes()].flatMap((note) => note.conflictDrafts.map((draftId) => `${note.noteId} ${draftId}`))));
    const drafts = (await this.draftsOnServer()).filter(({ noteId, draftId }) => offered.has(`${noteId} ${draftId}`));
    const kept = markersIn([...files.values(), ...drafts.map(({ content }) => content)]);
    return { shown, files, lost: [...this.required.difference(kept)] };
  }

  private pickNote(device: Device) {
    const notes = device.engine.visibleNotes().filter((note) => isVisible(note) && visibleText(note) !== null);
    return notes.length === 0 ? null : this.pick(notes);
  }

  private addMarker(text: string): [marker: string, text: string] {
    this.markers += 1;
    const marker = `mark-${this.markers}`;
    const lines = text.split("\n");
    lines.splice(1 + Math.floor(this.random() * (lines.length - 1)), 0, marker);
    return [marker, lines.join("\n")];
  }

  private path(): string {
    return this.random() < 0.6 ? this.pick(PATHS) : `Note ${Math.floor(this.random() * 100)}.md`;
  }

  private pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.random() * values.length)]!;
  }

  private log(line: string) {
    this.trace.push(line);
  }
}

function markersIn(texts: string[]): Set<string> {
  return new Set(texts.flatMap((text) => text.match(MARKER) ?? []));
}

/** Mulberry32. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** `TANSU_SYNC_SEEDS` is a first and last seed, such as `1-500`. */
function seeds(): number[] {
  const [first = 1, last = first] = (process.env["TANSU_SYNC_SEEDS"] ?? "1-20").split("-").map(Number);
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

async function withServer(test: (server: SimulatedServer) => Promise<void>): Promise<void> {
  const binary = process.env["TANSU_SYNC_SERVER_BINARY"];
  if (binary === undefined) throw new Error("TANSU_SYNC_SERVER_BINARY names no server; run make test-sync");
  const parent = resolve(".work/tmp");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "sync-"));
  let server: SimulatedServer | null = null;
  try {
    server = await SimulatedServer.create(resolve(binary), root);
    await test(server);
  } finally {
    await server?.kill();
    await rm(root, { recursive: true, force: true });
  }
}

describe("three devices, one with two tabs, and a server that fails", () => {
  it.each(seeds())("lose no write and converge with seed %i", async (seed) => {
    await withServer(async (server) => {
      let simulation: Simulation | null = null;
      try {
        simulation = await Simulation.create(server, seed);
        await simulation.run();
        const { shown, files, lost } = await simulation.outcome();
        for (const texts of shown) expect(texts).toStrictEqual(files);
        expect(lost).toStrictEqual([]);
      } catch (error) {
        const trace = simulation?.trace.join("\n") ?? "";
        throw new Error(`${String(error)}\n${trace}\n${server.output.join("").slice(-2000)}`, { cause: error });
      } finally {
        await simulation?.stop();
      }
    });
  });
});

describe("restoring a real server", () => {
  it("keeps an older edit's conflict draft through deletion and restore", async () => {
    await withServer(async (server) => {
      const identity = await server.identity();
      const vault = server.client().forVault(identity.serverInstanceId, identity.vaultId);
      const author = new Device("author", server, identity, () => 0.5);
      const peer = new Device("peer", server, identity, () => 0.5);
      const initial = "# Note\n\noriginal line\n\nuntouched\n";
      const current = initial.replace("original", "peer's");
      const submitted = initial.replace("original", "author's");
      const options = { timeout: 10_000 };
      try {
        await author.start();
        await peer.start();
        const noteId = await author.engine.create("Restore.md", initial);
        await expect.poll(() => peer.engine.text(noteId), options).toBe(initial);
        const olderHash = visibleText(author.engine.note(noteId)!);
        if (olderHash === null) throw new Error("the author has the original note");
        await expect(peer.engine.edit(noteId, olderHash, current)).resolves.toBe(noteId);
        await expect.poll(() => author.engine.text(noteId), options).toBe(current);
        await server.kill();
        await server.backUp("before-conflict");
        await server.start();
        await expect(author.engine.edit(noteId, olderHash, submitted)).resolves.toBe(noteId);
        await expect.poll(() => author.engine.note(noteId)?.conflictDrafts.length, options).toBe(1);
        const [draftId] = author.engine.note(noteId)!.conflictDrafts;
        if (draftId === undefined) throw new Error("the server accepted a conflict draft");
        await expect(vault.openConflictDraft(noteId, draftId)).resolves.toMatchObject({ content: submitted });

        const currentHash = visibleText(peer.engine.note(noteId)!);
        if (currentHash === null) throw new Error("the peer has the current note");
        await expect(peer.engine.remove(noteId, currentHash)).resolves.toBeTruthy();
        await expect.poll(() => author.engine.note(noteId)?.server.state, options).toBe("deleted");
        expect(author.engine.note(noteId)?.conflictDrafts).toStrictEqual([draftId]);
        await expect(server.files()).resolves.toStrictEqual(new Map());
        const originalEpoch = author.engine.epoch;
        if (originalEpoch === null) throw new Error("the author has entered the original epoch");
        await Promise.all([author.stop(), peer.stop()]);
        await server.kill();
        await server.backUp();
        await server.restore();
        await server.start();

        const { epoch, notes } = await vault.bootstrap();
        expect(epoch).not.toBe(originalEpoch);
        expect(notes).toStrictEqual([]);
        await expect(vault.openConflictDraft(noteId, draftId)).resolves.toMatchObject({ content: submitted });
        await author.start();
        await expect.poll(() => author.engine.epoch, options).toBe(epoch);
        expect(author.engine.note(noteId)?.conflictDrafts).toStrictEqual([draftId]);
        expect(author.engine.visibleNotes()).toStrictEqual([]);
        expect(author.engine.unsettled()).toStrictEqual([]);
        await expect(server.files()).resolves.toStrictEqual(new Map());

        await author.stop();
        await author.start();
        expect(author.engine.note(noteId)?.conflictDrafts).toStrictEqual([draftId]);
        await author.stop();
        await server.kill();
        await server.restore("before-conflict");
        await server.start();

        const earlier = await vault.bootstrap();
        expect(earlier.epoch).not.toBe(epoch);
        // An older tab may attempt to replay the local-only marker as a deleted revision.
        await expect(vault.recoverNote(noteId, {
          epoch: originalEpoch, revision: -1, state: { kind: "deleted" },
        })).resolves.toStrictEqual({ outcome: "superseded" });
        await expect(vault.openConflictDraft(noteId, draftId)).rejects.toMatchObject({
          status: 404, kind: { code: "conflict_draft_not_found" },
        });
        await author.start();
        await expect.poll(() => author.engine.epoch, options).toBe(earlier.epoch);
        await expect.poll(() => author.engine.text(noteId), options).toBe(current);
        expect(author.engine.unsentNotes()).toBe(0);
        await expect(server.files()).resolves.toStrictEqual(new Map([["Restore.md", current]]));
      } finally {
        await Promise.all([author.stop(), peer.stop()]);
      }
    });
  });
});
