import { isDeepStrictEqual } from "node:util";
import type { NodeUpdateStatus } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { RequiredWorkerProfileError } from "../config/required-worker-profile-error.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import type { ForkDevSourcePin } from "../infra/fork-dev.js";
import { parseForkVersion } from "../infra/fork-version.js";
import { compareOpenClawReleaseVersions } from "../infra/semver.js";
import { AUTO_UPDATE_STEP_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import type { NodeInvokeResult } from "./node-invoke.types.js";
import type { NodeWorkerSupervisorNodeProof } from "./node-runner-inventory-runtime.js";

export const MANAGED_NODE_UPDATE_TIMEOUT_MS = 10 * 60_000;

export type ManagedNodeVersionRequest = {
  nodeId: string;
  persona: { agentId: string; workspacePath: string };
  targetVersion: string;
  devSource?: ForkDevSourcePin | null;
  signal?: AbortSignal;
  /** The caller's current dispatch authority; asserted before the update request and after reconnect. */
  assertCurrent: () => void;
  timeoutMs?: number;
};

/** The authenticated pairing of the node to update; a stale node has no worker host proof yet. */
type ManagedNodeTarget = Pick<
  NodeWorkerSupervisorNodeProof,
  "nodeId" | "connId" | "pairingIdentity" | "pairingGeneration"
> & { workerHost?: NodeWorkerSupervisorNodeProof["workerHost"] };

type ManagedNodeVersionDeps = {
  getProof: (nodeId: string) => Promise<NodeWorkerSupervisorNodeProof | undefined>;
  /** The connected node whose runner reports `update-required`, so it cannot yet prove its persona. */
  getStaleNode?: (nodeId: string) => Promise<ManagedNodeTarget | undefined>;
  readVersion: (nodeId: string, connId: string) => string | undefined;
  canRequestUpdate: (nodeId: string) => boolean;
  resolveCompatibilityBridge?: (signal?: AbortSignal) => Promise<string>;
  requestUpdate: (request: {
    nodeId: string;
    connId: string;
    pairingGeneration: string;
    targetVersion: string;
    devSource?: ForkDevSourcePin | null;
    isDispatchAuthorized: () => boolean;
  }) => Promise<NodeInvokeResult>;
  readStatus: (nodeId: string) => NodeUpdateStatus | undefined;
  subscribe: (nodeId: string, notify: () => void) => () => void;
};

function isExactManagedNode(
  proof: NodeWorkerSupervisorNodeProof,
  request: Pick<ManagedNodeVersionRequest, "nodeId" | "persona">,
): boolean {
  const persona = proof.workerHost.persona;
  return (
    proof.nodeId === request.nodeId &&
    persona?.workerType === "managed" &&
    persona.agentId === request.persona.agentId &&
    persona.workspacePath === request.persona.workspacePath
  );
}

function isSameAuthority(before: ManagedNodeTarget, after: NodeWorkerSupervisorNodeProof): boolean {
  return (
    before.nodeId === after.nodeId &&
    before.pairingIdentity === after.pairingIdentity &&
    before.pairingGeneration === after.pairingGeneration &&
    (!before.workerHost || isDeepStrictEqual(before.workerHost.persona, after.workerHost.persona))
  );
}

function matchesRequestedSource(
  proof: NodeWorkerSupervisorNodeProof,
  request: ManagedNodeVersionRequest,
): boolean {
  return (
    request.devSource === undefined ||
    isDeepStrictEqual(proof.workerHost.forkDevSource, request.devSource)
  );
}

function parseRequestId(payloadJSON: string | null | undefined): string | undefined {
  try {
    const parsed: unknown = JSON.parse(payloadJSON ?? "");
    const requestId =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { requestId?: unknown }).requestId
        : undefined;
    return typeof requestId === "string" && requestId ? requestId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Aligns one exact enrolled managed node with the Gateway version through its native
 * `node.update`. Concurrent callers for the same pairing and target share one request, which
 * outlives the caller that started it; every caller still revalidates its own authority.
 */
export function createManagedNodeVersionAligner(deps: ManagedNodeVersionDeps) {
  const attempts = new Map<string, { proof: ManagedNodeTarget; promise: Promise<void> }>();

  const waitForUpdate = async (
    proof: ManagedNodeTarget,
    request: ManagedNodeVersionRequest,
    requestId: string,
    requiresSourceReceipt: boolean,
  ): Promise<void> => {
    const timeoutMs =
      request.timeoutMs ??
      (request.devSource
        ? 2 * AUTO_UPDATE_STEP_TIMEOUT_MS + MANAGED_NODE_UPDATE_TIMEOUT_MS
        : MANAGED_NODE_UPDATE_TIMEOUT_MS);
    const deadline = AbortSignal.timeout(timeoutMs);
    let wake!: () => void;
    let changed = new Promise<void>((resolve) => (wake = resolve));
    const unsubscribe = deps.subscribe(request.nodeId, () => wake());
    const describeTimeout = async () => {
      const status = deps.readStatus(request.nodeId);
      const live = await deps.getProof(request.nodeId).catch(() => undefined);
      const detail = !live
        ? "the node is offline"
        : status?.requestId === requestId
          ? `last update phase "${status.phase}"${status.reason ? `: ${status.reason}` : ""}`
          : "no update status was reported";
      return new RequiredWorkerProfileError(
        `Managed node ${request.nodeId} did not finish updating to ${request.targetVersion} within ${Math.round(timeoutMs / 1000)}s (${detail}); no fallback.`,
      );
    };
    try {
      for (;;) {
        const status = deps.readStatus(request.nodeId);
        const mine = status?.requestId === requestId ? status : undefined;
        if (mine?.phase === "failed") {
          throw new RequiredWorkerProfileError(
            `Managed node update to ${request.targetVersion} failed: ${mine.reason ?? "the node reported no reason"}`,
          );
        }
        const live = await deps.getProof(request.nodeId);
        if (live && live.connId !== proof.connId) {
          if (!isExactManagedNode(live, request) || !isSameAuthority(proof, live)) {
            throw new RequiredWorkerProfileError(
              "Managed node pairing or persona changed during its update; no fallback.",
            );
          }
          const version = deps.readVersion(live.nodeId, live.connId);
          if (mine?.phase === "done") {
            if (mine.targetVersion !== request.targetVersion) {
              throw new RequiredWorkerProfileError(
                `Managed node reported completion for ${mine.targetVersion ?? "an unknown target version"} instead of ${request.targetVersion}; no fallback.`,
              );
            }
            if (requiresSourceReceipt && !isDeepStrictEqual(mine.devSource, request.devSource)) {
              throw new RequiredWorkerProfileError(
                "Managed node reported completion for a different qualified source; no fallback.",
              );
            }
            if (!matchesRequestedSource(live, request)) {
              throw new RequiredWorkerProfileError(
                "Managed node reconnected without the requested qualified build source; no fallback.",
              );
            }
            if (version !== request.targetVersion) {
              throw new RequiredWorkerProfileError(
                `Managed node reconnected on ${version ?? "an unknown version"} instead of ${request.targetVersion}; no fallback.`,
              );
            }
            return;
          }
        }
        if (deadline.aborted) {
          throw await describeTimeout();
        }
        await racePromiseWithAbortSignal(changed, deadline, () => undefined).catch(() => {});
        changed = new Promise<void>((resolve) => (wake = resolve));
      }
    } finally {
      unsubscribe();
    }
  };

  const runSingleUpdate = async (
    proof: ManagedNodeTarget,
    request: ManagedNodeVersionRequest,
  ): Promise<void> => {
    if (!deps.canRequestUpdate(proof.nodeId)) {
      throw new RequiredWorkerProfileError(
        `Managed node ${proof.nodeId} is not on ${request.targetVersion} and cannot update itself from here; update it by hand. No fallback.`,
      );
    }
    const requiresSourceReceipt =
      request.devSource !== undefined &&
      (request.devSource !== null ||
        deps.readVersion(proof.nodeId, proof.connId) === request.targetVersion);
    const result = await deps.requestUpdate({
      nodeId: proof.nodeId,
      connId: proof.connId,
      pairingGeneration: proof.pairingGeneration,
      targetVersion: request.targetVersion,
      ...(requiresSourceReceipt ? { devSource: request.devSource } : {}),
      isDispatchAuthorized: () => {
        try {
          request.signal?.throwIfAborted();
          request.assertCurrent();
          return true;
        } catch {
          return false;
        }
      },
    });
    if (!result.ok) {
      throw new RequiredWorkerProfileError(
        `Managed node did not accept the update to ${request.targetVersion}: ${result.error?.message ?? "no detail"}`,
      );
    }
    const requestId = parseRequestId(result.payloadJSON);
    if (!requestId) {
      throw new RequiredWorkerProfileError(
        "Managed node accepted the update without a request ID; no fallback.",
      );
    }
    await waitForUpdate(proof, request, requestId, requiresSourceReceipt);
  };

  const runAttempt = async (
    proof: ManagedNodeTarget,
    request: ManagedNodeVersionRequest,
  ): Promise<void> => {
    // Old managed nodes cannot parse the new full upstream beta name. Do the one
    // native legacy bridge first on use, under this same coalesced parent request.
    // Never update idle nodes or let a disconnected/replaced pairing continue.
    const currentVersion = deps.readVersion(proof.nodeId, proof.connId);
    const currentFork = currentVersion ? parseForkVersion(currentVersion) : null;
    const targetFork = parseForkVersion(request.targetVersion);
    let live: ManagedNodeTarget = proof;
    if (currentFork?.legacy && targetFork && !targetFork.legacy) {
      if (!deps.resolveCompatibilityBridge) {
        throw new RequiredWorkerProfileError(
          "Managed node compatibility bridge is unavailable; no fallback.",
        );
      }
      const bridge = await deps.resolveCompatibilityBridge(request.signal);
      request.signal?.throwIfAborted();
      request.assertCurrent();
      if ((compareOpenClawReleaseVersions(currentFork.version, bridge) ?? 0) < 0) {
        await runSingleUpdate(proof, {
          ...request,
          targetVersion: bridge,
          devSource: undefined,
          timeoutMs: request.timeoutMs ?? MANAGED_NODE_UPDATE_TIMEOUT_MS,
        });
        request.signal?.throwIfAborted();
        request.assertCurrent();
        const updated = await deps.getProof(request.nodeId);
        request.assertCurrent();
        if (
          !updated ||
          !isExactManagedNode(updated, request) ||
          !isSameAuthority(proof, updated) ||
          deps.readVersion(updated.nodeId, updated.connId) !== bridge
        ) {
          throw new RequiredWorkerProfileError(
            "Managed node compatibility bridge did not retain the exact paired persona; no fallback.",
          );
        }
        live = updated;
      }
    }
    await runSingleUpdate(live, request);
  };

  return async function alignManagedNodeVersion(request: ManagedNodeVersionRequest): Promise<void> {
    request.signal?.throwIfAborted();
    request.assertCurrent();
    const current = await racePromiseWithAbortSignal(deps.getProof(request.nodeId), request.signal);
    request.assertCurrent();
    const key = JSON.stringify([
      request.nodeId,
      request.persona.agentId,
      request.persona.workspacePath,
      request.targetVersion,
      request.devSource?.metadataCommit,
      request.devSource?.sourceCommit,
    ]);
    // An in-flight update for this exact persona and target is joined before any version or
    // proof requirement: the node is legitimately offline or on the new version until it settles.
    let attempt = attempts.get(key);
    if (attempt) {
      if (
        current &&
        !(isExactManagedNode(current, request) && isSameAuthority(attempt.proof, current))
      ) {
        throw new RequiredWorkerProfileError(
          "Managed node pairing or persona differs from the update in progress; no fallback.",
        );
      }
    } else {
      // A node on an older release cannot declare its persona, so the Gateway's own binding
      // names it; the exact persona is verified once it reconnects on the target version.
      const target = current ?? (await deps.getStaleNode?.(request.nodeId));
      request.assertCurrent();
      if (!target) {
        throw new RequiredWorkerProfileError(
          `Managed node ${request.nodeId} is offline or has no current signed transport proof; no fallback.`,
        );
      }
      if (current && !isExactManagedNode(current, request)) {
        throw new RequiredWorkerProfileError(
          "Managed node identity or workspace mismatch; no fallback.",
        );
      }
      if ([...attempts.values()].some((other) => other.proof.nodeId === target.nodeId)) {
        throw new RequiredWorkerProfileError(
          "A different update is already in progress for this managed node; no fallback.",
        );
      }
      if (!current && deps.readVersion(target.nodeId, target.connId) === request.targetVersion) {
        throw new RequiredWorkerProfileError(
          `Managed node ${request.nodeId} is on ${request.targetVersion} but its runner is outdated; refresh its native launcher from Devices. No fallback.`,
        );
      }
      if (current && deps.readVersion(current.nodeId, current.connId) === request.targetVersion) {
        if (
          matchesRequestedSource(current, request) ||
          (request.devSource === null && current.workerHost.forkDevSource === undefined)
        )
          return;
        if (
          current.workerHost.forkDevSource === undefined ||
          current.workerHost.forkSourceTransition !== true
        ) {
          throw new RequiredWorkerProfileError(
            "This managed node launcher cannot report its qualified build source. Refresh its native launcher from Devices before changing source at the same version.",
          );
        }
      }
      const started = { proof: target, promise: runAttempt(target, request) };
      attempt = started;
      attempts.set(key, started);
      const clear = () => {
        if (attempts.get(key) === started) {
          attempts.delete(key);
        }
      };
      void started.promise.then(clear, clear);
    }
    const original = attempt.proof;
    await racePromiseWithAbortSignal(attempt.promise, request.signal);
    request.assertCurrent();
    const live = await racePromiseWithAbortSignal(deps.getProof(request.nodeId), request.signal);
    request.assertCurrent();
    if (
      !live ||
      !isExactManagedNode(live, request) ||
      !isSameAuthority(original, live) ||
      deps.readVersion(live.nodeId, live.connId) !== request.targetVersion ||
      !matchesRequestedSource(live, request)
    ) {
      throw new RequiredWorkerProfileError(
        "Managed node is no longer the exact updated pairing and persona; no fallback.",
      );
    }
  };
}
