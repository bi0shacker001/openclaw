import { isDeepStrictEqual } from "node:util";
import type { TrustedSessionOwner } from "./required-agent-device-placement.js";
import { RequiredWorkerProfileError } from "./required-worker-profile-error.js";
import {
  assertRequiredWorkerSelection,
  assertRequiredWorkerSelectionForNewSession,
  resolveRequiredWorkerBinding,
  resolveRequiredWorkerBindingForNewSession,
} from "./required-worker-profile.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type Selection = Parameters<typeof assertRequiredWorkerSelection>[1];
type Policy = Pick<OpenClawConfig, "cloudWorkers">;
export type RequiredWorkerSelectionSource =
  | { kind: "new"; rosterAgentId: string; canonicalKey: string }
  | { kind: "existing"; owner: TrustedSessionOwner };
export type RequiredWorkerSelectionAdmission = Readonly<{
  assertSelection: (selection: Selection) => void;
}>;

/** Capture only after the host has authorized canonical roster creation or retained
 * a canonical existing-row source. No RPC field can construct this closure. */
export function captureRequiredWorkerSelectionAdmission(params: {
  cfg: Policy;
  getConfig: () => Policy;
  source: RequiredWorkerSelectionSource;
  assertSource: () => void;
}): RequiredWorkerSelectionAdmission | undefined {
  if (params.cfg.cloudWorkers?.requiredAgentDevices === undefined) {
    return undefined;
  }
  const source = structuredClone(params.source);
  if (source.kind === "new") {
    const prefix = `agent:${source.rosterAgentId}:`;
    const suffix = source.canonicalKey.slice(prefix.length);
    if (
      !source.canonicalKey.startsWith(prefix) ||
      !suffix.trim() ||
      suffix.startsWith(":") ||
      source.canonicalKey !== source.canonicalKey.trim()
    ) {
      throw new RequiredWorkerProfileError(
        "Prospective persona model selection has mixed roster/session identity.",
      );
    }
  }
  const resolve = (config: Policy) =>
    source.kind === "new"
      ? resolveRequiredWorkerBindingForNewSession(config, source.rosterAgentId)
      : resolveRequiredWorkerBinding(config, source.owner);
  params.assertSource();
  const binding = structuredClone(resolve(params.cfg));
  const map = structuredClone(params.cfg.cloudWorkers.requiredAgentDevices);
  if (!binding) {
    throw new RequiredWorkerProfileError("Persona selection has no required binding.");
  }
  const profile = structuredClone(params.cfg.cloudWorkers.profiles?.[binding.profileId]);
  const assertSelection = (selection: Selection) => {
    params.assertSource();
    const config = params.getConfig();
    if (
      !isDeepStrictEqual(config.cloudWorkers?.requiredAgentDevices, map) ||
      !isDeepStrictEqual(resolve(config), binding) ||
      !isDeepStrictEqual(config.cloudWorkers?.profiles?.[binding.profileId], profile)
    ) {
      throw new RequiredWorkerProfileError(
        "Required persona configuration changed during model selection.",
      );
    }
    if (source.kind === "new") {
      assertRequiredWorkerSelectionForNewSession(config, selection, source.rosterAgentId);
    } else {
      assertRequiredWorkerSelection(config, selection, source.owner);
    }
  };
  assertSelection({});
  return { assertSelection };
}

export function assertRequiredWorkerSelectionWithAdmission(
  config: Policy,
  selection: Selection,
  admission?: RequiredWorkerSelectionAdmission,
): void {
  if (admission) {
    admission.assertSelection(selection);
  } else {
    assertRequiredWorkerSelection(config, selection);
  }
}

/** Cron may not borrow the default persona when a persisted job lacks an owner. */
export function assertRequiredWorkerCronOwner(
  config: Policy,
  jobAgentId: string | undefined,
  runAgentId: string,
  sessionKey: string,
): void {
  if (config.cloudWorkers?.requiredAgentDevices === undefined) {
    return;
  }
  const prefix = `agent:${runAgentId}:`;
  if (
    jobAgentId !== runAgentId ||
    !sessionKey.startsWith(prefix) ||
    !sessionKey.slice(prefix.length).trim()
  ) {
    throw new RequiredWorkerProfileError(
      "Required persona cron job needs an explicit exact canonical agent owner.",
    );
  }
  // This is preflight only. runEmbeddedAgentEntry still acquires actual retained
  // canonical row/device authority before the scheduled prompt executes.
  resolveRequiredWorkerBindingForNewSession(config, runAgentId);
}

/** An explicitly approved isolated schedule only; never infer owner from defaults. */
export function assertRequiredMappedCronJob(
  config: Policy,
  job: {
    id: string;
    agentId?: string;
    enabled: boolean;
    sessionTarget: string;
    sessionKey?: string;
    payload: { kind: string };
    delivery?: { mode?: string };
  },
  runAgentId: string | undefined,
  sessionKey?: string,
): void {
  if (config.cloudWorkers?.requiredAgentDevices === undefined) {
    return;
  }
  const allowed = config.cloudWorkers.requiredAgentCronJobs;
  if (
    !allowed ||
    !Object.hasOwn(allowed, job.id) ||
    allowed[job.id] !== job.agentId ||
    !runAgentId ||
    job.agentId !== runAgentId ||
    !job.enabled ||
    job.sessionTarget !== "isolated" ||
    job.sessionKey !== undefined ||
    job.payload.kind !== "agentTurn" ||
    job.delivery?.mode !== "none"
  ) {
    throw new RequiredWorkerProfileError(
      "Scheduled persona job is not explicitly admitted for this exact owner and isolated execution contract.",
    );
  }
  resolveRequiredWorkerBindingForNewSession(config, runAgentId);
  if (sessionKey !== undefined) {
    assertRequiredWorkerCronOwner(config, job.agentId, runAgentId, sessionKey);
  }
}
