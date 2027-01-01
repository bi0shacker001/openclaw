import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { isValidProfileName, normalizeProfileName } from "../cli/profile-name.js";
import { resolveProfileGatewayPort, resolveProfileStateDir } from "../cli/profile-utils.js";
import { createConfigIO } from "../config/io.js";
import { normalizePathForComparison, resolveConfigPath } from "../config/paths.js";
import { resolveStateDir } from "../config/state-dir.js";
import { assertManagedGatewayAllowed } from "../infra/managed-gateway-mode.js";
import { generateSecureToken } from "../infra/secure-random.js";
import { buildManagedGatewayEnv } from "./managed-gateway-process.js";

function defaultProfile(agentId: string): string {
  const readable = `managed-${agentId}`;
  if (readable.length <= 64) return readable;
  return `managed-${agentId.slice(0, 47)}-${createHash("sha256").update(agentId).digest("hex").slice(0, 8)}`;
}

/** Explicit conversion commissions the native child profile as the node's own account.
 * Existing compatible profiles are reused without rewriting their configuration or credentials.
 * Creating the profile does not launch a Gateway; the authenticated parent owns that action.
 */
export async function commissionManagedGatewayProfile(params: {
  agentId: string;
  workspacePath: string;
  preferredProfile?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const env = params.env ?? process.env;
  const { agentId, workspacePath } = params;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(agentId)) {
    throw new Error("Invalid managed Gateway agent identity");
  }
  const owner = os.userInfo();
  const workspace = await fs.stat(workspacePath);
  if (
    owner.uid <= 0 ||
    owner.gid <= 0 ||
    process.getuid?.() !== owner.uid ||
    process.getgid?.() !== owner.gid ||
    workspacePath === "/" ||
    (await fs.realpath(workspacePath)) !== workspacePath ||
    !workspace.isDirectory() ||
    workspace.uid !== owner.uid ||
    workspace.gid !== owner.gid ||
    (workspace.mode & 0o777) !== 0o700
  ) {
    throw new Error("Managed Gateway requires the exact service-owned private workspace");
  }
  const profile = params.preferredProfile ?? defaultProfile(agentId);
  if (!isValidProfileName(profile) || normalizeProfileName(profile) !== profile) {
    throw new Error("Managed Gateway requires a valid nondefault profile");
  }
  const stateDir = resolveProfileStateDir(profile, env, os.homedir);
  const configPath = resolveConfigPath({}, stateDir, os.homedir);
  const parentProfile = normalizeProfileName(env.OPENCLAW_PROFILE) ?? "default";
  if (
    parentProfile.toLowerCase() === profile.toLowerCase() ||
    normalizePathForComparison(stateDir) === normalizePathForComparison(resolveStateDir(env)) ||
    normalizePathForComparison(configPath) === normalizePathForComparison(resolveConfigPath(env))
  ) {
    throw new Error("Managed Gateway profile must differ from the node's own state");
  }
  // The account's home may legitimately be on a symlinked storage volume.
  // Compare the actual state locations, not the spelling of the home path.
  const realIfExists = async (value: string) => {
    try {
      return await fs.realpath(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const parentReal = await realIfExists(resolveStateDir(env));
  const existingProfileReal = await realIfExists(stateDir);
  if (parentReal && existingProfileReal === parentReal) {
    throw new Error("Managed Gateway profile must differ from the node's own state");
  }
  const childEnv = buildManagedGatewayEnv(env, { profile });
  const io = createConfigIO({
    env: childEnv,
    configPath,
    observe: false,
    pluginValidation: "core-only",
  });
  const snapshot = await io.readConfigFileSnapshot();
  if (snapshot.exists) {
    const config = snapshot.runtimeConfig;
    assertManagedGatewayAllowed(config);
    if (
      !snapshot.valid ||
      config.gateway?.mode !== "local" ||
      !listAgentIds(config).includes(agentId) ||
      normalizePathForComparison(resolveAgentWorkspaceDir(config, agentId, childEnv)) !==
        normalizePathForComparison(workspacePath)
    ) {
      throw new Error(
        "Existing managed Gateway profile does not match the local persona; not changed",
      );
    }
    return profile;
  }
  // Native profile setup owns the directory. Never replace a different, existing
  // config in a concurrent creation; the native writer checks the base snapshot.
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (parentReal && (await fs.realpath(stateDir)) === parentReal) {
    throw new Error("Managed Gateway profile must differ from the node's own state");
  }
  const stat = await fs.stat(stateDir);
  if (stat.uid !== owner.uid || stat.gid !== owner.gid || (stat.mode & 0o777) !== 0o700) {
    throw new Error(
      "Managed Gateway profile state must be private and owned by the service account",
    );
  }
  const children = await fs.readdir(stateDir);
  if (children.length !== 0) {
    throw new Error("Existing managed Gateway profile has state but no config; not changed");
  }
  await io.writeConfigFile(
    {
      agents: {
        entries: { [agentId]: { workspace: workspacePath } },
        defaults: { skipBootstrap: true },
      },
      gateway: {
        mode: "local",
        bind: "loopback",
        port: resolveProfileGatewayPort(profile),
        auth: { mode: "token", token: generateSecureToken({ bytes: 32, redact: true }) },
      },
    },
    {
      baseSnapshot: snapshot,
      // A missing native config has only the implicit virtual "main" roster
      // entry. This fresh profile is explicitly dedicated to the selected agent.
      allowedAgentRosterRemovals: agentId === "main" ? [] : ["main"],
      skipRuntimeSnapshotRefresh: true,
      skipOutputLogs: true,
    },
  );
  return profile;
}
