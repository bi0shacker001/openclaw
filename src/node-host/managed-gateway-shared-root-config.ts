import os from "node:os";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveProfileStateDir } from "../cli/profile-utils.js";
import { createConfigIO } from "../config/io.js";
import { normalizePathForComparison, resolveConfigPath } from "../config/paths.js";
import {
  buildManagedGatewayEnv,
  validateManagedGatewaySharedRoot,
  type ManagedGatewayLaunch,
} from "./managed-gateway-process.js";
import { MANAGED_GATEWAY_SHARED_ROOT_ENV } from "./managed-gateway-shared-root.js";

export type ManagedGatewaySharedRootConfig = {
  read(): Promise<{ root?: string; editable: boolean; unmanageable?: true }>;
  write(root: string | null, assertCurrent: () => void): Promise<string | undefined>;
};

/** Store a parent-owned shared workspace choice in the existing child profile.
 * Empty string is an explicit clear, including for older service-env selections.
 * Only the selected environment entry is written; the private workspace and credentials stay put.
 */
export function createManagedGatewaySharedRootConfig(params: {
  launch: ManagedGatewayLaunch;
  agentId: string;
  workspacePath: string;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
}): ManagedGatewaySharedRootConfig {
  const env = params.env ?? process.env;
  const homedir = params.homedir ?? os.homedir;
  const { launch, agentId, workspacePath } = params;
  const fallback = launch.sharedRoot;
  const configPath = resolveConfigPath(
    {},
    resolveProfileStateDir(launch.profile, env, homedir),
    homedir,
  );
  const childEnv = buildManagedGatewayEnv(env, { profile: launch.profile });
  const io = createConfigIO({
    env: childEnv,
    homedir,
    configPath,
    observe: false,
    pluginValidation: "core-only",
  });
  const privateEnv = { ...env, OPENCLAW_PERSONA_WORKSPACE: workspacePath };
  async function snapshot() {
    const result = await io.readConfigFileSnapshot();
    if (
      !result.exists ||
      !result.valid ||
      result.runtimeConfig.gateway?.mode !== "local" ||
      !listAgentIds(result.runtimeConfig).includes(agentId) ||
      normalizePathForComparison(
        resolveAgentWorkspaceDir(result.runtimeConfig, agentId, childEnv),
      ) !== normalizePathForComparison(workspacePath)
    ) {
      return undefined;
    }
    return result;
  }
  return {
    async read() {
      const current = await snapshot();
      const configured = current?.sourceConfig.env?.vars?.[MANAGED_GATEWAY_SHARED_ROOT_ENV];
      return {
        root: configured === "" ? undefined : (configured ?? fallback),
        editable: Boolean(current && current.runtimeConfig.gateway?.unmanageable !== true),
        ...(current?.runtimeConfig.gateway?.unmanageable === true
          ? { unmanageable: true as const }
          : {}),
      };
    },
    async write(root, assertCurrent) {
      assertCurrent();
      const normalized =
        root === null
          ? undefined
          : validateManagedGatewaySharedRoot(
              { profile: launch.profile, sharedRoot: root },
              privateEnv,
              homedir,
            );
      const current = await snapshot();
      if (!current)
        throw new Error("Existing managed Gateway profile does not match the local persona");
      if (current.runtimeConfig.gateway?.unmanageable === true) {
        throw new Error("Gateway refuses managed takeover (gateway.unmanageable is true)");
      }
      const config = current.sourceConfig;
      const value = normalized ?? "";
      const next = {
        ...config,
        env: {
          ...config.env,
          vars: { ...config.env?.vars, [MANAGED_GATEWAY_SHARED_ROOT_ENV]: value },
        },
      };
      assertCurrent();
      await io.writeConfigFile(next, {
        baseSnapshot: current,
        inputBase: "source",
        skipRuntimeSnapshotRefresh: true,
        explicitSetPaths: [["env", "vars", MANAGED_GATEWAY_SHARED_ROOT_ENV]],
        assertCurrent,
      });
      assertCurrent();
      const saved = await snapshot();
      if (saved?.sourceConfig.env?.vars?.[MANAGED_GATEWAY_SHARED_ROOT_ENV] !== value)
        throw new Error("Shared workspace write outcome unconfirmed");
      assertCurrent();
      return normalized;
    },
  };
}
