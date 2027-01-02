import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  ErrorCodes,
  errorShape,
  missingScopeErrorShape,
  validateNodePairApproveParams,
  validateNodePairListParams,
  validateNodePairRejectParams,
  validateNodePairRemoveParams,
  validateNodeRenameParams,
  validateNodeUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { isNodePairingGenerationCurrent } from "../../infra/device-pairing-node-state.js";
import {
  approveNodePairing,
  getPendingNodePairing,
  listNodePairing,
  rejectNodePairing,
  renamePairedNode,
} from "../../infra/device-pairing-node.js";
import {
  getPairedDevice,
  listApprovedPairedDeviceRoles,
  removePairedDeviceRole,
} from "../../infra/device-pairing.js";
import { readForkCompatibilityBridge } from "../../infra/fork-release.js";
import { isForkVersion, parseForkVersion } from "../../infra/fork-version.js";
import {
  NODE_LAUNCHER_REFRESH_COMMAND,
  NODE_ROLE_CONVERT_COMMAND,
} from "../../infra/node-commands.js";
import { compareOpenClawReleaseVersions } from "../../infra/semver.js";
import { AUTO_UPDATE_STEP_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import { resolveRuntimeServiceForkDevSourcePin, VERSION } from "../../version.js";
import { reconcileRevokedDeviceWorker } from "../device-worker-revocation.js";
import {
  canRequestNodeLauncherRefresh,
  canRequestNodeUpdate,
  getNodeWorkerSupervisorTransport,
  invokeNodeLauncherRefresh,
  invokeNodeUpdate,
  readNodeUpdateStatus,
  setNodeUpdateStatus,
  invalidateNodeCatalog,
} from "../node-registry-private.js";
import { clearRemovedNodeRuntimeState } from "../node-runtime-state.js";
import type { NodeSession } from "../node-session.types.js";
import { invalidateNodeWakeState } from "../node-wake-state.js";
import { PAIRING_SCOPE } from "../operator-scopes.js";
import { broadcastRejectedNodePairing } from "../pairing-events.js";
import {
  deniesCrossDeviceManagement,
  pairedDeviceHasNonOperatorRole,
  resolveDeviceManagementAuthz,
  resolveDeviceSessionAuthz,
  type DeviceManagementAuthz,
} from "./device-management-authz.js";
import { emitDeviceManagementSecurityEvent } from "./device-management-security.js";
import { refreshConnectedNodeSurfaceCaches } from "./nodes.read.js";
import { respondUnavailableOnThrow } from "./response.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./shared-types.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

function emitNodePairingDeniedSecurityEvent(params: {
  authz: DeviceManagementAuthz;
  nodeId: string;
  controlId: "node.pair.approve" | "node.pair.reject" | "node.rename" | "node.update";
}): void {
  emitDeviceManagementSecurityEvent({
    action: "device.pairing.denied",
    outcome: "denied",
    severity: "medium",
    authz: params.authz,
    targetDeviceId: params.nodeId,
    policyId: "gateway.device-pairing",
    decision: "deny",
    controlId: params.controlId,
    reason: "device-ownership-mismatch",
    attributes: { role: "node" },
  });
}

async function enforcePendingNodePairingOwnership(params: {
  requestId: string;
  mutation: "approve" | "reject";
  client: GatewayClient | null;
  context: Pick<GatewayRequestContext, "logGateway">;
  respond: RespondFn;
}): Promise<boolean> {
  const action = params.mutation === "approve" ? "approval" : "rejection";
  const controlId = params.mutation === "approve" ? "node.pair.approve" : "node.pair.reject";
  const deniedMessage = `node pairing ${action} denied`;
  const pending = await getPendingNodePairing(params.requestId);
  const sessionAuthz = resolveDeviceSessionAuthz(params.client);
  if (!pending) {
    if (sessionAuthz.callerDeviceId && !sessionAuthz.isAdminCaller) {
      params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deniedMessage));
      return false;
    }
    return true;
  }

  const authz = resolveDeviceManagementAuthz(params.client, pending.nodeId);
  if (!deniesCrossDeviceManagement(authz)) {
    return true;
  }
  params.context.logGateway.warn(
    `${deniedMessage} node=${pending.nodeId} reason=device-ownership-mismatch`,
  );
  emitNodePairingDeniedSecurityEvent({
    authz,
    nodeId: pending.nodeId,
    controlId,
  });
  params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deniedMessage));
  return false;
}

