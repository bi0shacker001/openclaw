import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfig } from "../../config/config.js";
import type {
  RequiredAgentDeviceBinding,
  TrustedSessionOwner,
} from "../../config/required-agent-device-placement.js";
import {
  assertRequiredWorkerDispatch,
  resolveRequiredWorkerBinding,
} from "../../config/required-worker-profile.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { repositoryChatDispatchCredentialReader } from "../repository-dispatch.js";
import { DevicePlacementUnavailableError } from "./device-placement-eligibility.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import type { WorkerDevicePlacementRequirementResolver } from "./placement-dispatch-startup.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";
import { captureRequiredDeviceDispatchOwner } from "./required-device-dispatch-scope.js";
import type {
  WorkerPlacementDispatchContract,
  WorkerPlacementRedispatch,
} from "./service-contract.js";
import { resolveWorkerRetryProfile } from "./service-validation.js";
import { canRedispatchFailedWorkerPlacement } from "./session-placement-lifecycle.js";
import { WorkerRunnerUnavailableError } from "./tunnel-contract.js";

const PERSISTED_RECOVERY_DISABLED =
  "Persisted worker recovery is not enabled in interactive-only required persona mode; start a new session on the configured device.";

function recoveryWorkers() {
  const workers = getRuntimeConfig().cloudWorkers;
  if (workers?.requiredAgentDevices !== undefined) {
    throw new Error(PERSISTED_RECOVERY_DISABLED);
  }
  return workers;
}

