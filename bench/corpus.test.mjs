import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, it } from "vitest";

import { renderCorpusNote, renderStressNote, renderVaultNote } from "./corpus.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRATCH_ROOT = join(REPO_ROOT, ".work", "tmp");
const GENERATOR = resolve(import.meta.dirname, "corpus.mjs");

describe("fixed-seed benchmark corpus", () => {
  it("renders identical corpus notes for the same seed and index", () => {
    assert.equal(renderCorpusNote(0x5eed1234, 17), renderCorpusNote(0x5eed1234, 17));
    assert.notEqual(renderCorpusNote(0x5eed1234, 17), renderCorpusNote(0x5eed1235, 17));
  });

  it("renders stress notes with exact UTF-8 byte sizes and representative Markdown", () => {
    for (const sizeBytes of [50, 250, 1_024].map((kilobytes) => kilobytes * 1_024)) {
      const note = renderStressNote(sizeBytes);
      assert.equal(Buffer.byteLength(note, "utf8"), sizeBytes);
      assert.match(note, /\| Column A \| Column B \|/);
      assert.match(note, /!\[Stress image\]/);
      assert.match(note, /café 東京 🧭 Δοκιμή/);
      assert.ok(note.split("\n").every((line) => line.length <= 80));
      assert.ok(note.split("\n\n").length > 2);
    }
  });

  it("renders repeatable vault notes with the length spread of a real vault", () => {
    const words = ["alpha", "body", "content"];
    const notes = Array.from({ length: 2_000 }, (_, index) => renderVaultNote(0x5eed1234, index, words));
    assert.equal(renderVaultNote(0x5eed1234, 17, words), notes[17]);
    assert.equal(new Set(notes).size, notes.length);
    const lengths = notes.map((note) => note.length).toSorted((left, right) => left - right);
    assert.ok(lengths[1_000] > 1_300 && lengths[1_000] < 1_700, `median ${lengths[1_000]}`);
    assert.ok(lengths[1_800] > 5_000 && lengths[1_800] < 7_500, `90th percentile ${lengths[1_800]}`);
    const matching = notes.filter((note) => words.every((word) => note.includes(`${word} `))).length;
    assert.ok(matching > 150 && matching < 250, `${matching} notes hold every search word`);
  });

  it("replaces an output symlink through the CLI without following it", async () => {
    const scratch = await mkdtemp(join(SCRATCH_ROOT, "o1-corpus-"));
    const corpusRoot = join(scratch, "corpus");
    const symlinkTarget = join(scratch, "target");
    try {
      await mkdir(symlinkTarget, { recursive: true });
      await writeFile(join(symlinkTarget, "keep.txt"), "outside the corpus output");
      await symlink(symlinkTarget, corpusRoot, "dir");
      execFileSync(process.execPath, [GENERATOR, "generate", "--seed", "1592594996", "--output", corpusRoot], {
        cwd: REPO_ROOT,
        env: { ...process.env, TMPDIR: SCRATCH_ROOT },
        stdio: "ignore",
      });
      assert.equal(await readFile(join(symlinkTarget, "keep.txt"), "utf8"), "outside the corpus output");
      assert.equal(
        await readFile(join(corpusRoot, "notes-2500", "note-00001.md"), "utf8"),
        renderCorpusNote(1_592_594_996, 0),
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
