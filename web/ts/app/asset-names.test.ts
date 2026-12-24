import { describe, expect, it } from "vitest";

import { assetName, embeddedAssetNames } from "./asset-names.ts";

describe("vault image names", () => {
  it("finds images in every way a note can embed them", () => {
    const source = [
      "![[z-images/full.webp|320]] and ![[bare.PNG]]",
      "![[Pasted image 2026.png|200]]",
      "![alt](/z-images/slash.webp) ![](Pasted%20image%202.png) ![x](z-images/last.gif)",
      "![[bare.PNG]] ![[Another note]] ![remote](https://example.com/a.png) [[link.webp]]",
    ].join("\n");
    expect([...embeddedAssetNames(source)]).toStrictEqual([
      "z-images/full.webp",
      "z-images/bare.PNG",
      "z-images/Pasted image 2026.png",
      "z-images/slash.webp",
      "z-images/Pasted image 2.png",
      "z-images/last.gif",
    ]);
  });

  it("leaves names outside the image folder alone", () => {
    expect(["notes/photo.webp", "https://example.com/a.png", "text.md"].map(assetName)).toStrictEqual([null, null, null]);
  });
});
