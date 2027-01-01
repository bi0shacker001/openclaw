import { normalizeAgentIdSelectorStrict } from "@openclaw/normalization-core/agent-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import type { CapabilityConsentErrorDetails } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import {
  validatePluginsSetEnabledParams,
  validateSecretsStoreDeleteParams,
  validateSecretsStoreListResult,
  validateSecretsStoreMutationResult,
  validateSecretsStoreSetParams,
} from "../../packages/gateway-protocol/src/index.js";
import {
  PluginsInstallResultSchema,
  PluginsInspectResultSchema,
  type PluginsInspectResult,
  PluginsListResultSchema,
  PluginsSetEnabledResultSchema,
} from "../../packages/gateway-protocol/src/schema/plugins.js";
import {
  buildManagedAgentSettingsPatch,
  managedAgentSettingsUpdateSchema,
  readManagedAgentSettings,
} from "./managed-gateway-agent-settings.js";

/** The parent may use these existing native child RPCs, not an arbitrary Gateway proxy. */
export const MANAGED_GATEWAY_ADMIN_OPERATIONS = [
  "agent.settings.get",
  "agent.settings.update",
  "plugins.list",
  "plugins.setEnabled",
  "plugins.update",
  "secrets.store.list",
  "secrets.store.set",
  "secrets.store.delete",
] as const;
export type ManagedGatewayAdminOperation = (typeof MANAGED_GATEWAY_ADMIN_OPERATIONS)[number];
export type ManagedGatewayAdminRunner = (
  method:
    | Exclude<
        ManagedGatewayAdminOperation,
        "plugins.update" | "agent.settings.get" | "agent.settings.update"
      >
    | "config.get"
    | "config.patch"
    | "plugins.install"
    | "plugins.inspect",
  params: unknown,
  signal?: AbortSignal,
) => Promise<unknown>;

export class ManagedGatewayAdminError extends Error {
  constructor(
    readonly code: "invalid-request" | "unconfirmed",
    message: string,
  ) {
    super(message);
  }
}

/** Only an exact native plugins.install capability refusal may cross this typed boundary. */
export class ManagedGatewayPluginConsentRequired extends Error {
  constructor(readonly details: CapabilityConsentErrorDetails) {
    super("Native plugin update requires capability review.");
  }
}

export type ManagedGatewayPluginReview = {
  details: CapabilityConsentErrorDetails;
  inspection: PluginsInspectResult;
};

function invalid(): never {
  throw new ManagedGatewayAdminError(
    "invalid-request",
    "Managed Gateway admin request is invalid.",
  );
}

export function parseManagedGatewayAdminRequest(value: unknown) {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    !Object.hasOwn(value, "agentId") ||
    !Object.hasOwn(value, "operation") ||
    !Object.hasOwn(value, "params") ||
    typeof value.agentId !== "string" ||
    !isRecord(value.params)
  ) {
    invalid();
  }
  const { agentId, operation, params } = value;
  const canonical = normalizeAgentIdSelectorStrict(agentId);
  if (!canonical.ok || canonical.value !== agentId) {
    invalid();
  }
  switch (operation) {
    case "agent.settings.get": {
      if (Object.keys(params).length !== 0) {
        invalid();
      }
      return { agentId, operation, params: {} } as const;
    }
    case "agent.settings.update": {
      const parsed = managedAgentSettingsUpdateSchema.safeParse(params);
      if (!parsed.success) {
        invalid();
      }
      return { agentId, operation, params: parsed.data } as const;
    }
    case "plugins.list":
    case "secrets.store.list":
      if (Object.keys(params).length !== 0) {
        invalid();
      }
      return {
        agentId,
        operation,
        params: operation === "plugins.list" ? { runtimeVersion: true, updateActions: true } : {},
      } as const;
    case "plugins.update":
      if (
        Object.keys(params).some(
          (key) => key !== "pluginId" && key !== "acknowledgeCapabilities",
        ) ||
        typeof params.pluginId !== "string" ||
        !params.pluginId.trim()
      ) {
        invalid();
      }
      const acknowledgment = params.acknowledgeCapabilities;
      if (
        acknowledgment !== undefined &&
        (!isRecord(acknowledgment) ||
          Object.keys(acknowledgment).length !== 1 ||
          typeof acknowledgment.reviewToken !== "string" ||
          !/^[a-f0-9]{64}$/u.test(acknowledgment.reviewToken))
      )
        invalid();
      return {
        agentId,
        operation,
        params: {
          pluginId: params.pluginId,
          ...(acknowledgment
            ? { acknowledgeCapabilities: { reviewToken: acknowledgment.reviewToken as string } }
            : {}),
        },
      } as const;
    case "plugins.setEnabled":
      if (!validatePluginsSetEnabledParams(params)) {
        invalid();
      }
      return { agentId, operation, params } as const;
    case "secrets.store.set": {
      // The native secret-kind store is write-only; never allow env-kind or argv values.
      if (
        Object.hasOwn(params, "valueSource") ||
        Object.hasOwn(params, "inheritExistingKind") ||
        (params.kind !== undefined && params.kind !== "secret")
      ) {
        invalid();
      }
      const secret = { ...params, kind: "secret" as const };
      if (!validateSecretsStoreSetParams(secret)) {
        invalid();
      }
      return { agentId, operation, params: secret } as const;
    }
    case "secrets.store.delete":
      if (!validateSecretsStoreDeleteParams(params)) {
        invalid();
      }
      return { agentId, operation, params } as const;
    default:
      return invalid();
  }
}

