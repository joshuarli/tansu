import { serverInstanceId, vaultId } from "../app/identity.ts";
import type { V2ApiClient } from "../app/v2-api.ts";
import { deleteSentCopies, IndexedDbSyncStore } from "./indexeddb-store.ts";
import { forgetVaults, listVaults } from "./known-vaults.ts";
import { LocalVault, type TabChannel } from "./local-vault.ts";

/**
 * Puts the offline copies of this browser between the web app and the server. Logging out deletes
 * every copy whose changes have all reached the server.
 */
export function createLocalApi(network: V2ApiClient): V2ApiClient {
  const vaults = new Map<string, LocalVault>();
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
        await deleteSentCopies();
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
      });
      vaults.set(store.name, opened);
      return opened.client;
    },
  };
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
