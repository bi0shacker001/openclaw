import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";

export const MANAGED_GATEWAY_LIFECYCLE_COMMAND = "gateway.lifecycle.v1";
export const MANAGED_GATEWAY_ADMIN_COMMAND = "gateway.admin.v1";
/** Advertised for eligibility only; opened through terminal.open, never node.invoke. */
export const MANAGED_GATEWAY_TERMINAL_COMMAND = "gateway.terminal.v1";

export type ManagedGatewayCommand =
  | typeof MANAGED_GATEWAY_LIFECYCLE_COMMAND
  | typeof MANAGED_GATEWAY_ADMIN_COMMAND;

export type ManagedGatewayInvokeRequest = {
  nodeId: string;
  agentId: string;
  command: ManagedGatewayCommand;
  /** Lifecycle: {agentId, action}. Admin: {agentId, operation, params}. */
  params: Record<string, unknown>;
};

/** Resolves undefined when the panel (or the call) must be hidden/refused. */
export function managedGatewayAgentId(
  node: NodeListNode | undefined,
  access: { connected: boolean; canAdmin: boolean; canManagePairing: boolean },
  command: ManagedGatewayCommand | typeof MANAGED_GATEWAY_TERMINAL_COMMAND,
): string | undefined {
  const agentId = node?.managedBindingAgentId;
  if (
    !node ||
    !access.connected ||
    !access.canAdmin ||
    !access.canManagePairing ||
    node.connected !== true ||
    node.paired !== true ||
    (node.approvalState !== undefined && node.approvalState !== "approved") ||
    !agentId ||
    node.workerHost?.managedAgentId !== agentId ||
    !node.commands?.includes(command)
  ) {
    return undefined;
  }
  return agentId;
}

export type ManagedLifecycleState = "stopped" | "started" | "failed";

export function parseLifecycleState(payload: unknown): ManagedLifecycleState | undefined {
  const state = isRecord(payload) ? payload.state : undefined;
  return state === "stopped" || state === "started" || state === "failed" ? state : undefined;
}

export type ManagedPlugin = {
  id: string;
  name: string;
  installed: boolean;
  enabled: boolean;
  state: string;
  version: string;
  /** True only when the child reports a tracked native update action; no spec is retained. */
  updatable: boolean;
};

export function parsePluginList(
  payload: unknown,
): { mutationAllowed: boolean; plugins: ManagedPlugin[] } | undefined {
  if (!isRecord(payload) || typeof payload.mutationAllowed !== "boolean") {
    return undefined;
  }
  if (!Array.isArray(payload.plugins)) {
    return undefined;
  }
  const plugins: ManagedPlugin[] = [];
  for (const entry of payload.plugins) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.installed !== "boolean" ||
      typeof entry.enabled !== "boolean"
    ) {
      return undefined;
    }
    plugins.push({
      id: entry.id,
      name: entry.name,
      installed: entry.installed,
      enabled: entry.enabled,
      state: typeof entry.state === "string" ? entry.state : "",
      version: typeof entry.version === "string" ? entry.version : "",
      updatable: entry.installed && entry.canUpdate === true,
    });
  }
  return { mutationAllowed: payload.mutationAllowed, plugins };
}

export type ManagedSecret = {
  name: string;
  kind: string;
  updatedAtMs: number;
  allowedHosts?: string[];
};

export function parseSecretList(
  payload: unknown,
): { ownerId?: string; entries: ManagedSecret[] } | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.entries)) {
    return undefined;
  }
  const entries: ManagedSecret[] = [];
  for (const entry of payload.entries) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.kind !== "string" ||
      typeof entry.updatedAtMs !== "number"
    ) {
      return undefined;
    }
    // Metadata only: never copy any other field (env-kind entries carry values natively).
    entries.push({
      name: entry.name,
      kind: entry.kind,
      updatedAtMs: entry.updatedAtMs,
      ...(entry.kind === "secret" &&
      Array.isArray(entry.allowedHosts) &&
      entry.allowedHosts.every((host) => typeof host === "string")
        ? { allowedHosts: entry.allowedHosts as string[] }
        : {}),
    });
  }
  return {
    ...(typeof payload.ownerId === "string" && payload.ownerId ? { ownerId: payload.ownerId } : {}),
    entries,
  };
}