function emitNodeRoleRemovalSecurityEvent(params: {
  authz: DeviceManagementAuthz;
  deviceId: string;
  reason?: string;
  removedDevice?: boolean;
}): void {
  const denied = params.reason !== undefined;
  emitDeviceManagementSecurityEvent({
    action: denied ? "device.role.removal_denied" : "device.role.removed",
    outcome: denied ? "denied" : "success",
    severity: "medium",
    authz: params.authz,
    targetDeviceId: params.deviceId,
    policyId: "gateway.device-pairing",
    decision: denied ? "deny" : "allow",
    controlId: "node.pair.remove",
    ...(params.reason ? { reason: params.reason } : {}),
    attributes: {
      role: "node",
      ...(params.removedDevice !== undefined ? { removed_device: params.removedDevice } : {}),
    },
  });
}

const UPDATE_BY_HAND =
  "On the device, stop the node, run openclaw update, then start the node again.";

// Existing WebUI Update requests can cross the legacy carrier without a
// console command. Every step retains the exact authenticated pairing.
function publishNativeUpdateState(
  context: GatewayRequestContext,
  nodeId: string,
  status: NonNullable<ReturnType<typeof readNodeUpdateStatus>>,
) {
  setNodeUpdateStatus(context.nodeRegistry, nodeId, status);
  invalidateNodeCatalog(context.nodeRegistry);
}

async function waitForNativeReconnect(
  context: GatewayRequestContext,
  original: NodeSession,
  version: string,
  requestId: string,
  timeoutMs: number,
  launcherRefreshed = false,
): Promise<NodeSession> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readNodeUpdateStatus(context.nodeRegistry, original.nodeId);
    if (status?.requestId === requestId && status.phase === "failed") {
      throw new Error(status.reason ?? "The device update failed.");
    }
    const current = await context.nodeRegistry.getCurrentConnected(original.nodeId);
    if (current) {
      if (
        current.pairingIdentity !== original.pairingIdentity ||
        current.pairingGeneration !== original.pairingGeneration
      ) {
        throw new Error("The device pairing changed; update stopped.");
      }
      if (current.connId !== original.connId) {
        if (
          current.version !== version ||
          (launcherRefreshed &&
            current.sessionCommandsCeiling?.includes(NODE_LAUNCHER_REFRESH_COMMAND))
        ) {
          throw new Error(
            "The device reconnected without the expected package or native launcher.",
          );
        }
        return current;
      }
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 250);
      timer.unref();
    });
  }
  throw new Error("Update outcome unconfirmed. Re-read the connected device before retrying.");
}

async function requestLegacyLauncherRefresh(
  context: GatewayRequestContext,
  session: NodeSession,
  check?: () => void,
) {
  if (
    !session.version ||
    !session.pairingIdentity ||
    !session.pairingGeneration ||
    !canRequestNodeLauncherRefresh(context.nodeRegistry, session)
  ) {
    throw new Error("The existing node launcher is not available for a native refresh.");
  }
  check?.();
  const requestId = randomUUID();
  publishNativeUpdateState(context, session.nodeId, {
    requestId,
    phase: "restarting",
    targetVersion: session.version,
  });
  const result = await invokeNodeLauncherRefresh(context.nodeRegistry, {
    nodeId: session.nodeId,
    expectedConnId: session.connId,
    expectedPairingGeneration: session.pairingGeneration,
    params: { requestId },
    isDispatchAuthorized: () => authorized(check),
    timeoutMs: 30_000,
  });
  if (
    !result.ok &&
    ["UNAVAILABLE", "INVALID_REQUEST", "POLICY_CHANGED"].includes(result.error?.code ?? "")
  ) {
    const reason = result.error?.message ?? "The device refused native launcher refresh.";
    publishNativeUpdateState(context, session.nodeId, {
      requestId,
      phase: "failed",
      targetVersion: session.version,
      reason,
    });
    throw new Error(reason);
  }
  // A transport loss during service restart is not a failed write. Keep
  // the exact pending request and verify the reconnected supervisor.
  return requestId;
}

