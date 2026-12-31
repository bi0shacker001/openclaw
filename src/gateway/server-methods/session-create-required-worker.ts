import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { GitHubCredentialReader } from "../../agents/github-credential-reader.js";
import type { SessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import {
  assertRequiredAgentDeviceFolder,
  requiredAgentDefaultDeviceFolder,
} from "../../config/required-agent-device-placement.js";
import {
  assertRequiredWorkerSelectionForNewSession,
  resolveRequiredWorkerBindingForNewSession,
} from "../../config/required-worker-profile.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { validateSessionDeviceFolderSelection } from "../session-device-folder.js";

export function prepareRequiredWorkerSessionCreate(
  params: SessionsCreateParams,
  config: OpenClawConfig,
  authorizedRosterAgentId?: string,
): {
  requiredProfile?: string;
  requiredDeviceId?: string;
  requiredWorkspacePath?: string;
  automaticEmptyWorkspace: boolean;
  error?: ErrorShape;
} {
  let binding: ReturnType<typeof resolveRequiredWorkerBindingForNewSession>;
  try {
    binding = resolveRequiredWorkerBindingForNewSession(config, authorizedRosterAgentId);
  } catch (error) {
    return {
      automaticEmptyWorkspace: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)),
    };
  }
  const requiredProfile = binding?.profileId ?? config.cloudWorkers?.requiredProfile;
  const requiredDeviceId = binding?.deviceId;
  const requiredWorkspacePath = binding?.workspacePath;
  const requiredFields = {
    requiredProfile,
    ...(requiredDeviceId ? { requiredDeviceId } : {}),
    ...(requiredWorkspacePath ? { requiredWorkspacePath } : {}),
  };
  const explicitSource = Boolean(
    params.repository ||
    params.catalogId ||
    params.cwd ||
    params.projectId ||
    params.projectGitUrl ||
    params.worktree === true ||
    params.worktreeSource ||
    params.worktreeBaseRef ||
    params.worktreeName ||
    params.execNode,
  );
  const defaultFolder =
    !params.deviceFolder && !explicitSource ? requiredAgentDefaultDeviceFolder(binding) : undefined;
  const selected = defaultFolder
    ? { ...params, worktree: undefined, deviceFolder: defaultFolder }
    : params;
  try {
    if (requiredProfile && selected.deviceFolder) {
      assertRequiredAgentDeviceFolder(binding, selected.deviceFolder);
    }
    assertRequiredWorkerSelectionForNewSession(config, selected, authorizedRosterAgentId);
  } catch (error) {
    return {
      ...requiredFields,
      automaticEmptyWorkspace: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)),
    };
  }
  const selectionError = validateSessionDeviceFolderSelection(selected, {
    allowRequiredInitialText: Boolean(requiredWorkspacePath && selected.deviceFolder),
  });
  if (selectionError) {
    return { ...requiredFields, automaticEmptyWorkspace: false, error: selectionError };
  }
  if (selected.deviceFolder) {
    if (defaultFolder) {
      delete params.worktree;
      params.deviceFolder = defaultFolder;
    }
    return { ...requiredFields, automaticEmptyWorkspace: false };
  }
  if (!requiredProfile || params.repository || params.catalogId || params.worktree === true) {
    return { ...requiredFields, automaticEmptyWorkspace: false };
  }
  params.worktree = true;
  if (!params.cwd && !params.projectId && !params.projectGitUrl) {
    params.worktreeSource = "empty";
    return { ...requiredFields, automaticEmptyWorkspace: true };
  }
  return { ...requiredFields, automaticEmptyWorkspace: false };
}

export function assertRequiredWorkerSessionCreateCurrent(
  config: OpenClawConfig,
  requiredProfile: string | undefined,
  params: SessionsCreateParams,
  authorizedRosterAgentId?: string,
  requiredDeviceId?: string,
  requiredWorkspacePath?: string,
): void {
  const binding = resolveRequiredWorkerBindingForNewSession(config, authorizedRosterAgentId);
  if (
    (binding?.profileId ?? config.cloudWorkers?.requiredProfile) !== requiredProfile ||
    binding?.deviceId !== requiredDeviceId ||
    binding?.workspacePath !== requiredWorkspacePath
  ) {
    throw new Error("Required worker policy changed during session creation; retry.");
  }
  if (requiredProfile && params.deviceFolder) {
    assertRequiredAgentDeviceFolder(binding, params.deviceFolder);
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