type Parsed = ReturnType<typeof parseManagedGatewayAdminRequest>;

function projectPluginReview(
  details: CapabilityConsentErrorDetails,
  reply: unknown,
): ManagedGatewayPluginReview | undefined {
  if (
    !Value.Check(PluginsInspectResultSchema, reply) ||
    reply.plugin.id !== details.pluginId ||
    reply.reviewToken !== details.reviewToken
  )
    return undefined;
  const { id, name, version, installed, enabled, origin } = reply.plugin;
  const source = reply.source;
  const trust = reply.trust;
  // The native review contains exactly the declared capability/grant metadata.
  // Leave credentials, raw source specs, paths, scanner error text and unrelated
  // plugin catalog details on the child, as with the rest of managed admin.
  return {
    details,
    inspection: {
      ok: true,
      plugin: { id, name, version, installed, enabled, origin },
      declared: reply.declared,
      grants: reply.grants,
      components: {
        mapped: reply.components.mapped,
        skills: reply.components.skills,
        mcpServers: reply.components.mcpServers,
        commands: reply.components.commands,
        hooks: reply.components.hooks,
        lspServers: reply.components.lspServers,
        unavailable: reply.components.unavailable,
      },
      reviewToken: reply.reviewToken,
      declaredSurfaceStatus: reply.declaredSurfaceStatus,
      ...(source
        ? {
            source: {
              kind: source.kind,
              packageName: source.packageName,
              integrity: source.integrity,
              integrityKind: source.integrityKind,
            },
          }
        : {}),
      ...(trust
        ? {
            trust: {
              disposition: trust.disposition,
              checkedAt: trust.checkedAt,
              acknowledgedAt: trust.acknowledgedAt,
              pending: trust.pending,
              stale: trust.stale,
            },
          }
        : {}),
    },
  };
}

function project(request: Parsed, reply: unknown) {
  switch (request.operation) {
    case "plugins.list":
      if (Value.Check(PluginsListResultSchema, reply)) {
        return {
          mutationAllowed: reply.mutationAllowed,
          plugins: reply.plugins.map(
            ({ id, name, installed, enabled, state, version, runtime, update }) => ({
              id,
              name,
              installed,
              enabled,
              state,
              version,
              canUpdate: installed && reply.mutationAllowed && update?.expectedPluginId === id,
              runtime: runtime && { state: runtime.state, version: runtime.version },
            }),
          ),
        };
      }
      break;
    case "plugins.update":
      if (
        Value.Check(PluginsInstallResultSchema, reply) &&
        reply.plugin.id === request.params.pluginId
      ) {
        return {
          ok: true,
          pluginId: reply.plugin.id,
          enabled: reply.plugin.enabled,
          restartRequired: reply.restartRequired,
        };
      }
      break;
    case "plugins.setEnabled":
      if (
        Value.Check(PluginsSetEnabledResultSchema, reply) &&
        reply.plugin.id === request.params.pluginId
      ) {
        return {
          ok: true,
          pluginId: reply.plugin.id,
          enabled: reply.plugin.enabled,
          restartRequired: reply.restartRequired,
        };
      }
      break;
    case "secrets.store.list":
      if (validateSecretsStoreListResult(reply)) {
        return {
          ownerId: reply.ownerId,
          // Env-kind entries have native plaintext values. Return metadata only, regardless of kind.
          entries: reply.entries.map(({ name, kind, createdAtMs, updatedAtMs, ...entry }) => ({
            name,
            kind,
            createdAtMs,
            updatedAtMs,
            ...(kind === "secret" && "allowedHosts" in entry
              ? { allowedHosts: entry.allowedHosts }
              : {}),
          })),
        };
      }
      break;
    case "secrets.store.set":
    case "secrets.store.delete":
      if (
        validateSecretsStoreMutationResult(reply) &&
        (reply.kind === undefined ||
          (request.operation === "secrets.store.set" && reply.kind === "secret"))
      ) {
        return {
          ok: true,
          reloaded: reply.reloaded,
          kind: reply.kind,
          warningCount: reply.warningCount,
        };
      }
      break;
  }
  throw new Error("Invalid native child reply");
}

