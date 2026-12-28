import { RequiredWorkerProfileError } from "./required-worker-profile-error.js";

/**
 * Proposed strict placement admission primitive. Not wired into configuration or
 * dispatch yet. Every call must use host-resolved/persisted identity, never a
 * client/model-supplied owner or a display-name/device selector.
 */
export type RequiredAgentDeviceBinding = Readonly<{
  profileId: string;
  deviceId: string;
}>;
export type RequiredAgentDeviceBindings = Readonly<Record<string, RequiredAgentDeviceBinding>>;
type DeviceProfile = Readonly<{
  provider: string;
  settings?: Readonly<Record<string, unknown>>;
}>;
type ConfiguredProfiles = Readonly<Record<string, DeviceProfile>>;
export type TrustedSessionOwner = Readonly<{
  agentId: string;
  sessionKey: string;
  storageOwnerAgentId: string;
}>;
export type RequiredDeviceLease = Readonly<{
  state: string;
  agentId: string;
  sessionKey: string;
  profileId: string;
  executionMode: string;
  /** Verified current paired-device identity from transport/admission. */
  deviceId: string;
  connected: boolean;
}>;

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SIGNED_DEVICE_ID = /^[a-f0-9]{64}$/;

function refuse(message: string): never {
  throw new RequiredWorkerProfileError(message);
}

function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function validateBinding(binding: RequiredAgentDeviceBinding | undefined): RequiredAgentDeviceBinding {
  if (
    !binding ||
    typeof binding.profileId !== "string" ||
    !binding.profileId ||
    binding.profileId !== binding.profileId.trim() ||
    typeof binding.deviceId !== "string" ||
    !SIGNED_DEVICE_ID.test(binding.deviceId)
  ) {
    refuse("Required persona device binding is missing or invalid.");
  }
  return binding;
}

/** Every admitted agent requires an explicit mapping, including the legacy main agent. */
export function validateRequiredAgentDeviceBindings(
  bindings: RequiredAgentDeviceBindings,
  profiles: ConfiguredProfiles,
): void {
  const ids = Object.keys(bindings);
  if (ids.length === 0) {
    refuse("Required persona device bindings are empty.");
  }
  const devices = new Set<string>();
  const profileIds = new Set<string>();
  for (const id of ids) {
    if (!AGENT_ID.test(id)) {
      refuse("Noncanonical persona agent id in required device mapping.");
    }
    const binding = validateBinding(own(bindings, id));
    if (devices.has(binding.deviceId) || profileIds.has(binding.profileId)) {
      refuse("Two personas cannot share a required profile or device.");
    }
    devices.add(binding.deviceId);
    profileIds.add(binding.profileId);
    const profile = own(profiles, binding.profileId);
    if (
      profile?.provider !== "device" ||
      profile.settings?.device !== binding.deviceId ||
      (profile.settings?.inference !== undefined && profile.settings.inference !== "gateway")
    ) {
      refuse("Required persona profile must bind the exact signed device with Gateway inference.");
    }
  }
}

/** A prospective new session has a host-resolved roster owner, but no store row yet. */
export function resolveRequiredAgentDeviceForNewSession(
  bindings: RequiredAgentDeviceBindings,
  profiles: ConfiguredProfiles,
  authorizedRosterAgentId: string,
): RequiredAgentDeviceBinding {
  validateRequiredAgentDeviceBindings(bindings, profiles);
  if (typeof authorizedRosterAgentId !== "string" || !AGENT_ID.test(authorizedRosterAgentId)) {
    refuse("Prospective persona session owner is not canonical.");
  }
  return validateBinding(own(bindings, authorizedRosterAgentId));
}

/** Refuse missing/mixed identities; no default-agent or fallback resolution. */
export function resolveRequiredAgentDeviceBinding(
  bindings: RequiredAgentDeviceBindings,
  profiles: ConfiguredProfiles,
  owner: TrustedSessionOwner,
): RequiredAgentDeviceBinding {
  validateRequiredAgentDeviceBindings(bindings, profiles);
  if (
    typeof owner.agentId !== "string" ||
    !AGENT_ID.test(owner.agentId) ||
    owner.storageOwnerAgentId !== owner.agentId ||
    typeof owner.sessionKey !== "string" ||
    !owner.sessionKey.startsWith("agent:" + owner.agentId + ":") ||
    !owner.sessionKey.slice(("agent:" + owner.agentId + ":").length).trim() ||
    owner.sessionKey.slice(("agent:" + owner.agentId + ":").length).startsWith(":") ||
    owner.sessionKey !== owner.sessionKey.trim()
  ) {
    refuse("Persona session ownership is absent or mixed; refusing worker selection.");
  }
  return validateBinding(own(bindings, owner.agentId));
}

/** Check just before each actual execution, against transport-authenticated facts. */
export function assertRequiredAgentDeviceLease(
  bindings: RequiredAgentDeviceBindings,
  profiles: ConfiguredProfiles,
  owner: TrustedSessionOwner,
  lease: RequiredDeviceLease | undefined,
): void {
  const binding = resolveRequiredAgentDeviceBinding(bindings, profiles, owner);
  if (
    !lease ||
    lease.state !== "active" ||
    lease.connected !== true ||
    lease.executionMode !== "worker-turn" ||
    lease.agentId !== owner.agentId ||
    lease.sessionKey !== owner.sessionKey ||
    lease.profileId !== binding.profileId ||
    lease.deviceId !== binding.deviceId
  ) {
    refuse("Persona worker lease is not the required current paired device; no fallback.");
  }
}
