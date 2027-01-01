/** Launch-owned runtime mode marker set only by the parent-commanded managed Gateway launch. */
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";

export function assertManagedGatewayAllowed(config: Pick<OpenClawConfig, "gateway">): void {
  if (config.gateway?.unmanageable === true) {
    throw new Error("Gateway refuses managed takeover (gateway.unmanageable is true)");
  }
}

export const MANAGED_GATEWAY_BOOT_TOKEN_ENV = "OPENCLAW_MANAGED_GATEWAY_BOOT_TOKEN";
export const MANAGED_GATEWAY_RPC_TOKEN_ENV = "OPENCLAW_MANAGED_GATEWAY_RPC_TOKEN";
export const MANAGED_GATEWAY_CHILD_ENV = "OPENCLAW_MANAGED_GATEWAY_CHILD";
export const MANAGED_GATEWAY_SHARED_ROOT_ENV = "OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT";
let launchMode: boolean | undefined;
let launchSharedRoot: string | undefined;
let launchToken: string | undefined;

/** Capture before CLI dotenv/config loading; subsequent runtime config cannot change this mode. */
export function captureParentManagedGatewayExecutionMode(
  inheritedEnv: NodeJS.ProcessEnv,
  hasSupervisedParent: boolean,
  isGatewayRun = true,
): void {
  if (launchMode !== undefined) {
    return;
  }
  const requested = isGatewayRun && inheritedEnv[MANAGED_GATEWAY_CHILD_ENV] === "1";
  if (requested && !hasSupervisedParent) {
    throw new Error("Managed Gateway execution requires its native supervised parent process");
  }
  if (requested) {
    const token = inheritedEnv[MANAGED_GATEWAY_BOOT_TOKEN_ENV];
    if (!token || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
      throw new Error("Managed Gateway execution requires a parent-issued launch token");
    }
    launchToken = token;
    registerSecretValueForRedaction(token);
  }
  launchMode = requested;
  launchSharedRoot = requested ? inheritedEnv[MANAGED_GATEWAY_SHARED_ROOT_ENV] : undefined;
}

export function getParentManagedGatewayToken(): string | undefined {
  return launchMode === true ? launchToken : undefined;
}

/** Runtime mode only; not a substitute for parent node request authentication. */
export function isParentManagedGatewayExecution(env: NodeJS.ProcessEnv = process.env): boolean {
  // Embedded Gateway fixtures do not use the CLI entrypoint. A real CLI always captures mode.
  return launchMode ?? env[MANAGED_GATEWAY_CHILD_ENV] === "1";
}

/** The parent-selected path is launch-owned, not changed by later profile env loading. */
export function getParentManagedGatewaySharedRoot(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!isParentManagedGatewayExecution(env)) return undefined;
  return launchMode === undefined ? env[MANAGED_GATEWAY_SHARED_ROOT_ENV] : launchSharedRoot;
}
