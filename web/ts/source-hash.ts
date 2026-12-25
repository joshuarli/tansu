import { blake3 } from "@noble/hashes/blake3.js";

/** What the server's hashes of a note's text and of its file start with. */
export const HASH_PREFIXES = { source: "blake3-v3:", disk: "blake3-v2:" } as const;

export async function canonicalSourceHash(content: string): Promise<string> {
  const normalized = content.replaceAll(/\r\n?/g, "\n");
  const bytes = new TextEncoder().encode(normalized);
  return `${HASH_PREFIXES.source}${Array.from(blake3(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
