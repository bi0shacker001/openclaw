import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveRequiredWorkerBinding } from "../config/required-worker-profile.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { requireValidExecTarget, type ExecTarget } from "../infra/exec-approvals-core.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { currentRequiredWorkerSessionOwner } from "./session-placement-admission.js";
import { markToolExecutionNotStarted } from "./tool-effect-receipt.js";

export function resolveRequestedExecTarget(params: { host?: unknown; node?: unknown }) {
  const host = requireValidExecTarget(params.host);
  const node = normalizeOptionalString(params.node);
  if (!node) {
    return host;
  }
  if (params.host != null && host !== "node") {
    throw markToolExecutionNotStarted(
      new Error(
        `exec node=${JSON.stringify(node)} conflicts with host=${JSON.stringify(params.host)}; omit node to run on the configured host, or omit host or use host="node" to run on this node.`,
      ),
    );
  }
  return "node";
}

export function isRequestedExecTargetAllowed(params: {
  configuredTarget: ExecTarget;
  requestedTarget: ExecTarget;
  sandboxAvailable?: boolean;
  placementSandbox?: boolean;
}) {
  return (
    params.requestedTarget === params.configuredTarget ||
    (params.configuredTarget === "auto" &&
      (!params.sandboxAvailable ||
        (params.requestedTarget !== "gateway" && params.requestedTarget !== "node") ||
        (params.placementSandbox === true && params.requestedTarget === "node")))
  );
}

export function resolveExecTarget(params: {
  configuredTarget?: ExecTarget;
  requestedTarget?: ExecTarget | null;
  elevatedRequested: boolean;
  sandboxAvailable: boolean;
  sandboxRequired?: boolean;
  placementSandbox?: boolean;
}) {
  const sandboxRequired = params.sandboxRequired === true;
  if (sandboxRequired && !params.sandboxAvailable) {
    throw markToolExecutionNotStarted(
      new Error("This session requires a sandbox, but its sandbox runtime is unavailable."),
    );
  }
  if (sandboxRequired && params.elevatedRequested) {
    throw markToolExecutionNotStarted(
      new Error("Elevated execution is unavailable because this session requires a sandbox."),
    );
  }
  const configuredTarget = sandboxRequired ? "auto" : (params.configuredTarget ?? "auto");
  const requestedTarget =
    params.requestedTarget === "auto" ? null : (params.requestedTarget ?? null);
  if (sandboxRequired && (requestedTarget === "gateway" || requestedTarget === "node")) {
    throw markToolExecutionNotStarted(
      new Error(
        `exec host not allowed (requested ${requestedTarget}; this session requires a sandbox).`,
      ),
    );
  }
  if (
    requestedTarget &&
    !isRequestedExecTargetAllowed({
      configuredTarget,
      requestedTarget,
      sandboxAvailable: params.sandboxAvailable,
      placementSandbox: params.placementSandbox,
    })
  ) {
    const allowedConfig = (
      configuredTarget === "auto" &&
      params.sandboxAvailable &&
      (requestedTarget === "gateway" || requestedTarget === "node")
        ? [requestedTarget]
        : [requestedTarget, "auto"]
    ).join(" or ");
    throw markToolExecutionNotStarted(
      new Error(
        `exec host not allowed (requested ${requestedTarget}; ` +
          `configured host is ${configuredTarget}; ` +
          `set tools.exec.host=${allowedConfig} to allow this override).`,
      ),
    );
  }
  const selectedTarget = requestedTarget ?? configuredTarget;
  const resolvedTarget = params.elevatedRequested
    ? selectedTarget === "node"
      ? "node"
      : "gateway"
    : selectedTarget;
  const effectiveHost =
    resolvedTarget === "auto" || (params.placementSandbox === true && resolvedTarget === "gateway")
      ? params.sandboxAvailable
        ? "sandbox"
        : "gateway"
      : resolvedTarget;
  return {
    configuredTarget,
    requestedTarget,
    selectedTarget: resolvedTarget,
    effectiveHost,
  };
}

export function resolveExecElevatedMode(
  defaults: ExecToolDefaults | undefined,
  requested: unknown,
) {
  const elevated = defaults?.elevated;
  const defaultMode =
    elevated?.defaultLevel === "full"
      ? "full"
      : elevated?.defaultLevel === "ask" || elevated?.defaultLevel === "on"
        ? "ask"
        : "off";
  if (typeof requested === "boolean") {
    return requested ? (defaultMode === "full" ? "full" : "ask") : "off";
  }
  return elevated?.enabled && elevated.allowed && !defaults?.sandboxRequired ? defaultMode : "off";
}

export function resolveExecHost(
  params: { host?: unknown; node?: unknown; elevated?: unknown },
  defaults?: ExecToolDefaults,
) {
  const elevatedMode = resolveExecElevatedMode(defaults, params.elevated);
  const current = getRuntimeConfigSnapshot();
  const mapped =
    current?.cloudWorkers?.requiredAgentDevices !== undefined ||
    defaults?.config?.cloudWorkers?.requiredAgentDevices !== undefined;
  if (mapped) {
    const fail = () =>
      markToolExecutionNotStarted(
        new Error(
          "Required persona exec must use its exact admitted remote sandbox; alternate or elevated hosts are unavailable.",
        ),
      );
    const cfg = current ?? defaults?.config;
    const requested = resolveRequestedExecTarget(params);
    if (
      !cfg?.cloudWorkers?.requiredAgentDevices ||
      !defaults?.sessionId ||
      requested === "node" ||
      requested === "gateway" ||
      defaults.host === "node" ||
      normalizeOptionalString(defaults.node) ||
      elevatedMode !== "off" ||
      defaults.sandbox?.placement !== true ||
      !defaults.sandbox.buildExecSpec
    ) {
      throw fail();
    }
    const owner = currentRequiredWorkerSessionOwner({
      sessionId: defaults.sessionId,
      agentId: defaults.executionAgentId ?? defaults.agentId,
      sessionKey: defaults.runSessionKey ?? defaults.sessionKey,
    });
    const binding = resolveRequiredWorkerBinding(cfg, owner);
    if (!binding || defaults.sandbox.placementNodeId !== binding.deviceId) {
      throw fail();
    }
    // The prepared native sandbox rechecks the exact authenticated device,
    // canonical source and generation on each backend operation.
    return "sandbox";
  }
  return resolveExecTarget({
    configuredTarget: defaults?.host,
    requestedTarget: resolveRequestedExecTarget(params),
    elevatedRequested: elevatedMode !== "off",
    sandboxAvailable: Boolean(defaults?.sandbox),
    sandboxRequired: defaults?.sandboxRequired,
    placementSandbox: defaults?.sandbox?.placement === true,
  }).effectiveHost;
}

export function canInterruptExec(args: unknown, defaults?: ExecToolDefaults): boolean {
  try {
    const params = asNonArrayRecord(args);
    if (
      params.background === true ||
      defaults?.allowBackground === false ||
      defaults?.processToolAvailabilityRef?.value === false
    ) {
      return false;
    }
    const host = resolveExecHost(params, defaults);
    return (
      host === "gateway" ||
      (host === "sandbox" && Boolean(defaults?.sandbox?.prepareProcessCleanup))
    );
  } catch {
    return false;
  }
}
