const ASSET_FOLDER = "z-images/";
const EMBEDDED_IMAGE = /!\[\[([^\]|\r\n]+)|!\[[^\]\r\n]*\]\(<?([^)>\r\n]+)/g;
const IMAGE_FILE = /^[^/]+\.(?:webp|png|jpe?g|gif|svg)$/i;

/** The vault's name for an image as a note embeds it, or null when it is not one of the vault's images. */
export function assetName(embedded: string): string | null {
  const name = embedded.trim().replace(/^\//, "");
  if (name.startsWith(ASSET_FOLDER)) return name;
  return IMAGE_FILE.test(name) ? `${ASSET_FOLDER}${name}` : null;
}

/** The vault images that a note embeds, each once and in order. */
export function embeddedAssetNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const [, wiki, markdown] of source.matchAll(EMBEDDED_IMAGE)) {
    const name = assetName(wiki ?? decodedPath(markdown ?? ""));
    if (name !== null) names.add(name);
  }
  return names;
}

/** Markdown image paths are percent-encoded; wiki embeds are not. */
export function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
