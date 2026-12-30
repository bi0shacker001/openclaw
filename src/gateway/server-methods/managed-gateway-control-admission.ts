import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RequiredAgentDeviceBindings } from "../../config/required-agent-device-placement.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { captureRequiredDeviceTransportProof } from "../worker-environments/required-device-transport.js";

export type ManagedGatewayControlParams = { agentId: string; action: "start" | "stop" | "status" };

export function parseManagedGatewayControlParams(
  value: unknown,
): ManagedGatewayControlParams | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.agentId !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.agentId) ||
    (value.action !== "start" && value.action !== "stop" && value.action !== "status")
  ) {
    return;
  }
  return { agentId: value.agentId, action: value.action };
}

export function parseManagedGatewaySessionsListParams(
  value: unknown,
): Pick<ManagedGatewayControlParams, "agentId"> | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    typeof value.agentId !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.agentId)
  ) {
    return;
  }
  return { agentId: value.agentId };
}

/** Reuse the existing signed managed transport and config binding; never a display-name selector. */
export async function captureManagedGatewayControlAuthority(params: {
  nodeId: string;
  connId: string;
  request: Pick<ManagedGatewayControlParams, "agentId">;
  getBindings: () => RequiredAgentDeviceBindings | undefined;
  transport: NodeWorkerSupervisorTransport;
  hasCurrentAuthority: () => boolean;
}): Promise<() => boolean> {
  const matchingBinding = () => {
    const bindings = params.getBindings();
    const matches = Object.entries(bindings ?? {}).filter(
      ([, binding]) => binding.workerType === "managed" && binding.deviceId === params.nodeId,
    );
    if (
      matches.length !== 1 ||
      matches[0]?.[0] !== params.request.agentId ||
      !matches[0][1].workspacePath
    ) {
      return;
    }
    return matches[0][1];
  };
  const initial = matchingBinding();
  if (!initial?.workspacePath || !params.hasCurrentAuthority()) {
    throw new Error("Managed Gateway control requires a current administrative persona binding");
  }
  const workspacePath = initial.workspacePath;
  const profileId = initial.profileId;
  const assertTransportCurrent = await captureRequiredDeviceTransportProof({
    requiredDeviceId: params.nodeId,
    persona: { workerType: "managed", agentId: params.request.agentId, workspacePath },
    getCurrentNode: async (id) => {
      const proof = await params.transport.getCurrentNode(id);
      return proof?.connId === params.connId ? proof : undefined;
    },
    isCurrent: (proof) => params.transport.isCurrent(proof),
  });
  const current = () => {
    const binding = matchingBinding();
    if (
      !params.hasCurrentAuthority() ||
      binding?.workspacePath !== workspacePath ||
      binding.profileId !== profileId
    ) {
      return false;
    }
    try {
      assertTransportCurrent();
      return true;
    } catch {
      return false;
    }
  };
  if (!current()) {
    throw new Error("Managed Gateway binding changed during admission");
  }
  return current;
}
