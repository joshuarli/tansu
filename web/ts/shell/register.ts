/** Installs the worker that loads the page without the server. Does nothing where the browser has no service workers. */
export async function keepShell(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  if (document.readyState !== "complete") {
    await new Promise((resolve) => {
      window.addEventListener("load", resolve, { once: true });
    });
  }
  await navigator.serviceWorker.register("/shell-worker.js");
}
