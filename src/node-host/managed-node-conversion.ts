import { mkdirSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, resolve } from "node:path";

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
  selinux?: { processContext: string; workspaceContext: string };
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
 * Existing persona isolation is preserved when adopting it as managed.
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
  if ((managed ? "managed" : "ordinary") !== request.expectedMode) {
    throw new Error("Node mode changed; re-read the selected device before converting");
  }
  let selinux: ManagedNodeRole["selinux"];
  if (configured) {
    const workerType = env.OPENCLAW_PERSONA_WORKER_TYPE ?? "persona";
    const isolation = env.OPENCLAW_PERSONA_ISOLATION ?? "selinux";
    if (
      !["persona", "managed"].includes(workerType) ||
      env.OPENCLAW_PERSONA_ID !== request.agentId ||
      env.OPENCLAW_PERSONA_USER !== account.username ||
      (!managed && request.mode !== "managed") ||
      (isolation !== "selinux" && !(managed && isolation === "account"))
    ) {
      throw new Error(
        managed
          ? "Conversion requires the exact existing managed persona and service account"
          : "Conversion requires the exact existing persona and service account",
      );
    }
    if (isolation === "selinux") {
      const processContext = env.OPENCLAW_PERSONA_CONTEXT;
      const workspaceContext = env.OPENCLAW_PERSONA_WORKSPACE_CONTEXT;
      if (!processContext || !workspaceContext) {
        throw new Error("The existing persona's SELinux contexts must be preserved");
      }
      if (request.mode === "managed") {
        selinux = { processContext, workspaceContext };
      }
    } else if (
      env.OPENCLAW_PERSONA_CONTEXT !== undefined ||
      env.OPENCLAW_PERSONA_WORKSPACE_CONTEXT !== undefined
    ) {
      throw new Error("Account isolation cannot replace configured SELinux contexts");
    }
  }
  const workspacePath = configured ? env.OPENCLAW_PERSONA_WORKSPACE : context.localWorkspacePath;
  if (!workspacePath || workspacePath === "/" || resolve(workspacePath) !== workspacePath) {
    throw new Error("The existing local workspace is not a canonical absolute directory");
  }
  let info: ReturnType<typeof inspectRealWorkspace>;
  try {
    info = (context.inspectWorkspace ?? inspectRealWorkspace)(workspacePath);
  } catch (error) {
    // A never-used ordinary node may have no workspace until its first chat.
    // Only initialize its locally resolved path under an existing, private,
    // account-owned parent. Never create a caller-supplied path, follow a
    // symlink, or synthesize a missing separately provisioned SELinux workspace.
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      configured ||
      request.mode !== "managed" ||
      context.inspectWorkspace
    ) {
      throw error;
    }
    const parent = inspectRealWorkspace(dirname(workspacePath));
    if (
      parent.realPath !== dirname(workspacePath) ||
      !parent.directory ||
      parent.uid !== account.uid ||
      parent.gid !== account.gid ||
      (parent.mode & 0o777) !== 0o700
    ) {
      throw new Error(
        "Cannot initialize a managed workspace outside a private service-owned directory",
      );
    }
    // Reject unsafe ancestors as well as the immediate parent. Root-owned
    // sticky directories (for example /tmp) prevent other users replacing
    // an account-owned child; other writable ancestors are not acceptable.
    let ancestorPath = dirname(dirname(workspacePath));
    for (;;) {
      const ancestor = inspectRealWorkspace(ancestorPath);
      if (
        ancestor.realPath !== ancestorPath ||
        !ancestor.directory ||
        (ancestor.uid !== 0 && ancestor.uid !== account.uid) ||
        ((ancestor.mode & 0o022) !== 0 && !(ancestor.uid === 0 && (ancestor.mode & 0o1000) !== 0))
      ) {
        throw new Error("Cannot initialize a managed workspace beneath an unsafe ancestor");
      }
      if (ancestorPath === "/") break;
      ancestorPath = dirname(ancestorPath);
    }
    // Nonrecursive, exclusive creation refuses concurrent symlinks and
    // preserves existing files; inspect again before proceeding.
    mkdirSync(workspacePath, { mode: 0o700 });
    info = inspectRealWorkspace(workspacePath);
  }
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
    ...(selinux ? { selinux } : {}),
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
