import type { OpenClawConfig } from "../config/types.openclaw.js";

type Binding = NonNullable<
  NonNullable<OpenClawConfig["cloudWorkers"]>["requiredAgentDevices"]
>[string];

export type NodeRoleConversionMode = "managed" | "ordinary";

export type NodeRoleConversionStatus = {
  phase: "restarting" | "done" | "failed";
  mode: NodeRoleConversionMode;
  reason?: string;
};

export type PendingNodeRoleConversion = {
  requestId: string;
  nodeId: string;
  agentId: string;
  profileId: string;
  mode: NodeRoleConversionMode;
  pairingIdentity: string;
  pairingGeneration: string;
  previousConnId: string;
  previousBinding: Binding | undefined;
  legacyPersona?: { agentId: string; workspacePath: string };
  expiresAt: number;
  status: NodeRoleConversionStatus;
  finishing?: boolean;
  updating?: boolean;
};

const pendingByRegistry = new WeakMap<object, Map<string, PendingNodeRoleConversion>>();

export function nodeRoleConversions(registry: object): Map<string, PendingNodeRoleConversion> {
  let entries = pendingByRegistry.get(registry);
  if (!entries) {
    entries = new Map();
    pendingByRegistry.set(registry, entries);
  }
  return entries;
}

export function clearNodeRoleConversion(registry: object, nodeId: string): void {
  pendingByRegistry.get(registry)?.delete(nodeId);
}
