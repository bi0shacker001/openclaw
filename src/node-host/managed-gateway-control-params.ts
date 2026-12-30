import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type ManagedGatewayControlParams =
  | { agentId: string; action: "start" | "stop" | "status" }
  | { agentId: string; action: "setSharedRoot"; sharedRoot: string | null };

export function parseManagedGatewayControlParams(
  value: unknown,
): ManagedGatewayControlParams | undefined {
  if (
    !isRecord(value) ||
    typeof value.agentId !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.agentId)
  )
    return;
  if (
    value.action === "setSharedRoot" &&
    Object.keys(value).length === 3 &&
    (value.sharedRoot === null ||
      (typeof value.sharedRoot === "string" &&
        value.sharedRoot.length > 0 &&
        value.sharedRoot.length <= 4096))
  ) {
    return { agentId: value.agentId, action: value.action, sharedRoot: value.sharedRoot };
  }
  if (
    Object.keys(value).length === 2 &&
    (value.action === "start" || value.action === "stop" || value.action === "status")
  ) {
    return { agentId: value.agentId, action: value.action };
  }
  return undefined;
}
