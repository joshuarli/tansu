import { encodeImageDataAsWebp } from "./image-encoder.js";
import type { EditorImageUploadResult } from "./tansu-extensions.js";

/** Shrinks the image so that neither side is longer than `longestSide` pixels. A WebP image that needs no change stays as it is. */
export async function convertImageToWebp(file: Blob, quality: number, longestSide = Infinity): Promise<Blob> {
  const isWebp = file.type === "image/webp";
  if (isWebp && longestSide === Infinity) return file;
  const bitmap = await createImageBitmap(file);
  if (isWebp && Math.max(bitmap.width, bitmap.height) <= longestSide) {
    bitmap.close();
    return file;
  }
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, longestSide / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  try {
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Could not create an image conversion context");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const image = await encodeImageDataAsWebp(context.getImageData(0, 0, canvas.width, canvas.height), quality);
    if (image.type !== "image/webp") throw new Error("Browser did not convert the image to WebP");
    return image;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    bitmap.close();
  }
}

export function webpAssetMarkdown(result: EditorImageUploadResult): string {
  const prefix = "z-images/";
  const assetName = result.name.startsWith(prefix) ? result.name.slice(prefix.length) : "";
  if (
    assetName === "" ||
    assetName.includes("/") ||
    assetName.includes("\\") ||
    !assetName.endsWith(".webp") ||
    result.markdown.trim() === ""
  ) {
    throw new TypeError("Image upload returned an invalid WebP asset");
  }
  return result.markdown;
}
