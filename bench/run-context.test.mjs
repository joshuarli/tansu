import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";

import { fileIdentity, formatContext, treeIdentity } from "./run-context.mjs";

async function vault(root, name, files) {
  const directory = join(root, name);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(directory, path, ".."), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  return directory;
}

describe("input identity", () => {
  it("hashes the same tree identically and a changed file differently", async () => {
    const root = await mkdtemp(join(tmpdir(), "tansu-context-"));
    try {
      const first = await vault(join(root, "a"), "vault", { "one.md": "one", "sub/two.md": "two" });
      const same = await vault(join(root, "b"), "vault", { "sub/two.md": "two", "one.md": "one" });
      const changed = await vault(join(root, "c"), "vault", { "one.md": "one", "sub/two.md": "TWO" });
      const renamed = await vault(join(root, "d"), "vault", { "one.md": "one", "sub/2.md": "two" });
      const identity = await treeIdentity([first]);
      assert.equal(identity.files, 2);
      assert.equal(identity.bytes, 6);
      assert.equal((await treeIdentity([same])).sha256, identity.sha256);
      assert.notEqual((await treeIdentity([changed])).sha256, identity.sha256);
      assert.notEqual((await treeIdentity([renamed])).sha256, identity.sha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("identifies a file by size and sha256", async () => {
    const root = await mkdtemp(join(tmpdir(), "tansu-context-"));
    try {
      const path = join(root, "binary");
      await writeFile(path, "abc");
      assert.deepEqual(await fileIdentity(path), {
        path,
        bytes: 3,
        sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("context report", () => {
  it("reports revision, dirty state, binary and fixture identity, and unavailable io", () => {
    const session = {
      side: "candidate",
      server: { path: "/bin/tansu", profile: "release", bytes: 10, sha256: "a".repeat(64) },
      fixture: { files: 3, bytes: 9, sha256: "b".repeat(64) },
      webManifestSha256: "c".repeat(64),
      browserVersions: { chromium: "158.0" },
      loadAverage: { start: [1, 2, 3], end: [1, 2, 4] },
      ioAvailable: false,
    };
    const text = formatContext({
      source: { revision: "deadbeef", dirty: true },
      host: { platform: "darwin", arch: "arm64", osRelease: "27", cpuCount: 8, cpuModel: "M", totalMemoryBytes: 1, node: "v26" },
      options: { runs: 5 },
      sessions: [session],
    });
    assert.match(text, /^revision: deadbeef \(dirty working tree\)$/m);
    assert.match(text, /^candidate \(1 session\): server \/bin\/tansu profile=release bytes=10 sha256=a{16}$/m);
    assert.match(text, /1-minute load 1-1;/);
    assert.match(text, /fixture: files=3 bytes=9 sha256=b{16}/);
    assert.match(text, /io counters unavailable on this platform/);
  });
});
