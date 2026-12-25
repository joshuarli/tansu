import { startApp } from "./app.ts";
import { sendReport } from "./app/services.ts";
import { errorInfo, installClientLogCapture, logClientEvent } from "./dev-log.ts";
import { keepShell } from "./shell/register.ts";
import { startTelemetry } from "./telemetry/telemetry.ts";

const root = document.querySelector<HTMLElement>("#app");
if (root === null) {
  throw new Error("missing app root");
}

installClientLogCapture();
const skin = process.env["TANSU_SKIN"] ?? "default";
if (skin !== "default") {
  document.documentElement.dataset["skin"] = skin;
}
const release = process.env["TANSU_RELEASE"] ?? "";
if (release !== "") startTelemetry(release, sendReport);
startApp(root);
if (process.env["TANSU_WEB_HMR"] !== "1") {
  keepShell().catch((error: unknown) => {
    logClientEvent("warn", "client.storage", { error: errorInfo(error, "the page could not be kept") });
  });
}
