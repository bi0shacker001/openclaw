import type { SessionMoveTarget } from "../../packages/gateway-protocol/src/schema/session-placement.js";
import {
  resolveRequiredAgentDeviceBinding,
  resolveRequiredAgentDeviceForNewSession,
  type RequiredAgentDeviceBinding,
  type TrustedSessionOwner,
} from "./required-agent-device-placement.js";
import { RequiredWorkerProfileError } from "./required-worker-profile-error.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export { RequiredWorkerProfileError } from "./required-worker-profile-error.js";

type WorkerPolicyConfig = Pick<OpenClawConfig, "cloudWorkers">;

export function hasRequiredWorkerPolicy(config: WorkerPolicyConfig): boolean {
  return Boolean(
    config.cloudWorkers?.requiredProfile || config.cloudWorkers?.requiredAgentDevices !== undefined,
  );
}

/** Never use scalar fallback when a per-agent map is present. */
export function resolveRequiredWorkerBinding(
  config: WorkerPolicyConfig,
  owner?: TrustedSessionOwner,
): RequiredAgentDeviceBinding | undefined {
  const map = config.cloudWorkers?.requiredAgentDevices;
  if (map === undefined) {
    return undefined;
  }
  if (!owner) {
    throw new RequiredWorkerProfileError(
      "Required agent device policy needs authoritative session ownership.",
    );
  }
  return resolveRequiredAgentDeviceBinding(map, config.cloudWorkers?.profiles ?? {}, owner);
}

export function resolveRequiredWorkerProfile(
  config: WorkerPolicyConfig,
  owner?: TrustedSessionOwner,
): string | undefined {
  if (config.cloudWorkers?.requiredAgentDevices !== undefined) {
    return resolveRequiredWorkerBinding(config, owner)!.profileId;
  }
  return config.cloudWorkers?.requiredProfile;
}

/** Only for a new session whose canonical roster owner was resolved by the host. */
export function resolveRequiredWorkerBindingForNewSession(
  config: WorkerPolicyConfig,
  authorizedRosterAgentId?: string,
): RequiredAgentDeviceBinding | undefined {
  const map = config.cloudWorkers?.requiredAgentDevices;
  if (map === undefined) {
    return undefined;
  }
  if (!authorizedRosterAgentId) {
    throw new RequiredWorkerProfileError(
      "Required agent device policy needs canonical roster owner before session creation.",
    );
  }
  return resolveRequiredAgentDeviceForNewSession(
    map,
    config.cloudWorkers?.profiles ?? {},
    authorizedRosterAgentId,
  );
}

export function resolveRequiredProfileForNewSession(
  config: WorkerPolicyConfig,
  authorizedRosterAgentId?: string,
): string | undefined {
  return (
    resolveRequiredWorkerBindingForNewSession(config, authorizedRosterAgentId)?.profileId ??
    config.cloudWorkers?.requiredProfile
  );
}

type WorkerSelection = {
  profileId?: string;
  deviceId?: string;
  autoDevice?: boolean;
  machineClass?: string;
  os?: string;
  agentRuntime?: string | null;
  execNode?: string | null;
  catalogId?: string;
};

export function assertRequiredWorkerSelection(
  config: WorkerPolicyConfig,
  selection: WorkerSelection,
  owner?: TrustedSessionOwner,
): void {
  assertRequiredWorkerSelectionProfile(resolveRequiredWorkerProfile(config, owner), selection);
}

export function assertRequiredWorkerSelectionForNewSession(
  config: WorkerPolicyConfig,
  selection: WorkerSelection,
  authorizedRosterAgentId?: string,
): void {
  assertRequiredWorkerSelectionProfile(
    resolveRequiredProfileForNewSession(config, authorizedRosterAgentId),
    selection,
  );
}

function assertRequiredWorkerSelectionProfile(
  required: string | undefined,
  selection: WorkerSelection,
): void {
  if (!required) {
    return;
  }
  if (
    (selection.profileId !== undefined && selection.profileId !== required) ||
    selection.catalogId !== undefined ||
    selection.deviceId !== undefined ||
    selection.autoDevice === true ||
    selection.machineClass !== undefined ||
    selection.os !== undefined ||
    (selection.execNode !== undefined && selection.execNode !== null) ||
    (selection.agentRuntime !== undefined &&
      selection.agentRuntime !== null &&
      selection.agentRuntime !== "openclaw" &&
      selection.agentRuntime !== "auto" &&
      selection.agentRuntime !== "default")
  ) {
    throw new RequiredWorkerProfileError(
      `Gateway policy requires worker profile "${required}" with the OpenClaw runtime; session execution overrides are not allowed.`,
    );
  }
}

export function assertRequiredWorkerDispatch(
  config: Pick<OpenClawConfig, "cloudWorkers">,
  request: {
    profileId: string;
    executionMode: string;
    machineClass?: string;
    os?: string;
    deviceId?: string;
    inheritedProfile?: { providerId: string; profileSnapshot: { settings?: unknown } };
  },
  owner?: TrustedSessionOwner,
): void {
  const binding = resolveRequiredWorkerBinding(config, owner);
  const required = binding?.profileId ?? config.cloudWorkers?.requiredProfile;
  if (!required) {
    return;
  }
  // A retry must not carry a stale inherited snapshot that differs from the
  // map even if its separately supplied deviceId happens to be correct.
  const inherited = request.inheritedProfile;
  const settings = inherited?.profileSnapshot.settings as Record<string, unknown> | undefined;
  if (
    binding &&
    inherited &&
    (inherited.providerId !== "device" ||
      !settings ||
      typeof settings !== "object" ||
      Array.isArray(settings) ||
      settings.device !== binding.deviceId ||
      (settings.inference !== undefined && settings.inference !== "gateway"))
  ) {
    throw new RequiredWorkerProfileError(
      "Inherited persona worker profile is not the required signed device and inference placement.",
    );
  }
  if (
    request.profileId !== required ||
    request.executionMode !== "remote-exec" ||
    (binding !== undefined && request.deviceId !== binding.deviceId) ||
    request.machineClass !== undefined ||
    request.os !== undefined
  ) {
    throw new RequiredWorkerProfileError(`Gateway policy requires worker profile "${required}".`);
  }
}

export function assertRequiredWorkerMove(
  config: Pick<OpenClawConfig, "cloudWorkers">,
  target: SessionMoveTarget,
  owner?: TrustedSessionOwner,
): void {
  const required = resolveRequiredWorkerProfile(config, owner);
  if (
    required &&
    (target.kind !== "profile" ||
      target.profileId !== required ||
      target.machineClass !== undefined ||
      target.os !== undefined)
  ) {
    throw new RequiredWorkerProfileError(
      "Session placement changes are disabled by the required worker profile policy.",
    );
  }
}

export function requiredWorkerHelperError(
  config: Pick<OpenClawConfig, "cloudWorkers">,
  workerAdmitted = false,
): { error: string } | undefined {
  return hasRequiredWorkerPolicy(config) &&
    (!workerAdmitted || config.cloudWorkers?.requiredAgentDevices !== undefined)
    ? {
        error:
          "Sessionless model helpers are unsupported when cloudWorkers.requiredProfile is configured; run the task in a worker-backed session.",
      }
    : undefined;
}

export function assertRequiredWorkerLocalExecution(
  config: Pick<OpenClawConfig, "cloudWorkers">,
  origin: "Gateway" | "Local CLI" | "Local" = "Local",
): void {
  if (hasRequiredWorkerPolicy(config)) {
    throw new Error(`${origin} execution is disabled by the required worker profile policy.`);
  }
}
