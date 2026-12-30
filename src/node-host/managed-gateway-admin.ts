import { normalizeAgentIdSelectorStrict } from "@openclaw/normalization-core/agent-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import {
  validatePluginsSetEnabledParams,
  validateSecretsStoreDeleteParams,
  validateSecretsStoreListResult,
  validateSecretsStoreMutationResult,
  validateSecretsStoreSetParams,
} from "../../packages/gateway-protocol/src/index.js";
import {
  PluginsListResultSchema,
  PluginsSetEnabledResultSchema,
} from "../../packages/gateway-protocol/src/schema/plugins.js";

/** The parent may use these existing native child RPCs, not an arbitrary Gateway proxy. */
export const MANAGED_GATEWAY_ADMIN_OPERATIONS = [
  "plugins.list",
  "plugins.setEnabled",
  "secrets.store.list",
  "secrets.store.set",
  "secrets.store.delete",
] as const;
export type ManagedGatewayAdminOperation = (typeof MANAGED_GATEWAY_ADMIN_OPERATIONS)[number];
export type ManagedGatewayAdminRunner = (
  method: ManagedGatewayAdminOperation,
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

function invalid(): never {
  throw new ManagedGatewayAdminError("invalid-request", "Managed Gateway admin request is invalid.");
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
    case "plugins.list":
    case "secrets.store.list":
      if (Object.keys(params).length !== 0) {
        invalid();
      }
      return { agentId, operation, params: operation === "plugins.list" ? { runtimeVersion: true } : {} } as const;
    case "plugins.setEnabled":
      if (!validatePluginsSetEnabledParams(params)) {
        invalid();
      }
      return { agentId, operation, params } as const;
    case "secrets.store.set": {
      // The native secret-kind store is write-only; never allow env-kind or argv values.
      if (Object.hasOwn(params, "valueSource") || Object.hasOwn(params, "inheritExistingKind") ||
          (params.kind !== undefined && params.kind !== "secret")) {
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

function project(request: Parsed, reply: unknown) {
  switch (request.operation) {
    case "plugins.list":
      if (Value.Check(PluginsListResultSchema, reply)) {
        return {
          mutationAllowed: reply.mutationAllowed,
          plugins: reply.plugins.map(({ id, name, installed, enabled, state, version, runtime }) => ({
            id, name, installed, enabled, state, version,
            runtime: runtime && { state: runtime.state, version: runtime.version },
          })),
        };
      }
      break;
    case "plugins.setEnabled":
      if (Value.Check(PluginsSetEnabledResultSchema, reply) && reply.plugin.id === request.params.pluginId) {
        return { ok: true, pluginId: reply.plugin.id, enabled: reply.plugin.enabled, restartRequired: reply.restartRequired };
      }
      break;
    case "secrets.store.list":
      if (validateSecretsStoreListResult(reply)) {
        return {
          ownerId: reply.ownerId,
          // Env-kind entries have native plaintext values. Return metadata only, regardless of kind.
          entries: reply.entries.map(({ name, kind, createdAtMs, updatedAtMs, ...entry }) => ({
            name, kind, createdAtMs, updatedAtMs,
            ...(kind === "secret" && "allowedHosts" in entry ? { allowedHosts: entry.allowedHosts } : {}),
          })),
        };
      }
      break;
    case "secrets.store.set":
    case "secrets.store.delete":
      if (validateSecretsStoreMutationResult(reply) &&
          (reply.kind === undefined || (request.operation === "secrets.store.set" && reply.kind === "secret"))) {
        return { ok: true, reloaded: reply.reloaded, kind: reply.kind, warningCount: reply.warningCount };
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
  const mutating = request.operation !== "plugins.list" && request.operation !== "secrets.store.list";
  if (options.signal?.aborted) {
    throw new ManagedGatewayAdminError("unconfirmed", "Managed Gateway admin request cancelled before it was sent; no state was changed.");
  }
  try {
    const reply = await runner(request.operation, request.params, options.signal);
    options.signal?.throwIfAborted();
    return { agentId: request.agentId, operation: request.operation, ...project(request, reply) };
  } catch {
    // Native errors can contain request values; report an honest receipt boundary, not their text.
    throw new ManagedGatewayAdminError("unconfirmed", mutating
      ? "Managed Gateway admin mutation outcome is unconfirmed; re-read the child state before retrying."
      : "Managed Gateway admin read failed or returned an unusable reply; no state was changed.");
  }
}
