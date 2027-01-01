import { isTruthyEnvValue } from "../infra/env.js";
import { isParentManagedGatewayExecution } from "../infra/managed-gateway-mode.js";

export type GatewaySidecarStartupMode = "start" | "defer";

export function isChannelStartupSuppressedByEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isParentManagedGatewayExecution() ||
    isTruthyEnvValue(env.OPENCLAW_SKIP_CHANNELS) ||
    isTruthyEnvValue(env.OPENCLAW_SKIP_PROVIDERS)
  );
}