/** Reuse the signed current managed persona binding for an explicit source-aware update. */
async function managedUpdateSource(context: GatewayRequestContext, session: NodeSession) {
  if (!isForkVersion(VERSION)) return undefined;
  const devSource = resolveRuntimeServiceForkDevSourcePin();
  const transport = getNodeWorkerSupervisorTransport(context.nodeRegistry);
  let proof = await transport.getCurrentNode(session.nodeId);
  // A native launcher refresh can reconnect before its runner inventory arrives.
  // Wait for configured managed identity when selecting a Dev source or switching
  // source at the same version; never infer a package target from missing proof.
  const configured = () =>
    Object.entries(context.getRuntimeConfig().cloudWorkers?.requiredAgentDevices ?? {}).find(
      ([, binding]) => binding.workerType === "managed" && binding.deviceId === session.nodeId,
    );
  const expected = devSource || session.version === VERSION ? configured() : undefined;
  if (!proof && expected) {
    proof = await transport.getCurrentNode(session.nodeId, {
      signal: AbortSignal.timeout(30_000),
      assertCurrent: () => {
        if (!isDeepStrictEqual(configured(), expected)) {
          throw new Error("The managed node binding changed during its update.");
        }
      },
    });
  }
  const persona = proof?.workerHost.persona;
  if (!proof || proof.connId !== session.connId || persona?.workerType !== "managed") {
    if (expected)
      throw new Error("The exact managed node has not reconnected with its worker identity.");
    return undefined;
  }
  const binding = () =>
    context.getRuntimeConfig().cloudWorkers?.requiredAgentDevices?.[persona.agentId];
  const initial = binding();
  if (
    initial?.workerType !== "managed" ||
    initial.deviceId !== session.nodeId ||
    initial.workspacePath !== persona.workspacePath
  ) {
    if (expected) throw new Error("The managed node binding changed during its update.");
    return undefined;
  }
  if (!devSource && proof.workerHost.forkDevSource === undefined) return undefined;
  if (
    session.version === VERSION &&
    !isDeepStrictEqual(proof.workerHost.forkDevSource, devSource) &&
    (proof.workerHost.forkDevSource === undefined || proof.workerHost.forkSourceTransition !== true)
  ) {
    throw new Error(
      "Refresh the native node launcher from Devices before changing the qualified build source at the same version.",
    );
  }
  if (!devSource && !(session.version === VERSION && proof.workerHost.forkDevSource))
    return undefined;
  return {
    devSource,
    isDispatchAuthorized: () => transport.isCurrent(proof) && isDeepStrictEqual(binding(), initial),
  };
}

function authorized(check?: () => void) {
  try {
    check?.();
    return true;
  } catch {
    return false;
  }
}

async function dispatchPackage(
  context: GatewayRequestContext,
  session: NodeSession,
  targetVersion: string,
  check?: () => void,
  force = false,
) {
  const source =
    targetVersion === VERSION ? await managedUpdateSource(context, session) : undefined;
  check?.();
  const result = await invokeNodeUpdate(context.nodeRegistry, {
    nodeId: session.nodeId,
    expectedConnId: session.connId,
    expectedPairingGeneration: session.pairingGeneration,
    isDispatchAuthorized: () => authorized(check) && (source?.isDispatchAuthorized() ?? true),
    params: {
      targetVersion,
      ...(source ? { devSource: source.devSource } : {}),
      ...(force ? { force: true } : {}),
    },
    timeoutMs: 30_000,
  });
  if (!result.ok)
    throw new Error(result.error?.message ?? "The device did not accept the update request.");
  const reply = safeParseJsonRecord(result.payloadJSON ?? "");
  if (force && reply?.force !== true) {
    // An older runner would treat this as an ordinary request and report "already current".
    throw new Error(
      `This device runs ${targetVersion} but cannot reinstall it yet. ${UPDATE_BY_HAND}`,
    );
  }
  const id = reply?.requestId;
  return typeof id === "string" ? id : undefined;
}