export function createWorkerPlacementRedispatch(params: {
  placements: Pick<WorkerSessionPlacementStore, "readProjection">;
  dispatch: WorkerPlacementDispatchContract["dispatch"];
  resolveDevicePlacementRequirement?: WorkerDevicePlacementRequirementResolver;
}): WorkerPlacementRedispatch {
  return async (placement, { assertCurrent, signal, readNativeCredential: suppliedCredential }) => {
    signal?.throwIfAborted();
    assertCurrent();
    // Everything authority-bearing is captured before the first await. The
    // scope exists only while an interactive, source-authorized caller holds it.
    const readScopedOwner = captureRequiredDeviceDispatchOwner({
      sessionId: placement.sessionId,
      sessionKey: placement.sessionKey,
      agentId: placement.agentId,
    });
    const initialWorkers = getRuntimeConfig().cloudWorkers;
    const initialMap = structuredClone(initialWorkers?.requiredAgentDevices);
    const initialProfiles = structuredClone(initialWorkers?.profiles);
    const projection = await params.placements.readProjection([placement.sessionId], {
      current: true,
    });
    signal?.throwIfAborted();
    assertCurrent();
    const current = projection.placements.get(placement.sessionId);
    if (
      !matchesWorkerPlacementTarget(current, placement) ||
      current?.agentId !== placement.agentId ||
      current.sessionKey !== placement.sessionKey
    ) {
      throw new Error("Worker placement changed before automatic recovery");
    }
    const previousEnvironment = placement.environmentId
      ? projection.environments.get(placement.environmentId)
      : undefined;
    if (!previousEnvironment) {
      throw new Error(
        `Worker placement has no environment record: ${placement.environmentId}. Choose where the session should continue.`,
      );
    }
    if (
      placement.state === "failed" &&
      !canRedispatchFailedWorkerPlacement(placement, previousEnvironment)
    ) {
      throw new Error(`Worker recovery is not ready: ${placement.recoveryError}`);
    }
    const { profileId, providerId, nodeDeviceId } = previousEnvironment;
    const { sessionId, sessionKey, agentId, executionMode } = placement;
    const identity = { sessionId, sessionKey, agentId, executionMode };

    // Only an explicit, currently authorized interactive caller may retry a
    // managed device placement under the per-agent map. Anything else keeps
    // the persisted-recovery refusal.
    let managed: { owner: TrustedSessionOwner; binding: RequiredAgentDeviceBinding } | undefined;
    const checkManaged = (expected?: RequiredAgentDeviceBinding) => {
      signal?.throwIfAborted();
      assertCurrent();
      const owner = readScopedOwner();
      if (!owner) {
        throw new Error(PERSISTED_RECOVERY_DISABLED);
      }
      const config = getRuntimeConfig();
      const binding = resolveRequiredWorkerBinding(config, owner);
      if (
        !binding ||
        !isDeepStrictEqual(config.cloudWorkers?.requiredAgentDevices, initialMap) ||
        !isDeepStrictEqual(
          config.cloudWorkers?.profiles?.[binding.profileId],
          initialProfiles?.[binding.profileId],
        ) ||
        (expected !== undefined && !isDeepStrictEqual(binding, expected))
      ) {
        throw new Error("Required worker policy changed during managed retry; retry.");
      }
      return { owner, binding };
    };
    if (initialMap !== undefined) {
      const { owner, binding } = checkManaged();
      if (
        binding.workerType !== "managed" ||
        profileId !== binding.profileId ||
        providerId !== DEVICE_WORKER_PROVIDER_ID ||
        nodeDeviceId !== binding.deviceId ||
        placement.executionMode !== "remote-exec" ||
        current.executionMode !== placement.executionMode ||
        current.workspaceBaseManifestRef !== placement.workspaceBaseManifestRef ||
        current.remoteWorkspaceDir !== placement.remoteWorkspaceDir ||
        placement.workspaceBaseManifestRef !== DEVICE_FOLDER_MANIFEST_REF ||
        !binding.workspacePath ||
        placement.remoteWorkspaceDir !== binding.workspacePath
      ) {
        throw new Error(
          "Managed retry does not match the configured device, profile and workspace; start a new session on the configured device.",
        );
      }
      managed = { owner, binding: structuredClone(binding) };
    }
    const managedBinding = managed?.binding;
    const assertDispatchCurrent = managedBinding
      ? () => {
          checkManaged(managedBinding);
        }
      : assertCurrent;

    let devicePlacement: Awaited<ReturnType<WorkerDevicePlacementRequirementResolver>> | undefined;
    if (nodeDeviceId) {
      if (!managed) {
        recoveryWorkers();
      }
      if (!params.resolveDevicePlacementRequirement) {
        throw new Error("Node-backed redispatch has no authoritative runtime requirement");
      }
      devicePlacement = await params.resolveDevicePlacementRequirement(identity);
    }
    const workers = managed ? getRuntimeConfig().cloudWorkers : recoveryWorkers();
    if (managed) {
      assertDispatchCurrent();
    }
    const requiredProfile = managed ? managed.binding.profileId : workers?.requiredProfile;
    const profileSnapshot = resolveWorkerRetryProfile(previousEnvironment, {
      configured: workers?.profiles?.[profileId],
      requiredProfile,
      sandboxExec: devicePlacement?.sandboxExec,
    });
    signal?.throwIfAborted();
    assertDispatchCurrent();
    const machineClass =
      typeof profileSnapshot.machineClass === "string" ? profileSnapshot.machineClass : undefined;
    const os = typeof profileSnapshot.os === "string" ? profileSnapshot.os : undefined;
    const credentialReader =
      suppliedCredential ??
      repositoryChatDispatchCredentialReader(
        identity,
        { profileId, providerId, profileSnapshot, executionMode },
        assertDispatchCurrent,
      );
    // Supplied repository credentials retain their own current checks, and
    // the interactive managed owner must still be current before and after
    // every asynchronous read/admission. Do not change the legacy reader.
    const readNativeCredential =
      managed && credentialReader
        ? Object.assign(
            async (...args: Parameters<NonNullable<typeof credentialReader>>) => {
              assertDispatchCurrent();
              const credential = await credentialReader(...args);
              assertDispatchCurrent();
              return credential;
            },
            {
              ...(credentialReader.admit && {
                admit: async () => {
                  assertDispatchCurrent();
                  await credentialReader.admit!();
                  assertDispatchCurrent();
                },
              }),
              assertCurrent: () => {
                assertDispatchCurrent();
                credentialReader.assertCurrent?.();
              },
            },
          )
        : credentialReader;
    const request = {
      ...identity,
      machineClass,
      os,
      readNativeCredential,
      profileId,
      ...(requiredProfile ? { requiredProfile } : {}),
      expectedPlacement: {
        state: placement.state,
        generation: placement.generation,
        environmentId: placement.environmentId,
        activeOwnerEpoch: placement.activeOwnerEpoch,
      },
      ...(devicePlacement ? { devicePlacement } : {}),
      ...(providerId === DEVICE_WORKER_PROVIDER_ID && nodeDeviceId
        ? { deviceId: nodeDeviceId }
        : {}),
      inheritedProfile: { providerId, profileSnapshot },
      reusePreparedSetup: true as const,
    };
    if (managed) {
      // The constructed request, not the scalar policy, must match the binding.
      assertRequiredWorkerDispatch(getRuntimeConfig(), request, managed.owner);
      assertDispatchCurrent();
    }
    return await params
      .dispatch(request, undefined, assertDispatchCurrent, signal)
      .catch((error: unknown) => {
        if (!(error instanceof DevicePlacementUnavailableError && error.offline)) {
          throw error;
        }
        const unavailable = new WorkerRunnerUnavailableError();
        unavailable.providerDispatchStarted = false;
        throw unavailable;
      });
  };
}
