/** Launch-owned runtime mode marker set only by the parent-commanded managed Gateway launch. */
export const MANAGED_GATEWAY_CHILD_ENV = "OPENCLAW_MANAGED_GATEWAY_CHILD";
export const MANAGED_GATEWAY_SHARED_ROOT_ENV = "OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT";
let launchMode: boolean | undefined;
let launchSharedRoot: string | undefined;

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
  launchMode = requested;
  launchSharedRoot = requested ? inheritedEnv[MANAGED_GATEWAY_SHARED_ROOT_ENV] : undefined;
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
