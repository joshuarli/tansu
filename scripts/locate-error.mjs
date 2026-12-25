import { readdir, readFile } from "node:fs/promises";
import { SourceMap } from "node:module";
import { join, resolve } from "node:path";

import { assetNumber } from "../web/ts/telemetry/asset-number.ts";

const MAPS = resolve(import.meta.dirname, "../web/source-maps");
const ASSETS = resolve(import.meta.dirname, "../web/dist/assets");

const [release, ...numbers] = process.argv.slice(2);
const [asset, line, column] = numbers.map(Number);
if (!/^[0-9a-f]{12}$/.test(release ?? "") || numbers.length !== 3 || !numbers.every((number) => /^\d+$/.test(number))) {
  console.error("usage: node scripts/locate-error.mjs RELEASE ASSET LINE COLUMN");
  process.exit(2);
}
const file = (await readdir(MAPS).catch(() => [])).map((name) => name.replace(/\.map$/, "")).find((name) => assetNumber(name) === asset);
if (file === undefined) {
  console.error(`web/source-maps is not from the build of this release. Check out ${release} and run:\n  TANSU_RELEASE=${release} pnpm run build`);
  process.exit(1);
}
const map = new SourceMap(JSON.parse(await readFile(join(MAPS, `${file}.map`), "utf8")));
const { fileName, lineNumber, columnNumber } = map.findOrigin(line, column);
if (fileName === undefined) {
  console.error(`${file} has no source for ${line}:${column}`);
  process.exit(1);
}
console.log(`${resolve(ASSETS, fileName)}:${lineNumber}:${columnNumber}`);
