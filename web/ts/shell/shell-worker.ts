import { type Shell, ShellCache } from "./shell-cache.ts";

declare const TANSU_SHELL: Shell;

type LifecycleEvent = Event & { waitUntil: (work: Promise<unknown>) => void };
type InstallEvent = LifecycleEvent & {
  addRoutes?: (rules: { condition: { urlPattern: string }; source: "network" }[]) => Promise<void>;
};
type RequestEvent = LifecycleEvent & { request: Request; respondWith: (response: Promise<Response>) => void };
type WorkerScope = {
  addEventListener: {
    (type: "install", listener: (event: InstallEvent) => void): void;
    (type: "activate", listener: (event: LifecycleEvent) => void): void;
    (type: "fetch", listener: (event: RequestEvent) => void): void;
  };
  skipWaiting: () => Promise<void>;
  clients: { claim: () => Promise<void> };
};

const scope = globalThis as unknown as WorkerScope;
const shell = new ShellCache(TANSU_SHELL, {
  caches,
  fetch: globalThis.fetch.bind(globalThis),
  origin: location.origin,
});

scope.addEventListener("install", (event) => {
  // Spares API requests the start of an idle worker in browsers that support static routes.
  event.waitUntil(Promise.all([
    event.addRoutes?.([{ condition: { urlPattern: "/api/*" }, source: "network" }]).catch(() => undefined),
    shell.install(),
  ]).then(() => scope.skipWaiting()));
});

scope.addEventListener("activate", (event) => {
  event.waitUntil(shell.deleteOthers().then(() => scope.clients.claim()));
});

scope.addEventListener("fetch", (event) => {
  const response = shell.answer(event.request);
  if (response !== null) event.respondWith(response);
});
