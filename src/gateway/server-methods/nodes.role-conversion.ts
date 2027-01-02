import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-roster.js";
import { mutateConfigFileWithRetry } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
  NODE_ROLE_CONVERT_COMMAND,
} from "../../infra/node-commands.js";
import { compareOpenClawReleaseVersions } from "../../infra/semver.js";
import { AUTO_UPDATE_STEP_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import { managedNodeProfileId } from "../../shared/managed-node-profile-id.js";
import { VERSION } from "../../version.js";
import {
  canRequestNodeRoleConversion,
  canRequestNodeUpdate,
  readNodeUpdateStatus,
  getNodeWorkerSupervisorTransport,
  invokeNodeRoleConversion,
  invalidateNodeCatalog,
} from "../node-registry-private.js";
import {
  nodeRoleConversions as conversions,
  type NodeRoleConversionMode as Mode,
  type NodeRoleConversionStatus as Status,
  type PendingNodeRoleConversion as Pending,
} from "../node-role-conversion-state.js";
import type { NodeSession } from "../node-session.types.js";
import { startNativeNodeUpdate } from "./nodes.pairing.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestContext } from "./shared-types.js";
import type { GatewayRequestHandlers } from "./types.js";

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export function canUpgradeForConversion(registry: object, session: NodeSession) {
  return (
    !!session.version &&
    !!session.pairingIdentity &&
    !!session.pairingGeneration &&
    !session.sessionCommandsCeiling?.includes(NODE_ROLE_CONVERT_COMMAND) &&
    (compareOpenClawReleaseVersions(session.version, VERSION) ?? 0) < 0 &&
    canRequestNodeUpdate(registry, session)
  );
}

export function readNodeRoleConversionStatus(registry: object, nodeId: string): Status | undefined {
  const entry = conversions(registry).get(nodeId);
  if (entry?.status.phase === "restarting" && entry.expiresAt < Date.now()) {
    entry.status = {
      phase: "failed",
      mode: entry.mode,
      reason: "Conversion outcome unconfirmed; re-read the connected device.",
    };
  }
  return entry?.status;
}

function validateSelection(
  cfg: OpenClawConfig,
  params: { nodeId: string; agentId: string; profileId: string; mode: Mode },
) {
  const { nodeId, agentId, profileId, mode } = params;
  const bindings = cfg.cloudWorkers?.requiredAgentDevices ?? {};
  const previous = bindings[agentId];
  const conflicting = Object.entries(bindings).some(
    ([id, b]) => id !== agentId && (b.deviceId === nodeId || b.profileId === profileId),
  );
  const profile = cfg.cloudWorkers?.profiles?.[profileId];
  if (
    !listAgentIds(cfg).includes(agentId) ||
    conflicting ||
    (previous && (previous.deviceId !== nodeId || previous.profileId !== profileId))
  ) {
    throw new Error("Select a configured persona and its exact device worker profile.");
  }
  if (profile) {
    if (
      profile.provider !== "device" ||
      (profile.install !== undefined && profile.install !== "bundle") ||
      profile.settings?.device !== nodeId ||
      (profile.settings?.inference !== undefined && profile.settings.inference !== "gateway")
    ) {
      throw new Error(
        `Worker profile "${profileId}" exists but is not compatible with the selected device; not changed.`,
      );
    }
  } else if (previous || profileId !== managedNodeProfileId(agentId)) {
    throw new Error("Select a compatible existing profile or the native profile for this persona.");
  }
  if (mode === "ordinary") {
    if (previous && previous.workerType !== "managed")
      throw new Error("The selected managed persona binding has changed.");
    if (Object.values(cfg.cloudWorkers?.requiredAgentCronJobs ?? {}).includes(agentId))
      throw new Error(
        "Move this persona's required scheduled jobs before converting it to ordinary.",
      );
  }
  return previous ? structuredClone(previous) : undefined;
}

export function projectConvertedBinding(
  cfg: OpenClawConfig,
  conversion: Pick<Pending, "nodeId" | "agentId" | "profileId" | "mode" | "previousBinding">,
  workspacePath?: string,
) {
  const previous = validateSelection(cfg, conversion);
  if (!isDeepStrictEqual(previous, conversion.previousBinding))
    throw new Error("The selected persona binding changed while the device was restarting.");
  if (conversion.mode === "managed") {
    if (
      !workspacePath ||
      !workspacePath.startsWith("/") ||
      workspacePath === "/" ||
      (previous?.workspacePath && previous.workspacePath !== workspacePath)
    )
      throw new Error("Signed node workspace does not match the selected persona.");
    const workers = (cfg.cloudWorkers ??= {});
    // Creating the minimum native device profile is part of the explicit
    // conversion, only after the exact signed managed reconnect was verified.
    workers.profiles ??= {};
    workers.profiles[conversion.profileId] ??= {
      provider: "device",
      install: "bundle",
      settings: { device: conversion.nodeId, inference: "gateway" },
    };
    workers.requiredAgentDevices = {
      ...workers.requiredAgentDevices,
      [conversion.agentId]: {
        workerType: "managed",
        profileId: conversion.profileId,
        deviceId: conversion.nodeId,
        workspacePath,
      },
    };
  } else if (cfg.cloudWorkers && previous) {
    const workers = cfg.cloudWorkers;
    const remaining = { ...workers.requiredAgentDevices };
    delete remaining[conversion.agentId];
    if (Object.keys(remaining).length) workers.requiredAgentDevices = remaining;
    else delete workers.requiredAgentDevices;
  }
}

export const nodeRoleConversionHandlers: GatewayRequestHandlers = {
  "node.role.convert": async (opts) => {
    const { params, respond, context, client } = opts;
    const fail = (message: string) =>
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
    if (!client?.connect?.scopes?.includes("operator.admin")) {
      fail("Only an administrator can convert a device.");
      return;
    }
    const { nodeId, agentId, profileId, mode } = params;
    if (
      Object.keys(params).some((k) => !["nodeId", "agentId", "profileId", "mode"].includes(k)) ||
      typeof nodeId !== "string" ||
      !/^[a-f0-9]{64}$/u.test(nodeId) ||
      typeof agentId !== "string" ||
      !ID.test(agentId) ||
      typeof profileId !== "string" ||
      !ID.test(profileId) ||
      (mode !== "managed" && mode !== "ordinary")
    ) {
      fail("Select an exact device, persona and worker profile.");
      return;
    }
    try {
      const old = readNodeRoleConversionStatus(context.nodeRegistry, nodeId);
      if (old?.phase === "restarting")
        throw new Error("A conversion is already restarting this device.");
      const session = await context.nodeRegistry.getCurrentConnected(nodeId);
      if (
        !session?.pairingIdentity ||
        !session.pairingGeneration ||
        !(
          canRequestNodeRoleConversion(context.nodeRegistry, session) ||
          (mode === "managed" && canUpgradeForConversion(context.nodeRegistry, session))
        )
      )
        throw new Error("Update this device and reconnect to enable node conversion.");
      const proof = await getNodeWorkerSupervisorTransport(context.nodeRegistry).getCurrentNode(
        nodeId,
      );
      const persona = proof?.workerHost.persona;
      const legacyPersona = persona?.workerType === "persona" ? persona : undefined;
      const currentMode = persona?.workerType === "managed" ? "managed" : "ordinary";
      if (
        currentMode === mode ||
        (persona && persona.agentId !== agentId) ||
        (legacyPersona && mode !== "managed")
      )
        throw new Error("The selected node's current persona or mode does not match.");
      const selection = { nodeId, agentId, profileId, mode } as const;
      const authority = readGatewayRequestMutationAuthority(opts);
      authority.assertCurrent();
      const previousBinding = validateSelection(context.getRuntimeConfig(), selection);
      if (
        legacyPersona &&
        previousBinding?.workspacePath &&
        previousBinding.workspacePath !== legacyPersona.workspacePath
      ) {
        throw new Error("The signed workspace does not match the existing persona binding.");
      }
      if (
        mode === "ordinary" &&
        previousBinding &&
        previousBinding.workspacePath !== persona?.workspacePath
      )
        throw new Error("The signed workspace does not match the managed binding.");
      const conversion: Pending = {
        requestId: randomUUID(),
        nodeId,
        agentId,
        profileId,
        mode,
        pairingIdentity: session.pairingIdentity,
        pairingGeneration: session.pairingGeneration,
        previousConnId: session.connId,
        previousBinding,
        ...(legacyPersona
          ? {
              legacyPersona: {
                agentId: legacyPersona.agentId,
                workspacePath: legacyPersona.workspacePath,
              },
            }
          : {}),
        expiresAt: Date.now() + 6 * 60_000,
        status: { phase: "restarting", mode },
      };
      const registry = context.nodeRegistry;
      if (readNodeRoleConversionStatus(registry, nodeId)?.phase === "restarting")
        throw new Error("A conversion is already restarting this device.");
      const update = readNodeUpdateStatus(registry, nodeId);
      if (update && update.phase !== "done" && update.phase !== "failed")
        throw new Error("A device update is already in progress.");
      const upgrading = !canRequestNodeRoleConversion(registry, session);
      conversion.updating = upgrading;
      if (upgrading) conversion.expiresAt += 4 * AUTO_UPDATE_STEP_TIMEOUT_MS + 60_000;
      conversions(registry).set(nodeId, conversion);
      invalidateNodeCatalog(registry);
      const check = () => {
        authority.assertCurrent();
        if (
          conversions(registry).get(nodeId) !== conversion ||
          conversion.status.phase !== "restarting" ||
          Date.now() >= conversion.expiresAt ||
          !isDeepStrictEqual(
            validateSelection(context.getRuntimeConfig(), selection),
            previousBinding,
          )
        )
          throw new Error("The conversion expired or its selected binding changed.");
      };
      const expire = () => {
        if (
          conversions(registry).get(nodeId) === conversion &&
          conversion.status.phase === "restarting"
        ) {
          conversion.status = {
            phase: "failed",
            mode,
            reason: "Conversion outcome unconfirmed; re-read the connected device.",
          };
          invalidateNodeCatalog(registry);
        }
      };
      let acknowledged = false;
      const acknowledge = () => {
        acknowledged = true;
        respond(true, { requestId: conversion.requestId, phase: "restarting" }, undefined);
      };
      const run = async () => {
        if (upgrading) {
          const ready = await startNativeNodeUpdate(context, session, acknowledge, check);
          if (!ready || !canRequestNodeRoleConversion(registry, ready))
            throw new Error(
              "The updated device has not enabled conversion. Check pending device permissions.",
            );
          let refreshed = await getNodeWorkerSupervisorTransport(registry).getCurrentNode(nodeId);
          const expectedLegacyWorkspace =
            legacyPersona?.workspacePath ??
            (previousBinding?.workerType === "persona" ? previousBinding.workspacePath : undefined);
          if (legacyPersona || previousBinding?.workerType === "persona") {
            for (
              let attempt = 0;
              (!refreshed || refreshed.connId !== ready.connId) && attempt < 30;
              attempt++
            ) {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 1000);
              });
              check();
              refreshed = await getNodeWorkerSupervisorTransport(registry).getCurrentNode(nodeId);
            }
          }
          const refreshedPersona = refreshed?.workerHost.persona;
          if (
            ((legacyPersona || previousBinding?.workerType === "persona") &&
              (!refreshed || refreshed.connId !== ready.connId || !refreshedPersona)) ||
            (refreshedPersona &&
              (refreshed?.connId !== ready.connId ||
                refreshedPersona.workerType !== "persona" ||
                refreshedPersona.agentId !== agentId ||
                (expectedLegacyWorkspace !== undefined &&
                  refreshedPersona.workspacePath !== expectedLegacyWorkspace)))
          ) {
            throw new Error("The device persona changed during update.");
          }
          if (!conversion.legacyPersona && refreshedPersona?.workerType === "persona") {
            conversion.legacyPersona = {
              agentId: refreshedPersona.agentId,
              workspacePath: refreshedPersona.workspacePath,
            };
          }
          conversion.updating = false;
          conversion.previousConnId = ready.connId;
          conversion.expiresAt = Date.now() + 6 * 60_000;
        }
        check();
        setTimeout(expire, conversion.expiresAt - Date.now()).unref();
        const result = await invokeNodeRoleConversion(context.nodeRegistry, {
          nodeId,
          expectedConnId: conversion.previousConnId,
          expectedPairingGeneration: conversion.pairingGeneration,
          params: { requestId: conversion.requestId, expectedMode: currentMode, mode, agentId },
          isDispatchAuthorized: () => {
            try {
              check();
              return true;
            } catch {
              return false;
            }
          },
          timeoutMs: 30_000,
        });
        if (!result.ok) {
          const confirmed =
            result.error?.code === "UNAVAILABLE" || result.error?.code === "INVALID_REQUEST";
          conversion.status = confirmed
            ? {
                phase: "failed",
                mode,
                reason: result.error?.message ?? "The device refused conversion.",
              }
            : {
                phase: "restarting",
                mode,
                reason: "Acceptance unconfirmed; waiting for the device to reconnect.",
              };
          invalidateNodeCatalog(context.nodeRegistry);
          if (confirmed) {
            if (!acknowledged) fail(conversion.status.reason!);
            return;
          }
        }
        if (!acknowledged) acknowledge();
      };
      await run().catch((error) => {
        const reason =
          error instanceof Error ? error.message : "Device update or conversion failed.";
        conversion.status = { phase: "failed", mode, reason };
        invalidateNodeCatalog(registry);
        if (!acknowledged) fail(reason);
      });
    } catch (error) {
      fail(
        error instanceof Error
          ? error.message
          : "Node conversion failed. Re-read its current state.",
      );
    }
  },
};

