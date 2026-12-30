import type {
  PluginsInstallResult,
  PluginsCatalogGetResult,
  PluginsListResult,
  PluginsSetEnabledParams,
} from "../../../../packages/gateway-protocol/src/schema/plugins.js";
import { GATEWAY_SERVER_CAPS } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createConfigMutationRunner } from "../config/config-mutation-runner.ts";
import { isGatewayCapabilityAdvertised } from "../gateway-methods.ts";

export type {
  PluginCatalogEntry as PluginCatalogItem,
  PluginDiscoveryCategory,
  PluginDiscoveryEntry,
  PluginDeclaredSurface,
  PluginHookGrant,
  PluginInspectSource,
  PluginOperatorGrants,
  PluginsInspectResult,
  PluginsInstallParams as PluginInstallRequest,
  PluginsCatalogBrowseResult as PluginDiscoveryResult,
  PluginsCatalogGetResult as PluginDiscoveryDetailResult,
  PluginsListResult as PluginListResult,
} from "../../../../packages/gateway-protocol/src/schema/plugins.js";
export type PluginMutationResult = PluginsInstallResult;

export function pluginListParams(
  snapshot: Parameters<typeof isGatewayCapabilityAdvertised>[0] | null | undefined,
) {
  return snapshot &&
    isGatewayCapabilityAdvertised(snapshot, GATEWAY_SERVER_CAPS.PLUGIN_UPDATE_ACTIONS)
    ? { updateActions: true }
    : {};
}

export function loadPluginCatalog(client: GatewayBrowserClient): Promise<PluginsListResult> {
  return client.request<PluginsListResult>("plugins.list", {});
}

export function loadPluginDiscoveryDetail(
  client: GatewayBrowserClient,
  id: string,
  signal?: AbortSignal,
  version?: string,
): Promise<PluginsCatalogGetResult> {
  return client.request<PluginsCatalogGetResult>(
    "plugins.catalog.get",
    { id, ...(version && !id.startsWith("local_") ? { version } : {}) },
    signal ? { signal } : undefined,
  );
}

export function setPluginEnabled(
  client: GatewayBrowserClient,
  pluginId: string,
  enabled: boolean,
  options?: Pick<PluginsSetEnabledParams, "acknowledgeCapabilities">,
): Promise<PluginMutationResult> {
  return client.request<PluginMutationResult>("plugins.setEnabled", {
    pluginId,
    enabled,
    ...options,
  });
}

export const runPluginConfigMutation = createConfigMutationRunner(
  "Connection changed before the plugin update started.",
);
