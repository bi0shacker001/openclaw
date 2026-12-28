import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { GitHubCredentialReader } from "../../agents/github-credential-reader.js";
import type { SessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import { assertRequiredWorkerSelectionForNewSession, resolveRequiredWorkerBindingForNewSession } from "../../config/required-worker-profile.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { validateSessionDeviceFolderSelection } from "../session-device-folder.js";

export function prepareRequiredWorkerSessionCreate(
  params: SessionsCreateParams,
  config: OpenClawConfig,
  authorizedRosterAgentId?: string,
): { requiredProfile?: string; requiredDeviceId?: string; automaticEmptyWorkspace: boolean; error?: ErrorShape } {
  const selectionError = validateSessionDeviceFolderSelection(params);
  if (selectionError) {
    return { automaticEmptyWorkspace: false, error: selectionError };
  }
  let binding: ReturnType<typeof resolveRequiredWorkerBindingForNewSession>;
  try {
    binding = resolveRequiredWorkerBindingForNewSession(config, authorizedRosterAgentId);
  } catch (error) {
    return { automaticEmptyWorkspace: false, error: errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)) };
  }
  const requiredProfile = binding?.profileId ?? config.cloudWorkers?.requiredProfile;
  const requiredDeviceId = binding?.deviceId;
  if (requiredProfile && params.deviceFolder) {
    return {
      requiredProfile,
      ...(requiredDeviceId ? { requiredDeviceId } : {}),
      automaticEmptyWorkspace: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "Device folder sessions cannot use a required cloud worker profile.",
      ),
    };
  }
  try {
    assertRequiredWorkerSelectionForNewSession(config, params, authorizedRosterAgentId);
  } catch (error) {
    return {
      requiredProfile,
      ...(requiredDeviceId ? { requiredDeviceId } : {}),
      automaticEmptyWorkspace: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)),
    };
  }
  if (!requiredProfile || params.repository || params.catalogId || params.worktree === true) {
    return { requiredProfile, ...(requiredDeviceId ? { requiredDeviceId } : {}), automaticEmptyWorkspace: false };
  }
  params.worktree = true;
  if (!params.cwd && !params.projectId && !params.projectGitUrl) {
    params.worktreeSource = "empty";
    return { requiredProfile, ...(requiredDeviceId ? { requiredDeviceId } : {}), automaticEmptyWorkspace: true };
  }
  return { requiredProfile, ...(requiredDeviceId ? { requiredDeviceId } : {}), automaticEmptyWorkspace: false };
}

export function assertRequiredWorkerSessionCreateCurrent(
  config: OpenClawConfig,
  requiredProfile: string | undefined,
  params: SessionsCreateParams,
  authorizedRosterAgentId?: string,
  requiredDeviceId?: string,
): void {
  const binding = resolveRequiredWorkerBindingForNewSession(config, authorizedRosterAgentId);
  if ((binding?.profileId ?? config.cloudWorkers?.requiredProfile) !== requiredProfile || binding?.deviceId !== requiredDeviceId) {
    throw new Error("Required worker policy changed during session creation; retry.");
  }
  assertRequiredWorkerSelectionForNewSession(config, params, authorizedRosterAgentId);
}

export function requiredWorkerWorkspaceReuseError(
  automaticEmptyWorkspace: boolean,
  existingTargetEntry: SessionEntry | undefined,
): ErrorShape | undefined {
  if (
    automaticEmptyWorkspace &&
    existingTargetEntry &&
    !existingTargetEntry.worktree &&
    (existingTargetEntry.sessionRoot ||
      existingTargetEntry.spawnedCwd ||
      existingTargetEntry.projectId)
  ) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "Required worker setup cannot replace an existing workspace with an empty one; create a managed-workspace session with the original source.",
    );
  }
  return undefined;
}

export async function prepareRequiredWorkerCreatedSession(params: {
  requiredProfile: string | undefined;
  pendingWorktree: boolean;
  requestedProjectGitUrl: string | undefined;
  prepare: SessionPlacementAdmissionProvider["withRequiredSession"];
  session: { entry: Pick<SessionEntry, "sessionId">; key: string; agentId: string };
  assertCurrent: () => void;
  retainDispatch?: () => () => void;
  readNativeCredential?: GitHubCredentialReader;
  signal?: AbortSignal;
}): Promise<void> {
  if (!params.requiredProfile || params.pendingWorktree || params.requestedProjectGitUrl) {
    return;
  }
  if (!params.prepare) {
    throw new Error(
      "Required worker placement is unavailable; repair the configured profile and retry.",
    );
  }
  await params.prepare(
    {
      sessionId: params.session.entry.sessionId,
      sessionKey: params.session.key,
      agentId: params.session.agentId,
    },
    async (assertCurrent) => {
      params.assertCurrent();
      assertCurrent();
    },
    params.assertCurrent,
    params.signal,
    {
      waitForReady: false,
      retainDispatch: params.retainDispatch,
      readNativeCredential: params.readNativeCredential,
    },
  );
}