function waitForPackage(context: GatewayRequestContext, session: NodeSession, id?: string) {
  if (!id) throw new Error("The node did not confirm its update request.");
  return waitForNativeReconnect(context, session, VERSION, id, AUTO_UPDATE_STEP_TIMEOUT_MS * 2);
}

export async function startNativeNodeUpdate(
  context: GatewayRequestContext,
  session: NodeSession,
  accepted: (id?: string) => void,
  check?: () => void,
  options: {
    force?: boolean;
    recoverManagedBinding?: { agentId: string; workspacePath: string };
  } = {},
) {
  let targetVersion = VERSION;
  // Forcing only repairs the exact Gateway version the node already reports.
  const force = options.force === true && session.version === VERSION;
  const currentFork = session.version ? parseForkVersion(session.version) : null;
  const targetFork = parseForkVersion(VERSION);
  if (currentFork?.legacy && targetFork && !targetFork.legacy) {
    const bridge = await readForkCompatibilityBridge();
    if ((compareOpenClawReleaseVersions(currentFork.version, bridge) ?? 0) < 0) {
      targetVersion = bridge;
    }
  }
  if (
    targetVersion === VERSION &&
    session.sessionCommandsCeiling?.includes(NODE_LAUNCHER_REFRESH_COMMAND)
  ) {
    if (!canRequestNodeLauncherRefresh(context.nodeRegistry, session)) {
      throw new Error(
        "Approve the device's pending native command capability before continuing its update.",
      );
    }
    const requestId = await requestLegacyLauncherRefresh(context, session, check);
    accepted(requestId);
    return finishNativeCompatibilityUpdate(
      context,
      session,
      session.version!,
      requestId,
      VERSION,
      true,
      check,
      force,
      options.recoverManagedBinding,
    );
  }
  const result = await dispatchPackage(context, session, targetVersion, check, force);
  accepted(result);
  if (
    targetVersion !== VERSION &&
    typeof result === "string" &&
    session.pairingIdentity &&
    session.pairingGeneration
  ) {
    return finishNativeCompatibilityUpdate(
      context,
      session,
      targetVersion,
      result,
      VERSION,
      false,
      check,
    );
  }
  if (check) return waitForPackage(context, session, result);
  return undefined;
}

