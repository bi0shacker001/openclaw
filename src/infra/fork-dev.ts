import { FORK_REPOSITORY } from "./fork-release.js";
import { formatForkVersion } from "./fork-version.js";

export const FORK_DEV_METADATA_REF = "omw/dev-qualified";
const shaPattern = /^[0-9a-f]{40}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;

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
): Promise<ForkDevQualification> {
  const base = `https://api.github.com/repos/${FORK_REPOSITORY}/git`;
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const read = async (suffix: string): Promise<unknown> => {
    const response = await fetch(base + suffix, { signal: combined, redirect: "error" });
    if (!response.ok) {
      throw new Error(`Fork Dev qualification unavailable (HTTP ${response.status})`);
    }
    return response.json();
  };
  const ref = (await read(`/ref/heads/${FORK_DEV_METADATA_REF}`)) as {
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
  const commit = (await read(`/commits/${ref.object.sha}`)) as { sha?: string; message?: string };
  if (commit?.sha !== ref.object.sha || typeof commit.message !== "string") {
    throw new Error("Invalid fork Dev qualification commit");
  }
  return parseForkDevQualification(JSON.parse(commit.message));
}
