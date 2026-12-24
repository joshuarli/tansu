import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_ROOT = join(REPO_ROOT, "tests", "fixtures", "test-vaults");
const DEFAULT_OUTPUT = join(REPO_ROOT, ".work", "tmp", "o1-corpus");
const NOTE_COUNTS = [2_500, 10_000];
const STRESS_SIZES = [50, 250, 1_024].map((kilobytes) => kilobytes * 1_024);
const TOPICS = ["storage", "search", "editor", "recovery", "vault", "markdown"];
const SYLLABLES = "ba ce di fo gu ha je ki lo mu na pe qui ro su ta ve wi xo yu za chi sho tre bri pla".split(" ");
const UNICODE = ["café", "naïve", "東京", "🧭", "Δοκιμή", "über"];

export function renderCorpusNote(seed, index) {
  const random = seededRandom(seed ^ Math.imul(index + 1, 0x9e3779b1));
  const topic = TOPICS[Math.floor(random() * TOPICS.length)];
  const word = UNICODE[Math.floor(random() * UNICODE.length)];
  const number = String(index + 1).padStart(5, "0");
  return `# ${topic} note ${number}\n\nSeeded corpus entry ${number} discusses ${topic}, ${word}, and stable note lookup.\n\n| Field | Value |\n| --- | --- |\n| corpus | ${number} |\n| topic | ${topic} |\n\n![Corpus image](z-images/sample.webp)\n`;
}

/**
 * A note for a vault of any size. Lengths follow a log-normal curve with a median of 1,476 bytes and
 * a 90th percentile near 6 kB, as measured on a real vault. A tenth of the notes hold every search word.
 */
export function renderVaultNote(seed, index, searchWords) {
  const random = seededRandom(seed ^ Math.imul(index + 1, 0x9e3779b1));
  const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const length = Math.min(120_000, Math.max(60, Math.round(1_476 * Math.exp(1.115 * normal))));
  const lines = [`# ${commonWord(random)} ${commonWord(random)} ${index + 1}`, ""];
  let written = lines[0].length + 2;
  while (written < length) {
    const words = Array.from({ length: 4 + Math.floor(random() * 14) }, () => commonWord(random));
    const line = `${words.join(" ")}.${random() < 0.3 ? "\n" : ""}`;
    lines.push(line);
    written += line.length + 1;
  }
  if (length > 600 && random() < 0.13) lines.push(searchWords.map((word) => `${word} ${commonWord(random)}`).join(" "));
  return `${lines.join("\n")}\n`;
}

/** Words from a vocabulary of 20,000, used about as unevenly as words in real text. */
function commonWord(random) {
  let rank = Math.floor(20_000 ** random());
  let word = "";
  do {
    word += SYLLABLES[rank % SYLLABLES.length];
    rank = Math.floor(rank / SYLLABLES.length);
  } while (rank > 0);
  return word;
}

export function renderStressNote(sizeBytes) {
  if (!STRESS_SIZES.includes(sizeBytes)) {
    throw new Error(`unsupported stress note size: ${sizeBytes}`);
  }
  const prefix = `# Stress note ${sizeBytes}\n\nUnicode coverage: café 東京 🧭 Δοκιμή.\n\n| Column A | Column B |\n| --- | --- |\n| table | value |\n\n![Stress image](z-images/sample.webp)\n\n`;
  const remainingBytes = sizeBytes - Buffer.byteLength(prefix, "utf8");
  if (remainingBytes < 0) {
    throw new Error(`stress note structure exceeds requested size: ${sizeBytes}`);
  }
  const lineCount = Math.ceil(remainingBytes / 81);
  const paragraphCount = Math.ceil(lineCount / 4);
  let remainingCharacters = remainingBytes - (lineCount + paragraphCount - 2);
  const lines = [];
  for (let index = 0; index < lineCount; index += 1) {
    const reserved = lineCount - index - 1;
    const lineBytes = Math.min(80, remainingCharacters - reserved);
    lines.push("x".repeat(lineBytes));
    remainingCharacters -= lineBytes;
  }
  const paragraphs = [];
  for (let index = 0; index < lines.length; index += 4) {
    paragraphs.push(lines.slice(index, index + 4).join("\n"));
  }
  return `${prefix}${paragraphs.join("\n\n")}`;
}

async function generateCorpus(seed = 0x5eed1234, outputRoot = DEFAULT_OUTPUT) {
  await resetCorpusOutput(outputRoot);

  const fixturesOutput = join(outputRoot, "fixture-vaults");
  await cp(FIXTURE_ROOT, fixturesOutput, { recursive: true });

  for (const count of NOTE_COUNTS) {
    const corpusRoot = join(outputRoot, `notes-${count}`);
    await writeCorpusNotes(corpusRoot, seed, count);
  }

  const stressRoot = join(outputRoot, "stress");
  await mkdir(stressRoot, { recursive: true });
  for (const sizeBytes of STRESS_SIZES) {
    await writeFile(join(stressRoot, `note-${sizeLabel(sizeBytes)}.md`), renderStressNote(sizeBytes));
  }

  await validateCorpus(seed, outputRoot);
  return outputRoot;
}

