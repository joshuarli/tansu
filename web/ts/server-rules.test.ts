import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { CLUE_LIMITS } from "./app/recall-hunt.ts";
import { HUNT_LIMITS } from "./app/search-hunt.ts";
import { csrfToken } from "./csrf.ts";
import { readNoteTags } from "./editor/tags.ts";
import cases from "./note-description-cases.json";
import { HASH_PREFIXES } from "./source-hash.ts";
import { titleOf } from "./sync/local-vault.ts";

/** The groups that `pattern` finds in a Rust source file. */
function inRust(path: string, pattern: RegExp): string {
  const found = pattern.exec(readFileSync(resolve(import.meta.dirname, "../..", path), "utf8"))?.[1];
  if (found === undefined) throw new Error(`${path} does not match ${pattern}`);
  return found;
}

function limitInRust(path: string, name: string): number {
  return Number(inRust(path, new RegExp(`const ${name}: \\w+ = ([0-9_]+);`)).replaceAll("_", ""));
}

describe("what the browser copies from the server", () => {
  it("has the server's limits on searches and hunts", () => {
    expect(CLUE_LIMITS).toStrictEqual({
      candidates: limitInRust("src/vault/clues.rs", "MAX_CANDIDATES"),
      close: limitInRust("src/vault/clues.rs", "MAX_CLOSE"),
      dropped: limitInRust("src/vault/clues.rs", "MAX_DROPPED"),
    });
    expect(HUNT_LIMITS).toStrictEqual({
      queries: limitInRust("src/vault/hunts.rs", "MAX_QUERIES"),
      shown: limitInRust("src/vault/hunts.rs", "MAX_SHOWN"),
      judged: limitInRust("src/vault/hunts.rs", "MAX_JUDGED"),
      looked: limitInRust("src/vault/hunts.rs", "MAX_LOOKED"),
    });
  });

  it("has the server's hash prefixes and CSRF cookie", () => {
    const hash = "crates/tansu-note-core/src/hash.rs";
    expect(HASH_PREFIXES).toStrictEqual({
      source: inRust(hash, /fn source_hash\([^{]*\{\s*format!\("([^{]+)\{\}"/),
      disk: inRust(hash, /fn disk_hash\([^{]*\{\s*format!\("([^{]+)\{\}"/),
    });
    const cookie = inRust("src/http.rs", /format!\("([^{]*csrf=)\{token\}/);
    expect(csrfToken(`other=1; ${cookie}tok%2F123; third=2`)).toBe("tok/123");
    expect(csrfToken(`other=1; ${cookie}`)).toBeNull();
  });

  it.each(cases)("reads the title and tags of $path with $content as the server does", ({ path, content, title, tags }) => {
    expect({ title: titleOf(path, content), tags: [...readNoteTags(content)] }).toStrictEqual({ title, tags });
  });
});
