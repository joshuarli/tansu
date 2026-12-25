import { ClientStorageFailureError } from "../app/browser-storage.ts";
import { V2ApiError, V2ProtocolError } from "../app/v2-api.ts";
import type { BrowserErrorCode } from "../types.generated.ts";
import { assetNumber } from "./asset-number.ts";
import type { Work } from "./measure.ts";
import { isNetworkFailure } from "./requests.ts";

const CODES = new Map<string, BrowserErrorCode>([
  ["TypeError", "client.type_error"],
  ["RangeError", "client.range_error"],
  ["ReferenceError", "client.reference_error"],
  ["SyntaxError", "client.syntax_error"],
  ["AggregateError", "client.aggregate_error"],
]);

/** Says what kind of error it is, and nothing of what it says. */
export function errorCode(error: unknown): BrowserErrorCode {
  if (error instanceof ClientStorageFailureError) return `storage.${error.kind}`;
  if (error instanceof V2ProtocolError) return "api.incompatible";
  if (isNetworkFailure(error)) return "api.unreachable";
  if (error instanceof V2ApiError) {
    if (error.kind === null && error.status >= 500) return "api.unreachable";
    return error.kind?.code === "auth_required" ? "api.signed_out" : "api.refused";
  }
  if (error instanceof DOMException) return error.name === "QuotaExceededError" ? "storage.quota" : "client.dom_exception";
  return error instanceof Error ? CODES.get(error.name) ?? "client.error" : "client.other";
}

/**
 * Where in the built files the error came from, as numbers. `scripts/locate-error.mjs` turns them
 * back into a source line.
 */
export function errorPlace(error: unknown): Work {
  const stack = error instanceof Error ? error.stack : undefined;
  const frame = stack?.match(/\/assets\/([\w.-]+\.js):(\d+):(\d+)/);
  const [, file, line, column] = frame ?? [];
  return file === undefined ? {} : { asset: assetNumber(file), line: Number(line), column: Number(column) };
}