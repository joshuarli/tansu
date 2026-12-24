import { decodeV2Bootstrap, isRetryableV2Error, type V2ApiClient } from "../app/v2-api.ts";
import type { V2BootstrapResponse } from "../types.generated.ts";

const KEY = "tansu:known-vaults";
const ANSWER_WAIT_MS = 3000;

/** The server's vault list, or the last one this browser saw when the server does not answer in time. */
export async function listVaults(
  bootstrap: V2ApiClient["bootstrap"],
  signal?: AbortSignal,
): Promise<V2BootstrapResponse> {
  const known = recall();
  const limit = new AbortController();
  const timer = known === null ? undefined : setTimeout(() => limit.abort(), ANSWER_WAIT_MS);
  try {
    const answer = await bootstrap(signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal]));
    remember(answer);
    return answer;
  } catch (error) {
    if (known === null || signal?.aborted === true || !isRetryableV2Error(error)) throw error;
    return known;
  } finally {
    clearTimeout(timer);
  }
}

export function forgetVaults(): void {
  try {
    localStorage.removeItem(KEY);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

/** Forgets the vaults once the server refuses the session, so that a reload cannot open them before signing in. */
export function forgettingFetch(request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await request(input, init);
    if (response.status === 401) forgetVaults();
    return response;
  };
}

function remember(answer: V2BootstrapResponse) {
  try {
    localStorage.setItem(KEY, JSON.stringify(answer));
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

function recall(): V2BootstrapResponse | null {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === null ? null : decodeV2Bootstrap(JSON.parse(stored));
  } catch {
    return null;
  }
}