/** Current managed-child lifecycle and exact profile admission come from the existing runner. */
export async function runManagedGatewayAdmin(
  value: unknown,
  runner: ManagedGatewayAdminRunner,
  options: { signal?: AbortSignal } = {},
) {
  const request = parseManagedGatewayAdminRequest(value);
  const mutating =
    request.operation !== "plugins.list" &&
    request.operation !== "secrets.store.list" &&
    request.operation !== "agent.settings.get";
  if (options.signal?.aborted) {
    throw new ManagedGatewayAdminError(
      "unconfirmed",
      "Managed Gateway admin request cancelled before it was sent; no state was changed.",
    );
  }
  let mutationDispatched = false;
  try {
    let reply: unknown;
    if (
      request.operation === "agent.settings.get" ||
      request.operation === "agent.settings.update"
    ) {
      const current = readManagedAgentSettings(
        await runner("config.get", {}, options.signal),
        request.agentId,
      );
      options.signal?.throwIfAborted();
      if (request.operation === "agent.settings.get") {
        return { agentId: request.agentId, operation: request.operation, ...current };
      }
      if (current.revision !== request.params.revision) {
        throw new ManagedGatewayAdminError(
          "invalid-request",
          "The managed agent settings changed. Reload them before saving.",
        );
      }
      mutationDispatched = true;
      reply = await runner(
        "config.patch",
        buildManagedAgentSettingsPatch(request.agentId, request.params),
        options.signal,
      );
      if (!isRecord(reply) || reply.ok !== true) {
        throw new Error("Invalid native config receipt");
      }
      options.signal?.throwIfAborted();
      const saved = readManagedAgentSettings(
        await runner("config.get", {}, options.signal),
        request.agentId,
      );
      return { agentId: request.agentId, operation: request.operation, ok: true, ...saved };
    }
    if (request.operation === "plugins.update") {
      const catalog = await runner(
        "plugins.list",
        { runtimeVersion: true, updateActions: true },
        options.signal,
      );
      options.signal?.throwIfAborted();
      if (!Value.Check(PluginsListResultSchema, catalog) || !catalog.mutationAllowed) {
        throw new Error("Native child plugin update is unavailable");
      }
      const plugin = catalog.plugins.find(({ id }) => id === request.params.pluginId);
      if (!plugin?.installed || plugin.update?.expectedPluginId !== plugin.id) {
        throw new Error("No exact native tracked plugin update");
      }
      mutationDispatched = true;
      reply = await runner(
        "plugins.install",
        {
          ...plugin.update,
          ...(request.params.acknowledgeCapabilities
            ? { acknowledgeCapabilities: request.params.acknowledgeCapabilities }
            : {}),
        },
        options.signal,
      );
    } else {
      mutationDispatched = mutating;
      reply = await runner(request.operation, request.params, options.signal);
    }
    options.signal?.throwIfAborted();
    return { agentId: request.agentId, operation: request.operation, ...project(request, reply) };
  } catch (error) {
    if (error instanceof ManagedGatewayAdminError) {
      throw error;
    }
    if (
      request.operation === "plugins.update" &&
      error instanceof ManagedGatewayPluginConsentRequired &&
      error.details.pluginId === request.params.pluginId
    ) {
      // Native consent refusal confirms no installation. Read the exact current
      // review from that same child; never authorize it on the parent's behalf.
      options.signal?.throwIfAborted();
      let review: ManagedGatewayPluginReview | undefined;
      try {
        const inspection = await runner(
          "plugins.inspect",
          { pluginId: request.params.pluginId },
          options.signal,
        );
        review = projectPluginReview(error.details, inspection);
      } catch {}
      options.signal?.throwIfAborted();
      return {
        agentId: request.agentId,
        operation: request.operation,
        ok: false,
        ...(review ? { review } : { reviewUnavailable: true }),
      };
    }
    // Native errors can contain request values; report an honest receipt boundary, not their text.
    throw new ManagedGatewayAdminError(
      "unconfirmed",
      mutationDispatched
        ? "Managed Gateway admin mutation outcome is unconfirmed; re-read the child state before retrying."
        : mutating
          ? "Managed Gateway admin request failed before mutation; no state was changed."
          : "Managed Gateway admin read failed or returned an unusable reply; no state was changed.",
    );
  }
}