function finishNativeCompatibilityUpdate(
  context: GatewayRequestContext,
  original: NodeSession,
  version: string,
  requestId: string,
  desired: string,
  refreshAlreadyRequested: boolean,
  check?: () => void,
  force = false,
  recoverManagedBinding?: { agentId: string; workspacePath: string },
) {
  let activeRequestId = requestId;
  const pending = (async () => {
    let current = await waitForNativeReconnect(
      context,
      original,
      version,
      requestId,
      refreshAlreadyRequested ? 60_000 : AUTO_UPDATE_STEP_TIMEOUT_MS * 2,
      refreshAlreadyRequested,
    );
    if (current.sessionCommandsCeiling?.includes(NODE_LAUNCHER_REFRESH_COMMAND)) {
      if (!canRequestNodeLauncherRefresh(context.nodeRegistry, current))
        throw new Error(
          "Approve the device's pending native command capability before continuing its update.",
        );
      const refreshId = await requestLegacyLauncherRefresh(context, current, check);
      activeRequestId = refreshId;
      current = await waitForNativeReconnect(context, current, version, refreshId, 60_000, true);
    } else if (
      !refreshAlreadyRequested &&
      !current.sessionCommandsCeiling?.includes(NODE_ROLE_CONVERT_COMMAND)
    ) {
      // The updater-only bridge or an operator-owned wrapper cannot prove a
      // modern launcher. Do not call this a completed modern update.
      throw new Error(
        "The compatibility package is running, but this node service cannot refresh its native launcher from Devices. The modern update did not run.",
      );
    }
    if (!canRequestNodeUpdate(context.nodeRegistry, current)) {
      throw new Error("The refreshed device no longer supports native updates.");
    }
    // A configured managed node without a current supervisor proof may refresh
    // its native launcher, but must prove its exact binding before reinstall.
    let dispatchCheck = check;
    if (recoverManagedBinding) {
      const expected = recoverManagedBinding;
      const assertBinding = () => {
        check?.();
        const binding =
          context.getRuntimeConfig().cloudWorkers?.requiredAgentDevices?.[expected.agentId];
        if (
          binding?.workerType !== "managed" ||
          binding.deviceId !== original.nodeId ||
          binding.workspacePath !== expected.workspacePath
        ) {
          throw new Error("The managed node binding changed during its update.");
        }
      };
      assertBinding();
      const transport = getNodeWorkerSupervisorTransport(context.nodeRegistry);
      const proof = await transport.getCurrentNode(current.nodeId, {
        signal: AbortSignal.timeout(30_000),
        assertCurrent: assertBinding,
      });
      if (
        !proof ||
        proof.connId !== current.connId ||
        proof.workerHost.persona?.workerType !== "managed" ||
        proof.workerHost.persona.agentId !== expected.agentId ||
        proof.workerHost.persona.workspacePath !== expected.workspacePath
      ) {
        throw new Error("The refreshed node did not prove its configured managed identity.");
      }
      dispatchCheck = () => {
        assertBinding();
        if (!transport.isCurrent(proof)) {
          throw new Error("The managed node changed during its update.");
        }
      };
    }
    const id = await dispatchPackage(
      context,
      current,
      desired,
      dispatchCheck,
      force && current.version === desired,
    );
    if (check) return waitForPackage(context, current, id);
    return undefined;
  })();
  if (check) return pending;
  void pending
    .catch(async (error) => {
      const current = await context.nodeRegistry.getCurrentConnected(original.nodeId);
      if (
        current
          ? current.pairingIdentity !== original.pairingIdentity ||
            current.pairingGeneration !== original.pairingGeneration
          : original.pairingGeneration !== undefined &&
            !(await isNodePairingGenerationCurrent({
              nodeId: original.nodeId,
              key: original.pairingGeneration,
            }))
      )
        return;
      const prior = readNodeUpdateStatus(context.nodeRegistry, original.nodeId);
      if (prior && prior.requestId !== activeRequestId) return;
      publishNativeUpdateState(context, original.nodeId, {
        requestId: activeRequestId,
        phase: "failed",
        targetVersion: desired,
        reason: error instanceof Error ? error.message : "Native compatibility update failed.",
      });
    })
    .catch(() => {});
  return undefined;
}

