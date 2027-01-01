import os from "node:os";
import { readProcessAncestry } from "@openclaw/proc-safe/identity";
import { CLI_RESPAWN_PARENT_ENV } from "../../cli-parent-lifetime.mjs";
import { isValidProfileName, normalizeProfileName } from "../cli/profile-name.js";
import { resolveProfileStateDir } from "../cli/profile-utils.js";
import { normalizePathForComparison, resolveConfigPath } from "../config/paths.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { GatewayLockIdentity } from "../infra/gateway-lock.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import {
  MANAGED_GATEWAY_BOOT_TOKEN_ENV,
  MANAGED_GATEWAY_CHILD_ENV,
  MANAGED_GATEWAY_RPC_TOKEN_ENV,
} from "../infra/managed-gateway-mode.js";
import { resolveCurrentOpenClawCliInvocation } from "../infra/openclaw-cli-invocation.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { generateSecureToken } from "../infra/secure-random.js";
import {
  shouldDetachChildForProcessTree,
  signalChildProcessTree,
} from "../process/child-process-tree.js";
import { spawnAndWait } from "../process/spawn-utils.js";
import { settlesWithin } from "../shared/settle-within.js";
import {
  MANAGED_GATEWAY_SHARED_ROOT_ENV,
  resolveManagedGatewaySharedRoot,
} from "./managed-gateway-shared-root.js";
import { readPersonaWorker } from "./persona-worker.js";

/** Set by the node service definition only; never a user-facing flag. */
export const MANAGED_GATEWAY_PROFILE_ENV = "OPENCLAW_MANAGED_GATEWAY_PROFILE";

/** Fixed native launch: loopback only, no Tailscale exposure, no unconfigured/force bypass. */
export const MANAGED_GATEWAY_RUN_ARGS = [
  "gateway",
  "run",
  "--bind",
  "loopback",
  "--tailscale",
  "off",
] as const;

// Parent identity overrides the subordinate must never inherit. It selects its own profile.
const CLEARED_ENV_KEYS = [
  MANAGED_GATEWAY_PROFILE_ENV,
  MANAGED_GATEWAY_BOOT_TOKEN_ENV,
  MANAGED_GATEWAY_RPC_TOKEN_ENV,
  MANAGED_GATEWAY_SHARED_ROOT_ENV,
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_AGENT_DIR",
  "OPENCLAW_OAUTH_DIR",
  "OPENCLAW_WORKSPACE_DIR",
  "OPENCLAW_INCLUDE_ROOTS",
  "PI_CODING_AGENT_DIR",
  "OPENCLAW_GATEWAY_PORT",
  "OPENCLAW_GATEWAY_URL",
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_GATEWAY_PASSWORD",
  "OPENCLAW_GATEWAY_SERVICE_PID",
  // The node service identity must not make the child believe it is the node service.
  "OPENCLAW_SERVICE_MARKER",
  "OPENCLAW_SERVICE_KIND",
  "OPENCLAW_LAUNCHD_LABEL",
  "OPENCLAW_SYSTEMD_UNIT",
  "OPENCLAW_WINDOWS_TASK_NAME",
  "OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER",
  "OPENCLAW_TASK_SCRIPT_NAME",
  "OPENCLAW_LOG_PREFIX",
  // Launch-owned; never inherited from the parent environment.
  MANAGED_GATEWAY_CHILD_ENV,
] as const;

export type ManagedGatewayLaunch = { profile: string; sharedRoot?: string };

/**
 * Returns undefined when the node did not opt in. Throws when the opt-in is present but the node
 * is not the service-owned node, or the profile is not a valid nondefault profile distinct from
 * the node's own state.
 */
export function resolveManagedGatewayLaunch(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
  readManagedWorker: () => boolean = () => readPersonaWorker()?.workerType === "managed",
): ManagedGatewayLaunch | undefined {
  const raw = env[MANAGED_GATEWAY_PROFILE_ENV];
  if (raw === undefined) {
    return undefined;
  }
  if (!readManagedWorker()) {
    throw new Error(`${MANAGED_GATEWAY_PROFILE_ENV} requires a validated managed persona worker`);
  }
  if (!isValidProfileName(raw) || normalizeProfileName(raw) !== raw) {
    throw new Error(`${MANAGED_GATEWAY_PROFILE_ENV} must be a valid nondefault profile name`);
  }
  const parentProfile = normalizeProfileName(env.OPENCLAW_PROFILE) ?? "default";
  const profileState = resolveProfileStateDir(raw, env, homedir);
  const childConfig = resolveConfigPath({}, profileState, homedir);
  const parentConfig = resolveConfigPath(env, undefined, homedir);
  if (
    parentProfile.toLowerCase() === raw.toLowerCase() ||
    normalizePathForComparison(resolveStateDir(env, homedir)) ===
      normalizePathForComparison(profileState) ||
    normalizePathForComparison(parentConfig) === normalizePathForComparison(childConfig)
  ) {
    throw new Error(
      `${MANAGED_GATEWAY_PROFILE_ENV} must differ from the node's own profile, state and config`,
    );
  }
  // The profile can override or explicitly clear a legacy service setting. The
  // resolved directory is validated before launching the child, not before the
  // node can connect and let its owner repair an unavailable setting.
  const sharedRoot = env[MANAGED_GATEWAY_SHARED_ROOT_ENV];
  return { profile: raw, ...(sharedRoot ? { sharedRoot } : {}) };
}

