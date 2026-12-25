import { type ServerIdentity, serverInstanceId, vaultId } from "../app/identity.ts";
import { Outbox } from "../app/outbox.ts";
import { type V2ApiClient, V2ApiError } from "../app/v2-api.ts";
import { deleteSentCopies, IndexedDbSyncStore } from "./indexeddb-store.ts";
import { forgetVaults, listVaults } from "./known-vaults.ts";
import { LocalVault, type TabChannel } from "./local-vault.ts";
import type { SearchHunt } from "../types.generated.ts";

const MAX_WAITING_HUNTS = 200;

/**
 * Puts the offline copies of this browser between the web app and the server. Logging out deletes
 * every copy whose changes have all reached the server, and the searches that wait for the journal.
 */
export function createLocalApi(network: V2ApiClient): V2ApiClient {
  const vaults = new Map<string, LocalVault>();
  const hunts = new Outbox<{ vault: ServerIdentity; hunt: SearchHunt }>({
    name: "tansu-hunts",
    limit: MAX_WAITING_HUNTS,
    batch: 1,
    deliver: async (items) => {
      for (const { vault, hunt } of items) await sendHunt(network, vault, hunt);
    },
  });
  return {
    ...network,
    bootstrap: (signal) => listVaults(network.bootstrap, signal),
    auth: {
      ...network.auth,
      logout: async (signal) => {
        await network.auth.logout(signal);
        forgetVaults();
        await Promise.all([...vaults.values()].map((vault) => vault.close()));
        vaults.clear();
        await Promise.all([deleteSentCopies(), hunts.clear()]);
      },
    },
    forVault: (server, vault) => {
      const identity = { serverInstanceId: serverInstanceId(server), vaultId: vaultId(vault) };
      const store = IndexedDbSyncStore.of(identity);
      const open = vaults.get(store.name);
      if (open !== undefined) return open.client;
      const opened = new LocalVault({
        network,
        vault: identity,
        store,
        tabs: tabChannel(store.name),
        wait,
        newId: () => crypto.randomUUID().replaceAll("-", ""),
        now: Date.now,
        keepHunt: (hunt) => hunts.add({ vault: identity, hunt }),
      });
      vaults.set(store.name, opened);
      return opened.client;
    },
  };
}

/** A hunt that the server can never take, because its vault is gone or its format is old, is let go. */
async function sendHunt(network: V2ApiClient, { serverInstanceId: server, vaultId: vault }: ServerIdentity, hunt: SearchHunt): Promise<void> {
  try {
    await network.forVault(server, vault).recordHunt(hunt);
  } catch (error) {
    const code = error instanceof V2ApiError ? error.kind?.code : undefined;
    if (code !== "bad_request" && code !== "vault_not_found" && code !== "server_instance_mismatch") throw error;
  }
}

function tabChannel(name: string): TabChannel {
  if (typeof BroadcastChannel === "undefined") {
    return { send: () => undefined, listen: () => undefined, close: () => undefined };
  }
  const channel = new BroadcastChannel(name);
  return {
    send: (noteIds) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes no target origin.
      channel.postMessage(noteIds);
    },
    listen: (onWrite) => {
      channel.addEventListener("message", ({ data }: MessageEvent<string[]>) => onWrite(data));
    },
    close: () => channel.close(),
  };
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish);
  });
}
