/** Launch-owned runtime mode marker set only by the parent-commanded managed Gateway launch. */
export const MANAGED_GATEWAY_CHILD_ENV = "OPENCLAW_MANAGED_GATEWAY_CHILD";
let launchMode: boolean | undefined;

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
}

/** Runtime mode only; not a substitute for parent node request authentication. */
export function isParentManagedGatewayExecution(env: NodeJS.ProcessEnv = process.env): boolean {
  // Embedded Gateway fixtures do not use the CLI entrypoint. A real CLI always captures mode.
  return launchMode ?? env[MANAGED_GATEWAY_CHILD_ENV] === "1";
}
