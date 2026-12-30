import { realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";

export type ManagedNodeMode = "ordinary" | "managed";
export type ManagedNodeConversionRequest = {
  requestId: string;
  expectedMode: ManagedNodeMode;
  mode: ManagedNodeMode;
  agentId?: string;
};
export type ManagedNodeRole = {
  mode: ManagedNodeMode;
  user: string;
  workspacePath: string;
  agentId?: string;
  gatewayProfile?: string;
  sharedRoot?: string;
};
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const REQUEST_ID = /^[a-f0-9-]{36}$/u;
const PERSONA_ENV_KEYS = [
  "OPENCLAW_PERSONA_ID",
  "OPENCLAW_PERSONA_USER",
  "OPENCLAW_PERSONA_WORKSPACE",
  "OPENCLAW_PERSONA_WORKER_TYPE",
  "OPENCLAW_PERSONA_ISOLATION",
  "OPENCLAW_PERSONA_CONTEXT",
  "OPENCLAW_PERSONA_WORKSPACE_CONTEXT",
] as const;

export function parseManagedNodeConversionRequest(value: unknown): ManagedNodeConversionRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid node conversion request");
  }
  const raw = value as Record<string, unknown>;
  if (
    Object.keys(raw).some(
      (key) => !["requestId", "expectedMode", "mode", "agentId"].includes(key),
    ) ||
    typeof raw.requestId !== "string" ||
    !REQUEST_ID.test(raw.requestId) ||
    (raw.expectedMode !== "ordinary" && raw.expectedMode !== "managed") ||
    (raw.mode !== "ordinary" && raw.mode !== "managed") ||
    raw.mode === raw.expectedMode ||
    typeof raw.agentId !== "string" ||
    !ID.test(raw.agentId)
  ) {
    throw new Error(
      "A conversion requires the request ID, exact previous mode, target mode and persona ID",
    );
  }
  return {
    requestId: raw.requestId,
    expectedMode: raw.expectedMode,
    mode: raw.mode,
    agentId: raw.agentId,
  };
}

type ConversionContext = {
  env: NodeJS.ProcessEnv;
  localWorkspacePath: string;
  previousLocalRole?: ManagedNodeRole;
  platform?: NodeJS.Platform;
  account?: { username: string; uid: number; gid: number };
  uid?: number;
  gid?: number;
  inspectWorkspace?: (path: string) => {
    realPath: string;
    directory: boolean;
    uid: number;
    gid: number;
    mode: number;
  };
};

function inspectRealWorkspace(workspacePath: string) {
  const info = statSync(workspacePath);
  return {
    realPath: realpathSync(workspacePath),
    directory: info.isDirectory(),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode,
  };
}

/**
 * The authenticated parent chooses only the mode and agent ID. The local service account
 * and existing workspace are authoritative; paths or usernames are never in the request.
 * A separately configured SELinux persona is not an ordinary node eligible for conversion.
 */
export function prepareManagedNodeConversion(
  request: ManagedNodeConversionRequest,
  context: ConversionContext,
): ManagedNodeRole {
  const env = context.env;
  const account = context.account ?? userInfo();
  if (
    (context.platform ?? process.platform) !== "linux" ||
    account.uid <= 0 ||
    account.gid <= 0 ||
    (context.uid ?? process.getuid?.()) !== account.uid ||
    (context.gid ?? process.getgid?.()) !== account.gid
  ) {
    throw new Error("Conversion requires the existing non-root Linux node service account");
  }
  const configured = PERSONA_ENV_KEYS.some((key) => env[key] !== undefined);
  const managed = env.OPENCLAW_PERSONA_WORKER_TYPE === "managed";
  if (
    configured &&
    (!managed ||
      env.OPENCLAW_PERSONA_ISOLATION !== "account" ||
      env.OPENCLAW_PERSONA_CONTEXT !== undefined ||
      env.OPENCLAW_PERSONA_WORKSPACE_CONTEXT !== undefined)
  ) {
    throw new Error("A separately configured persona isolation policy cannot be converted");
  }
  if ((managed ? "managed" : "ordinary") !== request.expectedMode) {
    throw new Error("Node mode changed; re-read the selected device before converting");
  }
  if (
    managed &&
    (env.OPENCLAW_PERSONA_ID !== request.agentId || env.OPENCLAW_PERSONA_USER !== account.username)
  ) {
    throw new Error("Conversion requires the exact existing managed persona and service account");
  }
  const workspacePath = managed ? env.OPENCLAW_PERSONA_WORKSPACE : context.localWorkspacePath;
  if (!workspacePath || workspacePath === "/" || resolve(workspacePath) !== workspacePath) {
    throw new Error("The existing local workspace is not a canonical absolute directory");
  }
  const info = (context.inspectWorkspace ?? inspectRealWorkspace)(workspacePath);
  if (
    info.realPath !== workspacePath ||
    !info.directory ||
    info.uid !== account.uid ||
    info.gid !== account.gid ||
    (info.mode & 0o777) !== 0o700
  ) {
    throw new Error(
      "The existing workspace must be private (0700) and owned by the node service account",
    );
  }
  return {
    mode: request.mode,
    user: account.username,
    workspacePath,
    ...(request.mode === "managed" ? { agentId: request.agentId } : {}),
    ...(env.OPENCLAW_MANAGED_GATEWAY_PROFILE || context.previousLocalRole?.gatewayProfile
      ? {
          gatewayProfile:
            env.OPENCLAW_MANAGED_GATEWAY_PROFILE ?? context.previousLocalRole?.gatewayProfile,
        }
      : {}),
    ...(env.OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT || context.previousLocalRole?.sharedRoot
      ? {
          sharedRoot:
            env.OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT ?? context.previousLocalRole?.sharedRoot,
        }
      : {}),
  };
}

export { applyManagedNodeRole } from "../../node-host-role.mjs";
