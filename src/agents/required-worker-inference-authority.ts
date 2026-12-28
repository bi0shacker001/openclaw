import { isDeepStrictEqual } from "node:util";
import type { TrustedSessionOwner } from "../config/required-agent-device-placement.js";
import {
  resolveRequiredWorkerBinding,
  RequiredWorkerProfileError,
} from "../config/required-worker-profile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type MappedWorkerInferenceAuthority = Readonly<{
  assertCurrent: (
    config: Pick<OpenClawConfig, "cloudWorkers">,
    agentId: string | undefined,
    identity?: { sessionId: string; sessionKey: string },
  ) => void;
}>;

const authorities = resolveGlobalSingleton(
  Symbol.for("openclaw.mappedWorkerInferenceAuthorities"),
  () => new WeakSet<MappedWorkerInferenceAuthority>(),
);

/** Only the actual admitted worker turn may mint this credential-free capability. */
export function captureMappedWorkerInferenceAuthority(params: {
  config: OpenClawConfig;
  getConfig: () => OpenClawConfig;
  owner: () => TrustedSessionOwner | undefined;
  identity: { agentId: string; sessionKey: string; sessionId: string };
  profileId: string;
  deviceId: string;
  assertTurnCurrent: () => void;
}): MappedWorkerInferenceAuthority {
  const owner = params.owner();
  const initialMap = structuredClone(params.config.cloudWorkers?.requiredAgentDevices);
  const initialBinding = resolveRequiredWorkerBinding(params.config, owner);
  if (
    !params.identity.sessionId ||
    !owner ||
    initialMap === undefined ||
    !initialBinding ||
    owner.agentId !== params.identity.agentId ||
    owner.sessionKey !== params.identity.sessionKey ||
    owner.storageOwnerAgentId !== params.identity.agentId ||
    initialBinding.profileId !== params.profileId ||
    initialBinding.deviceId !== params.deviceId
  ) {
    throw new RequiredWorkerProfileError(
      "Mapped model inference has no exact admitted persona owner.",
    );
  }
  const initialProfile = structuredClone(params.config.cloudWorkers?.profiles?.[params.profileId]);
  const check = (config: Pick<OpenClawConfig, "cloudWorkers">) => {
    if (
      !isDeepStrictEqual(config.cloudWorkers?.requiredAgentDevices, initialMap) ||
      !isDeepStrictEqual(resolveRequiredWorkerBinding(config, owner), initialBinding) ||
      !isDeepStrictEqual(config.cloudWorkers?.profiles?.[params.profileId], initialProfile)
    ) {
      throw new RequiredWorkerProfileError("Mapped inference binding changed; no fallback.");
    }
  };
  const authority = Object.freeze({
    assertCurrent(
      config: Pick<OpenClawConfig, "cloudWorkers">,
      agentId: string | undefined,
      identity?: { sessionId: string; sessionKey: string },
    ) {
      params.assertTurnCurrent();
      if (
        agentId !== owner.agentId ||
        !isDeepStrictEqual(params.owner(), owner) ||
        (identity &&
          (identity.sessionId !== params.identity.sessionId ||
            identity.sessionKey !== params.identity.sessionKey))
      ) {
        throw new RequiredWorkerProfileError("Mapped inference lost its admitted persona owner.");
      }
      check(config);
      check(params.getConfig());
    },
  });
  authority.assertCurrent(params.config, owner.agentId);
  authorities.add(authority);
  return authority;
}

export function assertMappedWorkerInferenceAuthority(
  authority: MappedWorkerInferenceAuthority | undefined,
  config: Pick<OpenClawConfig, "cloudWorkers">,
  agentId: string | undefined,
  identity?: { sessionId: string; sessionKey: string },
): boolean {
  if (!authority || !authorities.has(authority)) {
    return false;
  }
  authority.assertCurrent(config, agentId, identity);
  return true;
}