export const nodePairingHandlers: GatewayRequestHandlers = {
  "node.pair.list": async ({ params, respond, client }) => {
    if (!assertValidParams(params, validateNodePairListParams, "node.pair.list", respond)) {
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const list = await listNodePairing();
      const authz = resolveDeviceSessionAuthz(client);
      const visibleList =
        authz.callerDeviceId && !authz.isAdminCaller
          ? {
              pending: list.pending.filter(
                (request) => request.nodeId.trim() === authz.callerDeviceId,
              ),
              paired: list.paired.filter((node) => node.nodeId.trim() === authz.callerDeviceId),
            }
          : list;
      respond(true, visibleList, undefined);
    });
  },
  "node.pair.approve": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodePairApproveParams, "node.pair.approve", respond)) {
      return;
    }
    const requestId = params.requestId.trim();
    const callerScopes = client?.connect.scopes ?? [];
    await respondUnavailableOnThrow(respond, async () => {
      if (
        !(await enforcePendingNodePairingOwnership({
          requestId,
          mutation: "approve",
          client,
          context,
          respond,
        }))
      ) {
        return;
      }
      const promotion: { node: NodeSession | null } = { node: null };
      const approved = await approveNodePairing(requestId, {
        callerScopes,
        onApproved: (committed) => {
          const session = context.nodeRegistry.get(committed.nodeId);
          promotion.node = session
            ? context.nodeRegistry.updateSurface(committed.nodeId, committed.surface, {
                expectedConnId: session.connId,
                expectedPairingIdentity: committed.pairingIdentity,
                ...(committed.previousPairingGeneration
                  ? { expectedPairingGeneration: committed.previousPairingGeneration }
                  : {}),
                nextPairingGeneration: committed.nextPairingGeneration,
              })
            : null;
          invalidateNodeWakeState(committed.nodeId);
        },
      });
      if (!approved) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
        return;
      }
      if ("status" in approved && approved.status === "forbidden") {
        respond(
          false,
          undefined,
          missingScopeErrorShape({
            missingScope: approved.missingScope,
            requiredScopes:
              approved.missingScope === PAIRING_SCOPE
                ? [PAIRING_SCOPE]
                : [PAIRING_SCOPE, approved.missingScope],
          }),
        );
        return;
      }
      if (!("node" in approved)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
        return;
      }
      const approvedNode = approved.node;
      const resolved = {
        requestId,
        nodeId: approvedNode.nodeId,
        decision: "approved",
        ts: Date.now(),
      };
      const updatedNode = promotion.node;
      if (updatedNode) {
        refreshConnectedNodeSurfaceCaches({ context, nodeSession: updatedNode });
        const notified = await context.nodeRegistry.sendEventForPairingIdentity({
          nodeId: updatedNode.nodeId,
          connId: updatedNode.connId,
          pairingIdentity: approved.pairingIdentity,
          event: "node.pair.resolved",
          payload: resolved,
        });
        if (!notified) {
          context.logGateway.warn(
            `node approval refresh was not delivered for ${approvedNode.nodeId}; the current node must republish after reconnect`,
          );
        }
      }
      context.broadcast("node.pair.resolved", resolved, { dropIfSlow: true });
      respond(true, { requestId: approved.requestId, node: approvedNode }, undefined);
    });
  },
  "node.pair.reject": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodePairRejectParams, "node.pair.reject", respond)) {
      return;
    }
    const requestId = params.requestId.trim();
    await respondUnavailableOnThrow(respond, async () => {
      if (
        !(await enforcePendingNodePairingOwnership({
          requestId,
          mutation: "reject",
          client,
          context,
          respond,
        }))
      ) {
        return;
      }
      const rejected = await rejectNodePairing(requestId);
      if (!rejected) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
        return;
      }
      broadcastRejectedNodePairing(
        context.broadcast,
        { requestId, nodeId: rejected.nodeId },
        Date.now(),
      );
      respond(true, rejected, undefined);
    });
  },
  "node.pair.remove": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodePairRemoveParams, "node.pair.remove", respond)) {
      return;
    }
    const nodeId = params.nodeId.trim();
    await respondUnavailableOnThrow(respond, async () => {
      const paired = nodeId ? await getPairedDevice(nodeId) : null;
      if (!paired || !listApprovedPairedDeviceRoles(paired).includes("node")) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown nodeId"));
        return;
      }
      const authz = resolveDeviceManagementAuthz(client, nodeId);
      const reason = deniesCrossDeviceManagement(authz)
        ? "device-ownership-mismatch"
        : authz.callerDeviceId && !authz.isAdminCaller && pairedDeviceHasNonOperatorRole(paired)
          ? "role-management-requires-admin"
          : undefined;
      if (reason) {
        context.logGateway.warn(`node pairing removal denied node=${nodeId} reason=${reason}`);
        emitNodeRoleRemovalSecurityEvent({ authz, deviceId: nodeId, reason });
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "node pairing removal denied"),
        );
        return;
      }
      const removed = await removePairedDeviceRole({ deviceId: nodeId });
      if (!removed) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown nodeId"));
        return;
      }
      context.logGateway.info(`node pairing removed device-backed node=${removed.deviceId}`);
      emitNodeRoleRemovalSecurityEvent({
        authz,
        deviceId: removed.deviceId,
        removedDevice: removed.removedDevice,
      });
      context.invalidateClientsForDevice?.(removed.deviceId, {
        role: "node",
        reason: "device-pair-removed",
      });
      try {
        clearRemovedNodeRuntimeState({ nodeId: removed.deviceId, context });
        await reconcileRevokedDeviceWorker(context, removed.deviceId);
        context.broadcast(
          "node.pair.resolved",
          {
            requestId: "",
            nodeId: removed.deviceId,
            decision: "removed",
            ts: Date.now(),
          },
          { dropIfSlow: true },
        );
        respond(true, { nodeId: removed.deviceId }, undefined);
      } finally {
        queueMicrotask(() => {
          context.disconnectClientsForDevice?.(removed.deviceId, {
            role: "node",
          });
        });
      }
    });
  },
  "node.rename": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodeRenameParams, "node.rename", respond)) {
      return;
    }
    const { nodeId, displayName } = params;
    await respondUnavailableOnThrow(respond, async () => {
      const authz = resolveDeviceManagementAuthz(client, nodeId);
      if (deniesCrossDeviceManagement(authz)) {
        context.logGateway.warn(
          `node rename denied node=${authz.normalizedTargetDeviceId} reason=device-ownership-mismatch`,
        );
        emitNodePairingDeniedSecurityEvent({
          authz,
          nodeId: authz.normalizedTargetDeviceId,
          controlId: "node.rename",
        });
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "node rename denied"));
        return;
      }
      const trimmed = displayName.trim();
      if (!trimmed) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "displayName required"));
        return;
      }
      const updated = await renamePairedNode(nodeId, trimmed);
      if (!updated) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown nodeId"));
        return;
      }
      respond(true, { nodeId: updated.nodeId, displayName: updated.displayName }, undefined);
    });
  },
  "node.update": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodeUpdateParams, "node.update", respond)) {
      return;
    }
    const nodeId = params.nodeId.trim();
    await respondUnavailableOnThrow(respond, async () => {
      const authz = resolveDeviceManagementAuthz(client, nodeId);
      if (params.force && !authz.isAdminCaller) {
        context.logGateway.warn(`node force update denied node=${nodeId} reason=admin-required`);
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Only an admin can force a node update."),
        );
        return;
      }
      if (deniesCrossDeviceManagement(authz)) {
        context.logGateway.warn(
          `node update denied node=${authz.normalizedTargetDeviceId} reason=device-ownership-mismatch`,
        );
        emitNodePairingDeniedSecurityEvent({
          authz,
          nodeId: authz.normalizedTargetDeviceId,
          controlId: "node.update",
        });
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `Only an admin can update another device from here. ${UPDATE_BY_HAND}`,
          ),
        );
        return;
      }
      const session = await context.nodeRegistry.getCurrentConnected(nodeId);
      if (!session) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "This device is offline. Connect it and try again."),
        );
        return;
      }
      if (!canRequestNodeUpdate(context.nodeRegistry, session)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `This device cannot update itself from here. ${UPDATE_BY_HAND}`,
          ),
        );
        return;
      }
      if (params.force && session.version !== VERSION) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Force update only reinstalls the Gateway version the device already runs. Use Update instead.",
          ),
        );
        return;
      }
      let recoverManagedBinding: { agentId: string; workspacePath: string } | undefined;
      if (params.force) {
        const proof = await getNodeWorkerSupervisorTransport(context.nodeRegistry).getCurrentNode(
          nodeId,
        );
        const managed =
          proof?.connId === session.connId && proof.workerHost.persona?.workerType === "managed";
        const configured = Object.entries(
          context.getRuntimeConfig().cloudWorkers?.requiredAgentDevices ?? {},
        ).find(([, binding]) => binding.workerType === "managed" && binding.deviceId === nodeId);
        if (
          !proof &&
          configured?.[1].workspacePath &&
          canRequestNodeLauncherRefresh(context.nodeRegistry, session)
        ) {
          recoverManagedBinding = {
            agentId: configured[0],
            workspacePath: configured[1].workspacePath,
          };
        }
        const capable =
          recoverManagedBinding !== undefined ||
          (managed &&
            (proof.workerHost.forceReinstall === true ||
              canRequestNodeLauncherRefresh(context.nodeRegistry, session)));
        if (!capable) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              managed
                ? `This device cannot reinstall its current version or refresh its launcher from here. ${UPDATE_BY_HAND}`
                : "Force update needs a connected managed node that has reported its runner inventory.",
            ),
          );
          return;
        }
      }
      await startNativeNodeUpdate(
        context,
        session,
        (requestId) => {
          respond(true, { nodeId, requestId }, undefined);
        },
        undefined,
        { force: params.force === true, recoverManagedBinding },
      );
    });
  },
};
