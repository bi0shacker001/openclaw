// The user's existing node supervisor owns this local role selector. It contains no secrets.
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  linkSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  fsyncSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const KEYS = [
  "OPENCLAW_PERSONA_ID",
  "OPENCLAW_PERSONA_USER",
  "OPENCLAW_PERSONA_WORKSPACE",
  "OPENCLAW_PERSONA_WORKER_TYPE",
  "OPENCLAW_PERSONA_ISOLATION",
  "OPENCLAW_PERSONA_CONTEXT",
  "OPENCLAW_PERSONA_WORKSPACE_CONTEXT",
  "OPENCLAW_MANAGED_GATEWAY_PROFILE",
  "OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT",
];
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const ROLE_SELECTOR = "role.json";

export function applyManagedNodeRole(env, role) {
  const next = { ...env };
  for (const key of KEYS) delete next[key];
  next.OPENCLAW_WORKSPACE_DIR = role.workspacePath;
  next.OPENCLAW_NODE_CONVERTED_ROLE = role.mode;
  if (role.mode === "managed") {
    if (!role.agentId || !ID.test(role.agentId))
      throw new Error("Invalid managed persona identity");
    Object.assign(next, {
      OPENCLAW_PERSONA_ID: role.agentId,
      OPENCLAW_PERSONA_USER: role.user,
      OPENCLAW_PERSONA_WORKSPACE: role.workspacePath,
      OPENCLAW_PERSONA_WORKER_TYPE: "managed",
      OPENCLAW_PERSONA_ISOLATION: role.selinux ? "selinux" : "account",
      ...(role.selinux
        ? {
            OPENCLAW_PERSONA_CONTEXT: role.selinux.processContext,
            OPENCLAW_PERSONA_WORKSPACE_CONTEXT: role.selinux.workspaceContext,
          }
        : {}),
      ...(role.gatewayProfile ? { OPENCLAW_MANAGED_GATEWAY_PROFILE: role.gatewayProfile } : {}),
      ...(role.sharedRoot ? { OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT: role.sharedRoot } : {}),
    });
  }
  return next;
}

export function assertLocalNodeRole(role) {
  const user = userInfo();
  if (
    process.platform !== "linux" ||
    user.uid <= 0 ||
    user.gid <= 0 ||
    process.getuid?.() !== user.uid ||
    process.getgid?.() !== user.gid ||
    !role ||
    typeof role !== "object" ||
    Array.isArray(role) ||
    Object.keys(role).some(
      (key) =>
        ![
          "mode",
          "user",
          "workspacePath",
          "agentId",
          "gatewayProfile",
          "sharedRoot",
          "selinux",
        ].includes(key),
    ) ||
    !["ordinary", "managed"].includes(role.mode) ||
    role.user !== user.username ||
    typeof role.workspacePath !== "string" ||
    !isAbsolute(role.workspacePath) ||
    role.workspacePath === "/" ||
    realpathSync(role.workspacePath) !== role.workspacePath ||
    (role.gatewayProfile !== undefined &&
      (typeof role.gatewayProfile !== "string" ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(role.gatewayProfile))) ||
    (role.sharedRoot !== undefined &&
      (typeof role.sharedRoot !== "string" || !isAbsolute(role.sharedRoot))) ||
    (role.selinux !== undefined &&
      (role.mode !== "managed" ||
        !role.selinux ||
        typeof role.selinux !== "object" ||
        Array.isArray(role.selinux) ||
        Object.keys(role.selinux).some(
          (key) => !["processContext", "workspaceContext"].includes(key),
        ) ||
        [role.selinux.processContext, role.selinux.workspaceContext].some(
          (value) =>
            typeof value !== "string" || value.length > 1024 || !/^[^\0\r\n]+$/u.test(value),
        ))) ||
    (role.mode === "managed"
      ? typeof role.agentId !== "string" || !ID.test(role.agentId)
      : role.agentId !== undefined)
  )
    throw new Error("Invalid local managed-node role");
  const workspace = statSync(role.workspacePath);
  if (
    !workspace.isDirectory() ||
    workspace.uid !== user.uid ||
    workspace.gid !== user.gid ||
    (workspace.mode & 0o777) !== 0o700
  )
    throw new Error("Invalid local managed-node workspace");
  return role;
}

export function readLocalNodeRole(runtimeDirectory) {
  const pathname = join(runtimeDirectory, ROLE_SELECTOR);
  let stat;
  try {
    stat = lstatSync(pathname);
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
  const uid = process.getuid?.();
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600 || stat.size > 16384)
    throw new Error("Invalid local node role selector");
  return assertLocalNodeRole(JSON.parse(readFileSync(pathname, "utf8")));
}

export function commitLocalNodeRole(runtimeDirectory, role) {
  assertLocalNodeRole(role);
  mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
  const pathname = join(runtimeDirectory, ROLE_SELECTOR);
  const temporary = join(dirname(pathname), `.role-${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(role) + "\n");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, pathname);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
}

const PENDING_SELECTOR = "role.pending.json";
export function readPendingLocalNodeRole(runtimeDirectory) {
  const filename = join(runtimeDirectory, PENDING_SELECTOR);
  let info;
  try {
    info = lstatSync(filename);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o600 ||
    info.size > 16384
  )
    throw new Error("Invalid pending node role selector");
  const pending = JSON.parse(readFileSync(filename, "utf8"));
  if (
    !pending ||
    typeof pending.requestId !== "string" ||
    !/^[a-f0-9-]{36}$/u.test(pending.requestId) ||
    !["ordinary", "managed"].includes(pending.expectedMode)
  )
    throw new Error("Invalid pending node role conversion");
  if (
    !pending.role ||
    typeof pending.role !== "object" ||
    !["ordinary", "managed"].includes(pending.role.mode)
  )
    throw new Error("Invalid pending node role value");
  return { requestId: pending.requestId, expectedMode: pending.expectedMode, role: pending.role };
}
export function stagePendingLocalNodeRole(runtimeDirectory, pending) {
  assertLocalNodeRole(pending.role);
  if (
    !/^[a-f0-9-]{36}$/u.test(pending.requestId) ||
    !["ordinary", "managed"].includes(pending.expectedMode)
  )
    throw new Error("Invalid pending node role request");
  mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
  const filename = join(runtimeDirectory, PENDING_SELECTOR);
  const temporary = join(runtimeDirectory, `.role-pending-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(pending) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    linkSync(temporary, filename);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
}
export function clearPendingLocalNodeRole(runtimeDirectory, requestId) {
  const pending = readPendingLocalNodeRole(runtimeDirectory);
  if (!pending || pending.requestId !== requestId) return;
  unlinkSync(join(runtimeDirectory, PENDING_SELECTOR));
}
