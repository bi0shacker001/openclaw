import type { AgentsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";

type PlacementPolicy = NonNullable<AgentsListResult["sessionPlacement"]>;
export function requiredProfileForAgent(
  policy: PlacementPolicy | undefined,
  agentId: string | undefined,
) {
  if (!policy) {
    return undefined;
  }
  if (policy.requiredAgentProfiles !== undefined) {
    return agentId && Object.hasOwn(policy.requiredAgentProfiles, agentId)
      ? policy.requiredAgentProfiles[agentId]
      : undefined;
  }
  return policy.requiredProfile;
}

export async function readSessionPlacementPolicy(
  client: Pick<GatewayBrowserClient, "request">,
  agentId?: string,
) {
  const result = await client.request<AgentsListResult>("agents.list", {
    includeSessionPlacement: true,
  });
  if (!result.sessionPlacement) {
    throw new Error("Session placement policy is unavailable");
  }
  return {
    ...result.sessionPlacement,
    requiredProfile: requiredProfileForAgent(result.sessionPlacement, agentId),
  };
}
