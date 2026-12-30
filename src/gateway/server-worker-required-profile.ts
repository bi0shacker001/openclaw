import { isDeepStrictEqual } from "node:util";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agents/agent-runtime-id.js";
import type { SessionPlacementAdmissionProvider } from "../agents/session-placement-admission.js";
import {
  assertRequiredAgentDeviceFolder,
  requiredAgentDefaultDeviceFolder,
} from "../config/required-agent-device-placement.js";
import {
  assertRequiredWorkerSelection,
  hasRequiredWorkerPolicy,
  resolveRequiredWorkerBinding,
  resolveRequiredWorkerProfile,
  RequiredWorkerProfileError,
} from "../config/required-worker-profile.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../worker/device-folder.js";
import { bindGatewayDeviceRevocation } from "./device-revocation.js";
import { repositoryChatDispatchCredentialReader } from "./repository-dispatch.js";
import { withGatewayWorkerSessionAdmission } from "./server-worker-placement-dispatch-admission.js";
import { ensureSessionWorkspaceForPlacement } from "./session-lifecycle-preparation.js";
import { workerInferenceProfileError } from "./worker-environments/inference-placement.js";
import { resolveWorkerPlacementCapabilities } from "./worker-environments/placement-capabilities.js";
import {
  isPairedDeviceDestination,
  requiredSandboxDevicePlacementError,
} from "./worker-environments/placement-destination.js";
import type { coordinateWorkerPlacementDispatch } from "./worker-environments/placement-dispatch-coordinator.js";
import { withRequiredDeviceDispatchOwner } from "./worker-environments/required-device-dispatch-scope.js";

