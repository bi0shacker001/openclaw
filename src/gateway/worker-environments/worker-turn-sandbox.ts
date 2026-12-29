import type { SandboxContext } from "../../agents/sandbox/types.js";
import { captureRequiredWorkerSessionOwner } from "../../agents/session-placement-admission.js";
import type {
  PreparedSessionPlacementSandbox,
  SessionPlacementSandboxParams,
} from "../../agents/session-placement-admission.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveRequiredWorkerBinding } from "../../config/required-worker-profile.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import { workerInferencePlacement } from "./inference-placement.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import { assertWorkerSandboxEnvironment, isExactAttachedEnvironment } from "./placement-target.js";
import type { WorkerTurnLauncherOptions } from "./worker-turn-launcher.types.js";

const loadPlacementSandbox = createLazyRuntimeModule(() => import("./placement-sandbox.js"));

export function isActiveSandboxPlacementForSession(
  placement: WorkerSessionPlacementRecord | undefined,
  session: Pick<SessionPlacementSandboxParams, "agentId" | "sessionKey">,
): placement is Extract<WorkerSessionPlacementRecord, { state: "active" }> {
  return (
    placement?.state === "active" &&
    placement.agentId === session.agentId &&
    placement.sessionKey === session.sessionKey
  );
}

export async function prepareWorkerTurnSandbox(
  options: Pick<
    WorkerTurnLauncherOptions,
    "placements" | "environments" | "resolveWorkspace" | "captureRequiredDeviceTransport"
  >,
  params: SessionPlacementSandboxParams,
): Promise<PreparedSessionPlacementSandbox> {
  using cleanup = new DisposableStack();
  const prepared = await options.placements.prepareRuntimeRefresh(params.sessionId);
  cleanup.defer(prepared.release);
  const retain = (
    sandbox: SandboxContext | null,
    assertCurrent = prepared.assertCurrent,
  ): PreparedSessionPlacementSandbox => {
    const lifetime = cleanup.move();
    return { sandbox, assertCurrent, [Symbol.dispose]: () => lifetime.dispose() };
  };
  const placement = prepared.placement;
  const config = getRuntimeConfig();
  const mapped =
    config.cloudWorkers?.requiredAgentDevices !== undefined ||
    params.config?.cloudWorkers?.requiredAgentDevices !== undefined;
  if (!isActiveSandboxPlacementForSession(placement, params)) {
    if (mapped) {
      throw new Error("Required persona sandbox has no current placement");
    }
    return retain(null);
  }
  const assertOwner = captureRequiredWorkerSessionOwner(params);
  const originalOwner = mapped ? assertOwner() : undefined;
  const originalBinding = mapped ? resolveRequiredWorkerBinding(config, originalOwner) : undefined;
  if (mapped && (!originalBinding || !options.captureRequiredDeviceTransport)) {
    throw new Error("Required persona sandbox lacks signed transport admission");
  }
  const target =
    !originalBinding && options.captureRequiredDeviceTransport
      ? options.environments.get(placement.environmentId)
      : undefined;
  const assertTransport = originalBinding
    ? await options.captureRequiredDeviceTransport!(
        originalBinding.deviceId,
        originalBinding.workerType !== undefined
          ? {
              workerType: originalBinding.workerType,
              agentId: originalOwner!.agentId,
              workspacePath: originalBinding.workspacePath!,
            }
          : undefined,
      )
    : target?.providerId === DEVICE_WORKER_PROVIDER_ID &&
        target.nodeDeviceId &&
        options.captureRequiredDeviceTransport
      ? await options.captureRequiredDeviceTransport(target.nodeDeviceId)
      : undefined;
  const assertRequired = () => {
    prepared.assertCurrent();
    const cfg = getRuntimeConfig();
    if (!originalBinding) {
      if (cfg.cloudWorkers?.requiredAgentDevices !== undefined) {
        throw new Error("Persona policy changed while preparing sandbox");
      }
      assertTransport?.();
      return;
    }
    const binding = resolveRequiredWorkerBinding(cfg, assertOwner());
    const environment = options.environments.get(placement.environmentId);
    if (
      !binding ||
      binding.workerType !== originalBinding.workerType ||
      binding.profileId !== originalBinding.profileId ||
      binding.deviceId !== originalBinding.deviceId ||
      binding.workspacePath !== originalBinding.workspacePath ||
      placement.executionMode !== "remote-exec" ||
      !environment ||
      !isExactAttachedEnvironment(environment, placement) ||
      environment.profileId !== binding.profileId ||
      environment.providerId !== DEVICE_WORKER_PROVIDER_ID ||
      environment.nodeDeviceId !== binding.deviceId ||
      workerInferencePlacement(environment) !== "gateway" ||
      (placement.workspaceBaseManifestRef === DEVICE_FOLDER_MANIFEST_REF &&
        (!binding.workspacePath || binding.workspacePath !== placement.remoteWorkspaceDir))
    ) {
      throw new Error("Required persona sandbox identity changed; no fallback");
    }
    assertTransport!();
  };
  assertRequired();
  const workspace = await options.resolveWorkspace({
    sessionId: placement.sessionId,
    agentId: placement.agentId,
    sessionKey: placement.sessionKey,
  });
  assertRequired();
  const { createPlacementSandbox } = await loadPlacementSandbox();
  assertRequired();
  const sandbox = await createPlacementSandbox({
    config: params.config,
    environments: options.environments,
    workspaceDir: workspace.kind === "local" ? workspace.path : placement.remoteWorkspaceDir,
    placement,
    ...(params.nativeTools ? { nativeTools: true as const } : {}),
    assertCurrent: assertRequired,
  });
  const assertCurrent = () => {
    assertRequired();
    const environment = options.environments.get(placement.environmentId);
    assertWorkerSandboxEnvironment(environment, placement, sandbox);
  };
  assertCurrent();
  return retain(sandbox, assertCurrent);
}
