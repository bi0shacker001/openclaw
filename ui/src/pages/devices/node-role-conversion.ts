import { managedNodeProfileId } from "../../../../src/shared/managed-node-profile-id.ts";

export type NodeRoleSelection = { agentId: string; profileId: string };
export type NodeRoleRequest = NodeRoleSelection & { nodeId: string; mode: "managed" | "ordinary" };
function record(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
/** Only configured device profiles bound to the exact selected device are offered. */
export function nodeRoleSelections(
  config: Record<string, unknown> | null,
  nodeId: string,
  managedAgentId?: string,
): NodeRoleSelection[] {
  if (!config) return [];
  const workers = record(config?.cloudWorkers);
  const profiles = record(workers.profiles);
  const bindings = record(workers.requiredAgentDevices);
  const entries = Object.entries(bindings);
  const existing = entries.find(([, v]) => record(v).deviceId === nodeId);
  const eligible = (profileId: string) => {
    const profile = record(profiles[profileId]);
    const settings = record(profile.settings);
    return (
      profile.provider === "device" &&
      (profile.install === undefined || profile.install === "bundle") &&
      settings.device === nodeId &&
      (settings.inference === undefined || settings.inference === "gateway") &&
      !entries.some(([, v]) => record(v).profileId === profileId && record(v).deviceId !== nodeId)
    );
  };
  if (existing) {
    const [agentId, value] = existing;
    const binding = record(value);
    return typeof binding.profileId === "string" &&
      eligible(binding.profileId) &&
      (!managedAgentId || managedAgentId === agentId)
      ? [{ agentId, profileId: binding.profileId }]
      : [];
  }
  const agents = record(config?.agents);
  const legacy = agents.list;
  const ids = Object.hasOwn(agents, "entries")
    ? Object.keys(record(agents.entries))
    : Array.isArray(legacy)
      ? legacy.map((v) => record(v).id).filter((v): v is string => typeof v === "string")
      : ["main"];
  return ids
    .filter((id) => !Object.hasOwn(bindings, id) && (!managedAgentId || managedAgentId === id))
    .flatMap((agentId) => {
      const compatible = Object.keys(profiles).filter(eligible);
      const nativeProfileId = managedNodeProfileId(agentId);
      // Prefer already configured compatible profiles. If none exists, offer
      // the native profile the authorized conversion will create on reconnect.
      const choices = compatible.length ? compatible : [nativeProfileId];
      return choices.map((profileId) => ({ agentId, profileId }));
    });
}
