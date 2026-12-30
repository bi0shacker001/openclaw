import { FORK_REPOSITORY } from "./fork-release.js";
import { formatForkVersion } from "./fork-version.js";

export const FORK_DEV_METADATA_REF = "omw/dev-qualified";
const shaPattern = /^[0-9a-f]{40}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;

export type ForkDevSourcePin = { metadataCommit: string; sourceCommit: string };

export function parseForkDevSourcePin(value: unknown): ForkDevSourcePin | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { metadataCommit, sourceCommit } = value as Partial<ForkDevSourcePin>;
  return typeof metadataCommit === "string" &&
    shaPattern.test(metadataCommit) &&
    typeof sourceCommit === "string" &&
    shaPattern.test(sourceCommit)
    ? { metadataCommit, sourceCommit }
    : null;
}

export type ForkDevQualification = {
  sourceCommit: string;
  sourceVersion: string;
  version: string;
  runNumber: number;
  workflowRunId: number;
  archiveSha256: string;
};

export function parseForkDevQualification(value: unknown): ForkDevQualification {
  if (typeof value !== "object" || value === null) {
    throw new Error("Invalid fork Dev qualification");
  }
  const record = value as Partial<ForkDevQualification>;
  const { sourceCommit, sourceVersion, version, runNumber, workflowRunId, archiveSha256 } = record;
  if (
    typeof sourceCommit !== "string" ||
    !shaPattern.test(sourceCommit) ||
    typeof sourceVersion !== "string" ||
    typeof runNumber !== "number" ||
    !Number.isSafeInteger(runNumber) ||
    runNumber < 1 ||
    typeof workflowRunId !== "number" ||
    !Number.isSafeInteger(workflowRunId) ||
    workflowRunId < 1 ||
    typeof archiveSha256 !== "string" ||
    !digestPattern.test(archiveSha256) ||
    typeof version !== "string" ||
    (version !== formatForkVersion(sourceVersion, runNumber) &&
      version !== formatForkVersion(sourceVersion, runNumber, { legacyBridge: true }))
  ) {
    throw new Error("Invalid fork Dev qualification");
  }
  return { sourceCommit, sourceVersion, version, runNumber, workflowRunId, archiveSha256 };
}

export async function readForkDevQualification(
  signal?: AbortSignal,
  pin?: ForkDevSourcePin,
): Promise<ForkDevQualification & { metadataCommit: string }> {
  const requested = pin ? parseForkDevSourcePin(pin) : null;
  if (pin && !requested) {
    throw new Error("Invalid fork Dev source pin");
  }
  const base = `https://api.github.com/repos/${FORK_REPOSITORY}`;
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const read = async (suffix: string): Promise<unknown> => {
    const response = await fetch(base + suffix, { signal: combined, redirect: "error" });
    if (!response.ok) {
      throw new Error(`Fork Dev qualification unavailable (HTTP ${response.status})`);
    }
    return response.json();
  };
  const ref = (await read(`/git/ref/heads/${FORK_DEV_METADATA_REF}`)) as {
    ref?: string;
    object?: { type?: string; sha?: string };
  };
  if (
    ref?.ref !== `refs/heads/${FORK_DEV_METADATA_REF}` ||
    ref.object?.type !== "commit" ||
    typeof ref.object.sha !== "string" ||
    !shaPattern.test(ref.object.sha)
  ) {
    throw new Error("Invalid fork Dev qualification ref");
  }
  const metadataCommit = requested?.metadataCommit ?? ref.object.sha;
  if (metadataCommit !== ref.object.sha) {
    const comparison = (await read(
      `/compare/${metadataCommit}...${ref.object.sha}?per_page=1`,
    )) as {
      status?: string;
      merge_base_commit?: { sha?: string };
    };
    if (comparison?.status !== "ahead" || comparison.merge_base_commit?.sha !== metadataCommit) {
      throw new Error("Fork Dev qualification pin is not in the native qualification history");
    }
  }
  const commit = (await read(`/git/commits/${metadataCommit}`)) as {
    sha?: string;
    message?: string;
  };
  if (commit?.sha !== metadataCommit || typeof commit.message !== "string") {
    throw new Error("Invalid fork Dev qualification commit");
  }
  const qualification = parseForkDevQualification(JSON.parse(commit.message));
  if (requested && qualification.sourceCommit !== requested.sourceCommit) {
    throw new Error("Fork Dev qualification pin does not match its source commit");
  }
  return { ...qualification, metadataCommit };
}