export function validateManagedGatewaySharedRoot(
  launch: ManagedGatewayLaunch,
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string | undefined {
  if (launch.sharedRoot === undefined) return undefined;
  return resolveManagedGatewaySharedRoot({
    env: { [MANAGED_GATEWAY_SHARED_ROOT_ENV]: launch.sharedRoot },
    privatePaths: [
      resolveRequiredHomeDir(env, homedir),
      resolveStateDir(env, homedir),
      resolveProfileStateDir(launch.profile, env, homedir),
      ...(env.OPENCLAW_PERSONA_WORKSPACE ? [env.OPENCLAW_PERSONA_WORKSPACE] : []),
    ],
  });
}

export function buildManagedGatewayEnv(
  parentEnv: NodeJS.ProcessEnv,
  launch: ManagedGatewayLaunch,
  parentPid: number = process.pid,
): NodeJS.ProcessEnv {
  const cleared = new Set<string>(CLEARED_ENV_KEYS.map((key) => key.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    // Compare case-insensitively: Windows environments are case-insensitive.
    const upper = key.toUpperCase();
    if (value !== undefined && !cleared.has(upper) && upper !== "OPENCLAW_PROFILE") {
      env[key] = value;
    }
  }
  env.OPENCLAW_PROFILE = launch.profile;
  if (launch.sharedRoot) env[MANAGED_GATEWAY_SHARED_ROOT_ENV] = launch.sharedRoot;
  // The existing node package owns restart and update; the subordinate must not self-update/respawn.
  env.OPENCLAW_NO_AUTO_UPDATE = "1";
  env.OPENCLAW_NO_RESPAWN = "1";
  env[CLI_RESPAWN_PARENT_ENV] = String(parentPid);
  // Native opt-outs: the subordinate runs no channels, cron or Gmail watcher.
  env.OPENCLAW_SKIP_CHANNELS = "1";
  env.OPENCLAW_SKIP_CRON = "1";
  env.OPENCLAW_SKIP_GMAIL_WATCHER = "1";
  // Execution-only runtime mode: no autonomous resume of persisted work at startup.
  env[MANAGED_GATEWAY_CHILD_ENV] = "1";
  return env;
}

export type ManagedGatewayProcess = {
  /** Idempotent. SIGTERM to the process group, then SIGKILL after the bound. */
  stop: () => Promise<void>;
  /** Existing native profile lock must belong to this spawned process. */
  verifyServing: (signal: AbortSignal) => Promise<GatewayLockIdentity>;
};

export async function startManagedGatewayProcess(params: {
  launch: ManagedGatewayLaunch;
  token?: string;
  /** Called at most once, only when the child ends without stop() having been requested. */
  onUnexpectedExit: (error: Error) => void;
  env?: NodeJS.ProcessEnv;
  stopTimeoutMs?: number;
  resolveInvocation?: typeof resolveCurrentOpenClawCliInvocation;
}): Promise<ManagedGatewayProcess> {
  validateManagedGatewaySharedRoot(params.launch, params.env);
  const invocation = (params.resolveInvocation ?? resolveCurrentOpenClawCliInvocation)([
    ...MANAGED_GATEWAY_RUN_ARGS,
  ]);
  const childEnv = {
    ...buildManagedGatewayEnv(params.env ?? process.env, params.launch),
    ...invocation.env,
    [MANAGED_GATEWAY_BOOT_TOKEN_ENV]:
      params.token ?? generateSecureToken({ bytes: 32, redact: true }),
  };
  const child = await spawnAndWait({
    argv: [invocation.command, ...invocation.args],
    options: {
      cwd: tryProcessCwd() ?? invocation.cwd,
      env: childEnv,
      detached: shouldDetachChildForProcessTree(),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
    },
  });
  let stopRequested = false;
  let processError: Error | undefined;
  child.on("error", (error) => {
    processError = error;
  });
  const completion = new Promise<void>((resolve) => {
    child.once("close", (code, signal) => {
      if (!stopRequested) {
        const how = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
        params.onUnexpectedExit(
          processError ?? new Error(`Managed Gateway process exited with ${how}`),
        );
      }
      resolve();
    });
  });
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    stopPromise ??= (async () => {
      stopRequested = true;
      const exited = child.exitCode !== null || child.signalCode !== null;
      if (exited) {
        await completion;
        return;
      }
      signalChildProcessTree(child, "SIGTERM");
      const timeoutMs = params.stopTimeoutMs ?? GATEWAY_SERVICE_STOP_TIMEOUT_MS;
      if (!(await settlesWithin(completion, timeoutMs))) {
        await new Promise<void>((resolve) => {
          signalChildProcessTree(child, "SIGKILL", resolve);
        });
        if (!(await settlesWithin(completion, timeoutMs))) {
          throw new Error("Managed Gateway process did not exit after SIGKILL");
        }
      }
    })();
    return stopPromise;
  };
  const verifyServing = async (signal: AbortSignal) => {
    if (stopRequested || child.exitCode !== null || child.signalCode !== null || !child.pid) {
      throw new Error("Managed Gateway child is not serving");
    }
    const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
    const owner = await readActiveGatewayLockIdentity({ env: childEnv, signal });
    signal.throwIfAborted();
    if (
      !owner ||
      (owner.pid !== child.pid &&
        readProcessAncestry(owner.pid, { throughPid: child.pid })?.stoppedBy !== "through-pid")
    ) {
      throw new Error("Managed Gateway profile is not served by the commanded child process");
    }
    return owner;
  };
  return { stop, verifyServing };
}
