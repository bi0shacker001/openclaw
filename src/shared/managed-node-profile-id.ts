/** Native worker profile IDs are bounded; keep ordinary persona names readable. */
export function managedNodeProfileId(agentId: string): string {
  return agentId.length <= 56 ? `managed-${agentId}` : agentId;
}
