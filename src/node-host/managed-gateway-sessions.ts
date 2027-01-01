import os from "node:os";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readCapabilityConsentErrorDetails } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { resolveProfileStateDir } from "../cli/profile-utils.js";
import { createConfigIO } from "../config/io.factory.js";
import { resolveConfigPath, resolveGatewayPort } from "../config/paths.js";
import {
  assertManagedGatewayAllowed,
  MANAGED_GATEWAY_RPC_TOKEN_ENV,
} from "../infra/managed-gateway-mode.js";
import { resolveCurrentOpenClawCliInvocation } from "../infra/openclaw-cli-invocation.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { ManagedGatewayPluginConsentRequired } from "./managed-gateway-admin.js";
import { buildManagedGatewayEnv, type ManagedGatewayLaunch } from "./managed-gateway-process.js";

export const MANAGED_GATEWAY_SESSIONS_LIMIT = 100;
const QUERY_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const EXCLUDED_SESSION_KINDS = new Set(["global", "unknown"]);

export type ManagedGatewaySessionSummary = {
  key: string;
  sessionId?: string;
  kind: string;
  updatedAt: number | null;
  label?: string;
};

export type ManagedGatewaySessionsResult = {
  agentId: string;
  count: number;
  hasMore: boolean;
  sessions: ManagedGatewaySessionSummary[];
};

/** Fixed native sessions.list selection: no global/unknown rows, titles, previews, people or paging. */
export function buildManagedGatewaySessionsParams(agentId: string): string {
  return JSON.stringify({
    agentId,
    rowMode: "compact",
    limit: MANAGED_GATEWAY_SESSIONS_LIMIT,
    offset: 0,
    includeGlobal: false,
    includeUnknown: false,
    includeDerivedTitles: false,
    includeLastMessage: false,
    includeActivitySummary: false,
    includePeople: false,
  });
}