async function validateCorpus(seed = 0x5eed1234, outputRoot = DEFAULT_OUTPUT) {

  for (const vaultName of await readdir(FIXTURE_ROOT)) {
    const sourceVault = join(FIXTURE_ROOT, vaultName);
    if (!(await stat(sourceVault)).isDirectory()) continue;
    const copiedVault = join(outputRoot, "fixture-vaults", vaultName);
    await assertSameTree(sourceVault, copiedVault);
    const expectedCount = await countMarkdown(sourceVault);
    const actualCount = await countMarkdown(copiedVault);
    if (actualCount !== expectedCount) {
      throw new Error(`${vaultName} note count is ${actualCount}; expected ${expectedCount}`);
    }
  }

  for (const count of NOTE_COUNTS) {
    const corpusRoot = join(outputRoot, `notes-${count}`);
    const actualCount = await countMarkdown(corpusRoot);
    if (actualCount !== count) {
      throw new Error(`notes-${count} contains ${actualCount} notes; expected ${count}`);
    }
    for (let index = 0; index < count; index += 1) {
      const number = String(index + 1).padStart(5, "0");
      const source = await readFile(join(corpusRoot, `note-${number}.md`), "utf8");
      if (source !== renderCorpusNote(seed, index)) {
        throw new Error(`notes-${count}/note-${number}.md does not match seed ${seed}`);
      }
    }
  }

  for (const sizeBytes of STRESS_SIZES) {
    const source = await readFile(join(outputRoot, "stress", `note-${sizeLabel(sizeBytes)}.md`));
    if (source.byteLength !== sizeBytes) {
      throw new Error(`stress note is ${source.byteLength} bytes; expected ${sizeBytes}`);
    }
    const text = source.toString("utf8");
    for (const marker of ["| Column A | Column B |", "![Stress image]", "café 東京 🧭 Δοκιμή"]) {
      if (!text.includes(marker)) {
        throw new Error(`stress note ${sizeLabel(sizeBytes)} is missing ${marker}`);
      }
    }
  }
  return true;
}

async function writeCorpusNotes(corpusRoot, seed, count) {
  await mkdir(corpusRoot, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const number = String(index + 1).padStart(5, "0");
    await writeFile(join(corpusRoot, `note-${number}.md`), renderCorpusNote(seed, index));
  }
}

async function resetCorpusOutput(outputRoot) {
  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(outputRoot, { recursive: true });
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function sizeLabel(sizeBytes) {
  return sizeBytes === 1_024 * 1_024 ? "1mb" : `${sizeBytes / 1_024}kb`;
}

async function countMarkdown(root) {
  let count = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) count += await countMarkdown(path);
    else if (entry.isFile() && entry.name.endsWith(".md")) count += 1;
  }
  return count;
}

async function assertSameTree(sourceRoot, copiedRoot) {
  const sourceEntries = await listTree(sourceRoot);
  const copiedEntries = await listTree(copiedRoot);
  if (sourceEntries.length !== copiedEntries.length) {
    throw new Error(`fixture copy entry count differs: ${sourceRoot}`);
  }
  for (let index = 0; index < sourceEntries.length; index += 1) {
    const [sourcePath, sourceBytes] = sourceEntries[index];
    const [copiedPath, copiedBytes] = copiedEntries[index];
    if (sourcePath !== copiedPath || !sourceBytes.equals(copiedBytes)) {
      throw new Error(`fixture copy differs at ${sourcePath}`);
    }
  }
}

async function listTree(root, base = root) {
  const entries = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) entries.push(...await listTree(path, base));
    else if (entry.isFile()) entries.push([relative(base, path), await readFile(path)]);
  }
  return entries.toSorted(([left], [right]) => left.localeCompare(right));
}

async function main() {
  const [command = "generate", ...args] = process.argv.slice(2);
  const usage = "usage: node bench/corpus.mjs [generate|validate] [--seed INTEGER] [--output PATH]";
  if (args.length % 2 !== 0) throw new Error(usage);
  let seed = 0x5eed1234;
  let outputRoot = DEFAULT_OUTPUT;
  for (let index = 0; index < args.length; index += 2) {
    if (args[index] === "--seed") seed = parseSeed(args[index + 1]);
    else if (args[index] === "--output") outputRoot = resolve(args[index + 1]);
    else throw new Error(usage);
  }
  if (command === "generate") {
    await generateCorpus(seed, outputRoot);
    console.log(`generated and validated corpus at ${outputRoot} (seed ${seed})`);
  } else if (command === "validate") {
    await validateCorpus(seed, outputRoot);
    console.log(`validated corpus at ${outputRoot}`);
  } else {
    throw new Error(usage);
  }
}

function parseSeed(value) {
  const seed = Number(value);
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new Error(`seed must be an integer between 0 and 4294967295: ${value}`);
  }
  return seed;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
