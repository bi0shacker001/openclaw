import { isSameGatewayLockIdentity } from "../infra/gateway-lock-payload.js";
import { generateSecureToken } from "../infra/secure-random.js";
import {
  startManagedGatewayProcess,
  type ManagedGatewayLaunch,
  type ManagedGatewayProcess,
} from "./managed-gateway-process.js";
import type { ManagedGatewaySharedRootConfig } from "./managed-gateway-shared-root-config.js";

export type ManagedGatewayState = "stopped" | "started" | "failed";
export type ManagedGatewayAction = "start" | "stop" | "status" | "setSharedRoot";

export type ManagedGatewayControl = {
  parentConnected(): void;
  parentDisconnected(): Promise<void>;
  request(
    action: ManagedGatewayAction,
    sharedRoot?: string | null,
  ): Promise<{
    state: ManagedGatewayState;
    sharedRoot?: string;
    sharedRootEditable?: true;
    unmanageable?: true;
  }>;
  /**
   * Runs a native request against the already-started child. Never starts it. The signal aborts and the
   * result is discarded if the parent connection, the child process or its generation changes.
   */
  query<T>(run: (signal: AbortSignal, port: number, token: string) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

type Entry = {
  token: string;
  handle?: ManagedGatewayProcess;
  exitError?: Error;
  stopping?: boolean;
  queries: Set<AbortController>;
};

/**
 * Subordinate child lifecycle. The child starts only on an explicit start request made while the
 * current parent connection is live; it never starts from the profile alone and never resumes on
 * reconnect. This is not a readiness claim.
 */
export function createManagedGatewayControl(params: {
  launch: ManagedGatewayLaunch;
  sharedRootConfig?: ManagedGatewaySharedRootConfig;
  startProcess?: typeof startManagedGatewayProcess;
  onFailure?: (error: Error) => void;
}): ManagedGatewayControl {
  const startProcess = params.startProcess ?? startManagedGatewayProcess;
  let connected = false;
  let closed = false;
  let generation = 0;
  let state: ManagedGatewayState = "stopped";
  let current: Entry | undefined;
  let chain: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = chain.then(task);
    chain = result.catch(() => undefined);
    return result;
  };
  const report = (error: Error) => {
    try {
      params.onFailure?.(error);
    } catch {
      // A failing reporter must not affect the node.
    }
  };
  const abortQueries = (entry: Entry | undefined) => {
    for (const controller of entry?.queries ?? []) {
      controller.abort(new Error("Managed Gateway query fenced"));
    }
  };
  const revoke = () => {
    connected = false;
    generation += 1;
    abortQueries(current);
  };

  const stopCurrent = async () => {
    const entry = current;
    if (entry) {
      entry.stopping = true;
    }
    abortQueries(entry);
    if (entry?.handle) {
      try {
        await entry.handle.stop();
      } catch (error) {
        state = "failed";
        throw error;
      }
    }
    current = undefined;
    state = "stopped";
  };

  let sharedRootEditable = false;
  let unmanageable = false;
  const readSharedRoot = async () => {
    if (!params.sharedRootConfig) return;
    const result = await params.sharedRootConfig.read();
    params.launch.sharedRoot = result.root;
    sharedRootEditable = result.editable;
    unmanageable = result.unmanageable === true;
  };
  const status = () => ({
    state,
    ...(params.launch.sharedRoot ? { sharedRoot: params.launch.sharedRoot } : {}),
    ...(sharedRootEditable ? { sharedRootEditable: true as const } : {}),
    ...(unmanageable ? { unmanageable: true as const } : {}),
  });

  const startCurrent = async (startGeneration: number) => {
    if (closed || !connected || startGeneration !== generation) {
      throw new Error("Managed Gateway start rejected: parent connection is not current");
    }
    if (current) {
      return;
    }
    await readSharedRoot();
    if (closed || !connected || startGeneration !== generation) {
      throw new Error("Managed Gateway start rejected: parent connection was lost");
    }
    if (unmanageable) {
      state = "failed";
      return;
    }
    const entry: Entry = {
      token: generateSecureToken({ bytes: 32, redact: true }),
      queries: new Set(),
    };
    const onUnexpectedExit = (error: Error) => {
      entry.exitError = error;
      abortQueries(entry);
      if (current === entry) {
        current = undefined;
        state = "failed";
        report(error);
      }
    };
    let handle: ManagedGatewayProcess;
    try {
      handle = await startProcess({ launch: params.launch, token: entry.token, onUnexpectedExit });
    } catch (error) {
      state = "failed";
      report(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    entry.handle = handle;
    if (closed || !connected || startGeneration !== generation) {
      // Parent lost while the spawn was pending: do not leave an orphan.
      try {
        await handle.stop();
      } catch (error) {
        current = entry;
        state = "failed";
        throw error;
      }
      throw new Error("Managed Gateway start rejected: parent connection was lost");
    }
    if (entry.exitError) {
      state = "failed";
      report(entry.exitError);
      return;
    }
    current = entry;
    state = "started";
  };

  return {
    parentConnected() {
      if (closed) {
        return;
      }
      generation += 1;
      connected = true;
    },
    parentDisconnected() {
      revoke();
      return enqueue(stopCurrent);
    },
    async request(action, sharedRoot) {
      if (action === "status") {
        return enqueue(async () => {
          if (!current) await readSharedRoot();
          return status();
        });
      }
      if (action === "stop") {
        await enqueue(stopCurrent);
        return status();
      }
      if (action === "setSharedRoot") {
        const requestGeneration = generation;
        const assertCurrent = () => {
          if (
            closed ||
            !connected ||
            requestGeneration !== generation ||
            current ||
            state !== "stopped"
          ) {
            throw new Error(
              "Stop the managed Gateway before changing its shared workspace under the current parent",
            );
          }
        };
        return enqueue(async () => {
          assertCurrent();
          await readSharedRoot();
          assertCurrent();
          if (unmanageable) {
            throw new Error("Gateway refuses managed takeover");
          }
          if (!params.sharedRootConfig || sharedRoot === undefined)
            throw new Error("Shared workspace configuration unavailable");
          params.launch.sharedRoot = await params.sharedRootConfig.write(sharedRoot, assertCurrent);
          sharedRootEditable = true;
          return status();
        });
      }
      if (closed || !connected) {
        throw new Error("Managed Gateway start rejected: no connected parent");
      }
      const startGeneration = generation;
      await enqueue(() => startCurrent(startGeneration));
      return status();
    },
    async query(run) {
      const entry = current;
      const queryGeneration = generation;
      const isCurrent = () =>
        !closed &&
        connected &&
        queryGeneration === generation &&
        current === entry &&
        !entry?.stopping &&
        state === "started";
      if (!entry?.handle || !isCurrent()) {
        throw new Error(
          "Managed Gateway query rejected: child is not started by the current parent",
        );
      }
      const controller = new AbortController();
      entry.queries.add(controller);
      try {
        const owner = await entry.handle.verifyServing(controller.signal);
        controller.signal.throwIfAborted();
        const result = await run(controller.signal, owner.port, entry.token);
        if (controller.signal.aborted || !isCurrent()) {
          throw new Error("Managed Gateway query result discarded: child or parent changed");
        }
        const currentOwner = await entry.handle.verifyServing(controller.signal);
        if (
          controller.signal.aborted ||
          !isCurrent() ||
          !isSameGatewayLockIdentity(owner, currentOwner) ||
          owner.port !== currentOwner.port
        ) {
          throw new Error("Managed Gateway query result discarded: child or parent changed");
        }
        return result;
      } finally {
        entry.queries.delete(controller);
      }
    },
    close() {
      closed = true;
      revoke();
      return enqueue(stopCurrent);
    },
  };
}