/** The loopback URL the child profile's own config resolves to; any nonlocal route is refused. */
export async function resolveManagedGatewayExpectedUrl(
  launch: ManagedGatewayLaunch,
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): Promise<string> {
  const childEnv = buildManagedGatewayEnv(env, launch);
  const configPath = resolveConfigPath(
    {},
    resolveProfileStateDir(launch.profile, env, homedir),
    homedir,
  );
  const snapshot = await createConfigIO({
    env: childEnv,
    homedir,
    configPath,
  }).readConfigFileSnapshot();
  if (!snapshot.valid) {
    throw new Error("Managed Gateway profile config is invalid");
  }
  const config = snapshot.runtimeConfig;
  assertManagedGatewayAllowed(config);
  if (config.gateway?.mode === "remote") {
    throw new Error("Managed Gateway profile must use a local Gateway");
  }
  const scheme = config.gateway?.tls?.enabled === true ? "wss" : "ws";
  return `${scheme}://127.0.0.1:${resolveGatewayPort(config, childEnv)}`;
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 80 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

/** Fail closed on any row outside the exact managed agent; project discovery metadata only. */
export function projectManagedGatewaySessions(
  raw: unknown,
  agentId: string,
): ManagedGatewaySessionsResult {
  const rows = isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions : undefined;
  if (!rows || rows.length > MANAGED_GATEWAY_SESSIONS_LIMIT) {
    throw new Error("Managed Gateway returned an invalid session list");
  }
  const prefix = `agent:${agentId}:`;
  const sessions = rows.map((row): ManagedGatewaySessionSummary => {
    if (
      !isRecord(row) ||
      typeof row.key !== "string" ||
      !row.key.startsWith(prefix) ||
      row.key.length > 512 ||
      typeof row.kind !== "string" ||
      EXCLUDED_SESSION_KINDS.has(row.kind)
    ) {
      throw new Error("Managed Gateway returned a session outside the managed agent");
    }
    const label = safeLabel(row.label);
    return {
      key: row.key,
      ...(typeof row.sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(row.sessionId)
        ? { sessionId: row.sessionId }
        : {}),
      kind: row.kind,
      updatedAt:
        typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : null,
      ...(label ? { label } : {}),
    };
  });
  const rawRecord = raw as Record<string, unknown>;
  return {
    agentId,
    count: sessions.length,
    hasMore: rawRecord.hasMore === true,
    sessions,
  };
}

/** Native local child RPC transport. Callers admit a fixed operation before reaching this helper. */
export async function callManagedGatewayLocalRpc(params: {
  launch: ManagedGatewayLaunch;
  token: string;
  method: string;
  rpcParams: unknown;
  expectedServingPort?: number;
  signal: AbortSignal;
  /** Sensitive params use the native stdin option, never process argv. */
  useStdin?: boolean;
  admin?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  resolveInvocation?: typeof resolveCurrentOpenClawCliInvocation;
  runCommand?: typeof runCommandWithTimeout;
  resolveExpectedUrl?: typeof resolveManagedGatewayExpectedUrl;
}): Promise<unknown> {
  const { signal } = params;
  const env = params.env ?? process.env;
  signal.throwIfAborted();
  const expectedUrl = await (params.resolveExpectedUrl ?? resolveManagedGatewayExpectedUrl)(
    params.launch,
    env,
  );
  signal.throwIfAborted();
  const expected = new URL(expectedUrl);
  const expectedPort = Number(expected.port || (expected.protocol === "wss:" ? 443 : 80));
  if (params.expectedServingPort !== undefined && expectedPort !== params.expectedServingPort) {
    throw new Error("Managed Gateway configured port differs from the commanded child");
  }
  const input = JSON.stringify(params.rpcParams);
  const timeoutMs = params.timeoutMs ?? QUERY_TIMEOUT_MS;
  const invocation = (params.resolveInvocation ?? resolveCurrentOpenClawCliInvocation)([
    "gateway",
    "call",
    params.method,
    "--json",
    ...(params.useStdin ? ["--params-stdin"] : ["--params", input]),
    "--expect-url",
    expectedUrl,
    "--token-env",
    MANAGED_GATEWAY_RPC_TOKEN_ENV,
    "--timeout",
    String(timeoutMs),
    ...(params.admin ? ["--admin"] : []),
  ]);
  const result = await (params.runCommand ?? runCommandWithTimeout)(
    [invocation.command, ...invocation.args],
    {
      cwd: tryProcessCwd() ?? invocation.cwd,
      preparedEnv: {
        ...buildManagedGatewayEnv(env, params.launch),
        ...invocation.env,
        [MANAGED_GATEWAY_RPC_TOKEN_ENV]: params.token,
      },
      ...(params.useStdin ? { input } : {}),
      timeoutMs: timeoutMs + 2000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      terminateOnOutputLimit: true,
      killProcessTree: true,
      signal,
    },
  );
  signal.throwIfAborted();
  if (result.code !== 0 || result.outputLimitExceeded || result.stdoutTruncatedBytes) {
    if (
      params.method === "plugins.install" &&
      !result.outputLimitExceeded &&
      !result.stdoutTruncatedBytes
    ) {
      let body: unknown;
      try {
        body = JSON.parse(result.stdout);
      } catch {}
      if (
        isRecord(body) &&
        body.ok === false &&
        isRecord(body.error) &&
        body.error.code === "INVALID_REQUEST"
      ) {
        const details = readCapabilityConsentErrorDetails(body.error.details);
        if (details) throw new ManagedGatewayPluginConsentRequired(details);
      }
    }
    throw new Error("Managed Gateway local RPC failed");
  }
  return JSON.parse(result.stdout) as unknown;
}

export async function listManagedGatewaySessions(params: {
  launch: ManagedGatewayLaunch;
  token: string;
  agentId: string;
  expectedServingPort?: number;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  resolveInvocation?: typeof resolveCurrentOpenClawCliInvocation;
  runCommand?: typeof runCommandWithTimeout;
  resolveExpectedUrl?: typeof resolveManagedGatewayExpectedUrl;
}): Promise<ManagedGatewaySessionsResult> {
  const result = await callManagedGatewayLocalRpc({
    ...params,
    method: "sessions.list",
    rpcParams: JSON.parse(buildManagedGatewaySessionsParams(params.agentId)),
  });
  return projectManagedGatewaySessions(result, params.agentId);
}
