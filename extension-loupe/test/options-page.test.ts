import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const optionsHtml = readFileSync(resolve(import.meta.dirname, "../src/options.html"), "utf8");
const optionsBody = /<body>([\s\S]*)<\/body>/.exec(optionsHtml)?.[1]?.replace(/<script[\s\S]*?<\/script>/, "");

interface FakeStorage {
  values: Record<string, unknown>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
}

function fakeStorage(values: Record<string, unknown> = {}): FakeStorage {
  const storage: FakeStorage = {
    values,
    get: vi.fn(async (key: string) => (key in storage.values ? { [key]: storage.values[key] } : {})),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(storage.values, items);
    }),
  };
  return storage;
}

async function openOptionsPage(storage: FakeStorage) {
  document.body.innerHTML = optionsBody ?? "";
  vi.stubGlobal("chrome", { storage: { local: storage } });
  vi.resetModules();
  await import("../src/options.ts");
  const urlInput = document.querySelector<HTMLInputElement>("#tansu-url")!;
  const status = document.querySelector<HTMLDivElement>("#status")!;
  const saveButton = document.querySelector<HTMLButtonElement>("#save")!;
  return { urlInput, status, saveButton };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

test("options page shows the saved Tansu origin", async () => {
  const { urlInput, status } = await openOptionsPage(
    fakeStorage({ tansuOrigin: "http://localhost:3000" }),
  );

  expect(urlInput.value).toBe("http://localhost:3000");
  expect(status.textContent).toBe("");
});

test("options page starts empty before a Tansu origin is saved", async () => {
  const { urlInput } = await openOptionsPage(fakeStorage());

  expect(urlInput.value).toBe("");
});

test("options page saves the normalized origin and shows it again after reload", async () => {
  const storage = fakeStorage();
  const { urlInput, status, saveButton } = await openOptionsPage(storage);

  urlInput.value = "  https://tansu.example.com/notes?x=1#top ";
  saveButton.click();

  await vi.waitFor(() => expect(status.textContent).toBe("Saved."));
  expect(status.className).toBe("");
  expect(urlInput.value).toBe("https://tansu.example.com");
  expect(storage.values).toStrictEqual({ tansuOrigin: "https://tansu.example.com" });

  const reloaded = await openOptionsPage(storage);
  expect(reloaded.urlInput.value).toBe("https://tansu.example.com");
});

test("options page rejects a non-http URL without writing storage", async () => {
  const storage = fakeStorage({ tansuOrigin: "http://localhost:3000" });
  const { urlInput, status, saveButton } = await openOptionsPage(storage);

  urlInput.value = "ftp://tansu.example.com";
  saveButton.click();

  await vi.waitFor(() => expect(status.textContent).toBe("Enter an http or https URL."));
  expect(status.className).toBe("error");
  expect(storage.set).not.toHaveBeenCalled();
  expect(storage.values).toStrictEqual({ tansuOrigin: "http://localhost:3000" });
  expect(saveButton.disabled).toBeFalsy();
});

test("options page reports a failed save and keeps the stored origin", async () => {
  const storage = fakeStorage({ tansuOrigin: "http://localhost:3000" });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const { urlInput, status, saveButton } = await openOptionsPage(storage);
  storage.set.mockRejectedValueOnce(new Error("quota exceeded"));

  urlInput.value = "https://tansu.example.com/";
  saveButton.click();

  await vi.waitFor(() => expect(status.textContent).toBe("Could not save the Tansu URL."));
  expect(status.className).toBe("error");
  expect(storage.values).toStrictEqual({ tansuOrigin: "http://localhost:3000" });
  expect(urlInput.value).toBe("https://tansu.example.com/");
  expect(saveButton.disabled).toBeFalsy();
  expect(logged).toHaveBeenCalledTimes(1);

  saveButton.click();

  await vi.waitFor(() => expect(status.textContent).toBe("Saved."));
  expect(status.className).toBe("");
  expect(storage.values).toStrictEqual({ tansuOrigin: "https://tansu.example.com" });
});

test("options page disables Save while a write is in flight", async () => {
  const storage = fakeStorage();
  let finishWrite: () => void = () => {};
  storage.set.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishWrite = resolve;
      }),
  );
  const { urlInput, status, saveButton } = await openOptionsPage(storage);

  urlInput.value = "https://tansu.example.com";
  saveButton.click();

  await vi.waitFor(() => expect(saveButton.disabled).toBeTruthy());
  finishWrite();
  await vi.waitFor(() => expect(status.textContent).toBe("Saved."));
  expect(saveButton.disabled).toBeFalsy();
});

test("options page reports unreadable or invalid saved settings", async () => {
  const unreadable = fakeStorage();
  unreadable.get.mockRejectedValueOnce(new Error("storage unavailable"));
  const first = await openOptionsPage(unreadable);

  expect(first.status.textContent).toBe("Could not read the saved Tansu URL.");
  expect(first.status.className).toBe("error");
  expect(first.urlInput.value).toBe("");

  const invalid = await openOptionsPage(fakeStorage({ tansuOrigin: 42 }));

  expect(invalid.status.textContent).toBe("Could not read the saved Tansu URL.");
  expect(invalid.status.className).toBe("error");
});