export function createRequiredWorkerSessionPreparation(options: {
  getConfig: () => OpenClawConfig;
  dispatch: Pick<ReturnType<typeof coordinateWorkerPlacementDispatch>, "ensurePlacement">;
  /** Refuses a target that can't host OpenClaw sessions (native Windows) before provisioning. */
  targetError?: (profileId: string) => string | undefined;
  /** Aligns the exact enrolled managed node with the Gateway version before it is used. */
  alignManagedNode?: (request: {
    nodeId: string;
    persona: { agentId: string; workspacePath: string };
    signal: AbortSignal;
    assertCurrent: () => void;
  }) => Promise<void>;
}): NonNullable<SessionPlacementAdmissionProvider["withRequiredSession"]> {
  return async (identity, task, authorize, signal, preparation) => {
    const initialConfig = { cloudWorkers: structuredClone(options.getConfig().cloudWorkers) };
    if (!hasRequiredWorkerPolicy(initialConfig)) {
      return await task(() => {});
    }
    if (!identity.sessionKey?.trim() || !identity.agentId?.trim()) {
      throw new RequiredWorkerProfileError(
        "Required worker execution needs a real agent session; sessionless model helpers are unsupported.",
      );
    }
    const initialMap = structuredClone(initialConfig.cloudWorkers?.requiredAgentDevices);
    const legacyRequired = initialConfig.cloudWorkers?.requiredProfile;
    if (
      initialMap === undefined &&
      legacyRequired &&
      !initialConfig.cloudWorkers?.profiles?.[legacyRequired]
    ) {
      throw new RequiredWorkerProfileError(
        'Required worker profile "' +
          legacyRequired +
          '" is not configured; configure it and retry.',
      );
    }
    // Preserve upstream's early refusal for the legacy scalar policy. A
    // mapped policy must first resolve a canonical persona/storage owner.
    if (initialMap === undefined && legacyRequired) {
      const preflightError =
        workerInferenceProfileError(options.getConfig(), legacyRequired, true) ??
        options.targetError?.(legacyRequired);
      if (preflightError) {
        throw new RequiredWorkerProfileError(preflightError);
      }
    }
    return await withGatewayWorkerSessionAdmission(
      {
        identity: {
          sessionId: identity.sessionId,
          sessionKey: identity.sessionKey,
          agentId: identity.agentId,
        },
        getConfig: options.getConfig,
        authorize,
        signal,
        retainEntryFields: ["agentRuntimeOverride", "execNode"],
      },
      async (source) => {
        // This actor-storage admission owns the actual canonical session row.
        // Never infer a storage owner from a model or RPC-supplied agent selector.
        const owner = {
          agentId: identity.agentId!,
          sessionKey: identity.sessionKey!,
          storageOwnerAgentId: source.target.agentId,
        };
        if (initialMap !== undefined && source.target.canonicalKey !== owner.sessionKey) {
          throw new RequiredWorkerProfileError("Required persona session source changed.");
        }
        const required = resolveRequiredWorkerProfile(initialConfig, owner);
        const binding = resolveRequiredWorkerBinding(initialConfig, owner);
        const profile = required ? initialConfig.cloudWorkers?.profiles?.[required] : undefined;
        if (!required || !profile) {
          throw new RequiredWorkerProfileError("Required worker profile is unavailable; retry.");
        }
        const inferenceError =
          workerInferenceProfileError(options.getConfig(), required, true) ??
          options.targetError?.(required);
        if (inferenceError) {
          throw new RequiredWorkerProfileError(inferenceError);
        }
        assertRequiredAgentDeviceFolder(binding, source.entry.deviceFolder);
        const snapshot = structuredClone(profile);
        const assertProfileCurrent = () => {
          const cfg = options.getConfig();
          if (
            !isDeepStrictEqual(cfg.cloudWorkers?.requiredAgentDevices, initialMap) ||
            resolveRequiredWorkerProfile(cfg, owner) !== required ||
            !isDeepStrictEqual(resolveRequiredWorkerBinding(cfg, owner), binding) ||
            !isDeepStrictEqual(cfg.cloudWorkers?.profiles?.[required], snapshot)
          ) {
            throw new RequiredWorkerProfileError(
              "Session source or required worker policy changed during placement; retry.",
            );
          }
        };
        const assertPolicyCurrent = bindGatewayDeviceRevocation(
          // Per-persona mapping must retain the canonical source until ready.
          // Legacy scalar deferred dispatch retains caller authority only, as upstream.
          composeSessionSourceAssertion(
            binding ? [authorize, source.assertCurrent] : [authorize],
            (assertSource) => {
              signal?.throwIfAborted();
              assertSource();
              assertProfileCurrent();
            },
          ),
          authorize,
        );
        assertPolicyCurrent();
        const sandboxError = requiredSandboxDevicePlacementError(
          source.entry.sandbox,
          isPairedDeviceDestination(options.getConfig(), { profileId: required }),
          required,
        );
        if (sandboxError) {
          throw new RequiredWorkerProfileError(sandboxError);
        }
        let placementReady = false;
        const assertCurrent = composeSessionSourceAssertion(
          [source.assertCurrent],
          (assertSource) => {
            assertSource();
            if (!placementReady || binding !== undefined) {
              assertProfileCurrent();
              assertRequiredWorkerSelection(
                options.getConfig(),
                {
                  agentRuntime: source.entry.agentRuntimeOverride,
                  execNode: source.entry.execNode,
                },
                owner,
              );
            }
          },
        );
        const readNativeCredential =
          preparation?.readNativeCredential ??
          repositoryChatDispatchCredentialReader(
            {
              sessionId: identity.sessionId,
              sessionKey: identity.sessionKey!,
              agentId: identity.agentId!,
            },
            { profileId: required, executionMode: "remote-exec", runSetupScript: false },
            assertPolicyCurrent,
          );
        // Mapped placement must keep the canonical session-row admission alive
        // until the exact signed device is active. The legacy deferred handoff
        // only retains the caller mutation authorization, not this source lease.
        const waitForReady = binding !== undefined ? true : preparation?.waitForReady;
        // A managed, source-authorized call exposes its canonical owner only
        // while ensurePlacement runs. Other mapped and scalar paths are unchanged.
        const ensurePlacement = () =>
          options.dispatch.ensurePlacement({
            configuredProfile: snapshot,
            sandbox: source.entry.sandbox,
            request: {
              sessionId: identity.sessionId,
              sessionKey: identity.sessionKey!,
              agentId: identity.agentId!,
              profileId: required,
              executionMode: "remote-exec",
              requiredProfile: required,
              runSetupScript: false,
              readNativeCredential,
              devicePlacement:
                resolveWorkerPlacementCapabilities(OPENCLAW_AGENT_RUNTIME_ID).devicePlacement,
            },
            assertCurrent,
            assertWorkspacePlacement: binding
              ? (activePlacement) => {
                  // Disk-backed admission retains the original row identity;
                  // our own workspace commit updates source.entry during preparation.
                  source.assertCurrent();
                  const folder = source.entry.deviceFolder;
                  assertRequiredAgentDeviceFolder(binding, folder);
                  const placedFolder =
                    activePlacement.workspaceBaseManifestRef === DEVICE_FOLDER_MANIFEST_REF;
                  if (
                    placedFolder !== Boolean(folder) ||
                    (folder && activePlacement.remoteWorkspaceDir !== folder.path)
                  ) {
                    throw new RequiredWorkerProfileError(
                      "Active worker workspace differs from the admitted session folder; no fallback.",
                    );
                  }
                }
              : undefined,
            authorizeDispatch: assertPolicyCurrent,
            signal: source.signal,
            waitForReady,
            retainDispatch: preparation?.retainDispatch,
            prepareWorkspace: async (canPrepare) => {
              source.entry = await ensureSessionWorkspaceForPlacement({
                cfg: options.getConfig(),
                ...source,
                assertCurrent,
                canPrepare,
                requiredDeviceFolder: requiredAgentDefaultDeviceFolder(binding),
              });
            },
          });
        const placement =
          binding?.workerType === "managed"
            ? await withRequiredDeviceDispatchOwner(
                {
                  sessionId: identity.sessionId,
                  sessionKey: identity.sessionKey!,
                  agentId: identity.agentId!,
                },
                owner,
                assertPolicyCurrent,
                async () => {
                  if (options.alignManagedNode && binding.workspacePath) {
                    await options.alignManagedNode({
                      nodeId: binding.deviceId,
                      persona: { agentId: owner.agentId, workspacePath: binding.workspacePath },
                      signal: signal ? AbortSignal.any([signal, source.signal]) : source.signal,
                      assertCurrent: assertPolicyCurrent,
                    });
                  }
                  return await ensurePlacement();
                },
              )
            : await ensurePlacement();
        try {
          placement.assertCurrent();
          placementReady = waitForReady !== false;
          return await task(placement.assertCurrent);
        } finally {
          placement.release();
        }
      },
    );
  };
}