export async function acceptNodeRoleConversionStatus(
  context: GatewayRequestContext,
  session: NodeSession,
  status: unknown,
): Promise<boolean> {
  if (!status || typeof status !== "object") return false;
  const receipt = status as Record<string, unknown>;
  const conversion = conversions(context.nodeRegistry).get(session.nodeId);
  if (
    !conversion ||
    conversion.updating ||
    conversion.finishing ||
    conversion.status.phase !== "restarting" ||
    conversion.expiresAt < Date.now() ||
    receipt.requestId !== conversion.requestId ||
    receipt.mode !== conversion.mode ||
    (session.connId === conversion.previousConnId && typeof receipt.error !== "string") ||
    session.pairingIdentity !== conversion.pairingIdentity ||
    session.pairingGeneration !== conversion.pairingGeneration
  )
    return false;
  conversion.finishing = true;
  try {
    if (typeof receipt.error === "string")
      throw new Error("Node restored its previous mode after conversion failed.");
    const assertConnection = async () => {
      const current = await context.nodeRegistry.getCurrentConnected(session.nodeId);
      if (
        current?.connId !== session.connId ||
        current?.pairingIdentity !== conversion.pairingIdentity ||
        current?.pairingGeneration !== conversion.pairingGeneration
      )
        throw new Error("Node pairing or connection changed during conversion.");
      return current;
    };
    const current = await assertConnection();
    const transport = getNodeWorkerSupervisorTransport(context.nodeRegistry);
    // The inventory declaration follows the authenticated hello; wait briefly for the signed proof.
    let proof = await transport.getCurrentNode(session.nodeId);
    for (
      let attempt = 0;
      conversion.mode === "managed" && (!proof || proof.connId !== session.connId) && attempt < 30;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await assertConnection();
      proof = await transport.getCurrentNode(session.nodeId);
    }
    const persona = proof?.workerHost.persona;
    if (
      conversion.mode === "managed" &&
      (!proof ||
        proof.connId !== session.connId ||
        !transport.isCurrent(proof) ||
        persona?.workerType !== "managed" ||
        persona.agentId !== conversion.agentId ||
        !persona.workspacePath ||
        (conversion.legacyPersona &&
          persona.workspacePath !== conversion.legacyPersona.workspacePath))
    )
      throw new Error(
        "The reconnected device did not provide matching signed managed persona proof.",
      );
    if (
      conversion.mode === "ordinary" &&
      (current.declaredCommands.includes(NODE_MANAGED_GATEWAY_CONTROL_COMMAND) || persona)
    )
      throw new Error("The reconnected device is not ordinary.");
    if (!current.sessionCommandsCeiling?.includes(NODE_ROLE_CONVERT_COMMAND))
      throw new Error("Converted device no longer advertises its native conversion capability.");
    if (conversion.mode === "ordinary" && !conversion.previousBinding) {
      // A parent restart may have lost an accepted conversion's pending receipt.
      // An explicit owner demotion of that exact signed persona must not strand
      // it, and there is no binding to remove. Never write an unrelated config.
      await assertConnection();
      if (validateSelection(context.getRuntimeConfig(), conversion) !== undefined)
        throw new Error("The selected persona binding changed while the device was restarting.");
    } else {
      await mutateConfigFileWithRetry({
        afterWrite: { mode: "auto" },
        mutate: async (draft) => {
          await assertConnection();
          if (conversion.mode === "managed" && (!proof || !transport.isCurrent(proof)))
            throw new Error("Managed node proof changed.");
          projectConvertedBinding(draft, conversion, persona?.workspacePath);
        },
      });
    }
    conversion.status = { phase: "done", mode: conversion.mode };
  } catch (error) {
    conversion.status = {
      phase: "failed",
      mode: conversion.mode,
      reason:
        error instanceof Error
          ? error.message
          : "Conversion outcome unconfirmed. Re-read the device.",
    };
  } finally {
    conversion.finishing = false;
    invalidateNodeCatalog(context.nodeRegistry);
  }
  return true;
}
