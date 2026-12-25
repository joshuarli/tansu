import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeImageDataAsWebp } from "../image-encoder.ts";
import { convertImageToWebp } from "../image-webp.ts";

vi.mock(import("../image-encoder.ts"), () => ({
  encodeImageDataAsWebp: vi.fn(async () => new Blob(["encoded"], { type: "image/webp" })),
}));

const encoded = vi.mocked(encodeImageDataAsWebp);

describe("the size of a converted image", () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => undefined,
      getImageData: (_x: number, _y: number, width: number, height: number) => ({ width, height }),
    } as unknown as RenderingContext);
  });

  afterEach(() => {
    encoded.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const image = (type: string, width: number, height: number) => {
    vi.stubGlobal("createImageBitmap", async () => ({ width, height, close: () => undefined }));
    return new Blob(["chosen"], { type });
  };

  it.each([
    ["image/jpeg", 4000, 3000, 2000, 1500],
    ["image/jpeg", 1000, 6000, 333, 2000],
    ["image/jpeg", 800, 600, 800, 600],
    ["image/webp", 4000, 1, 2000, 1],
  ])("shrinks %s of %i by %i to %i by %i", async (type, width, height, toWidth, toHeight) => {
    await convertImageToWebp(image(type, width, height), 0.8, 2000);
    expect(encoded).toHaveBeenCalledWith({ width: toWidth, height: toHeight }, 0.8);
  });

  it("keeps a WebP image that is small enough, or that has no limit", async () => {
    const small = image("image/webp", 800, 600);
    await expect(convertImageToWebp(small, 0.8, 2000)).resolves.toBe(small);
    const large = image("image/webp", 8000, 6000);
    await expect(convertImageToWebp(large, 0.8)).resolves.toBe(large);
    expect(encoded).not.toHaveBeenCalled();
  });
});
