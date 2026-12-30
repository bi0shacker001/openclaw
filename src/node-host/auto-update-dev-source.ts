import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { ensureGitCheckout } from "../cli/update-cli/shared.js";
import { readArchiveEntry } from "../infra/archive.js";
import type { ForkDevSourcePin } from "../infra/fork-dev.js";
import { isForkVersion } from "../infra/fork-version.js";
import { tryReadJson } from "../infra/json-files.js";
import { isFailedUpdateStep } from "../infra/update-run-step.js";
import { AUTO_UPDATE_STEP_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import { prepareGit } from "../update/prepare-git.js";
import { resolveTarget } from "../update/target.js";
import { assertNodeRuntimeSchemaVersions } from "./auto-update-compatibility.js";

const FULL_SHA = /^[0-9a-f]{40}$/u;
const MAX_METADATA_BYTES = 1 << 20;

export type NodeDevSourcePackage = {
  manifest: {
    name: string;
    version: string;
    engines?: { node?: string };
    openclaw?: Record<string, unknown>;
  };
  integrity: string;
  archivePath: string;
  spec: string;
};

function readJsonRecord(raw: Buffer, label: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw.toString("utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Fork Dev package ${label} is not an object.`);
  }
  return value as Record<string, unknown>; // SAFETY: object shape checked above; fields are compared exactly below.
}

function assertNodeDevSourceBuildInfo(
  value: unknown,
  pin: ForkDevSourcePin,
  targetVersion: string,
): void {
  const buildInfo = asRecord(value);
  if (
    buildInfo.version !== targetVersion ||
    buildInfo.commit !== pin.sourceCommit ||
    buildInfo.forkDevQualification !== pin.metadataCommit
  ) {
    throw new Error("Fork Dev package build info does not match the qualified source.");
  }
}

export async function assertInstalledNodeDevSource(
  packageRoot: string,
  pin: ForkDevSourcePin,
  targetVersion: string,
): Promise<void> {
  assertNodeDevSourceBuildInfo(
    await tryReadJson(path.join(packageRoot, "dist", "build-info.json"), {
      maxBytes: MAX_METADATA_BYTES,
    }),
    pin,
    targetVersion,
  );
}

export async function assertInstalledNodeForkPackageSource(
  packageRoot: string,
  targetVersion: string,
): Promise<void> {
  const info = asRecord(
    await tryReadJson(path.join(packageRoot, "dist", "build-info.json"), {
      maxBytes: MAX_METADATA_BYTES,
    }),
  );
  if (
    info.version !== targetVersion ||
    typeof info.commit !== "string" ||
    !FULL_SHA.test(info.commit) ||
    info.forkDevQualification !== undefined
  ) {
    throw new Error("Fork package build info does not match the requested package source.");
  }
}

async function archiveIntegrity(archivePath: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(archivePath)) {
    hash.update(chunk);
  }
  return `sha512-${hash.digest("base64")}`;
}

export async function prepareNodeDevSourcePackage(params: {
  workspace: string;
  pin: ForkDevSourcePin;
  targetVersion: string;
  signal?: AbortSignal;
}): Promise<NodeDevSourcePackage> {
  const { pin, targetVersion, signal } = params;
  if (
    !FULL_SHA.test(pin.metadataCommit) ||
    !FULL_SHA.test(pin.sourceCommit) ||
    !isForkVersion(targetVersion)
  ) {
    throw new Error("Invalid fork Dev source pin or target version.");
  }
  const checkoutDir = path.join(params.workspace, "source");
  const staging = path.join(params.workspace, "staging");
  const expectedArchive = path.join(staging, "openclaw.tgz");

  return await withCommandProcessScope(async () => {
    signal?.throwIfAborted();
    const checkout = await ensureGitCheckout({
      dir: checkoutDir,
      timeoutMs: AUTO_UPDATE_STEP_TIMEOUT_MS,
      forkDev: true,
      assertCurrent: () => signal?.throwIfAborted(),
    });
    signal?.throwIfAborted();
    const { step } = checkout;
    if (step && (isFailedUpdateStep(step) || step.signal)) {
      throw new Error(step.stderrTail || "Fork Dev source checkout failed.");
    }

    const target = await resolveTarget({
      kind: "git",
      channel: "dev",
      checkout: checkout.checkoutDir,
      sha: pin.sourceCommit,
      forkDevSource: pin,
      timeoutMs: AUTO_UPDATE_STEP_TIMEOUT_MS,
    });
    signal?.throwIfAborted();
    if (
      target.kind !== "git" ||
      target.sha !== pin.sourceCommit ||
      target.version !== targetVersion ||
      target.forkDevVersion !== targetVersion
    ) {
      throw new Error("Qualified fork Dev source does not match the requested update.");
    }

    await fs.mkdir(staging, { recursive: true });
    const prepared = await prepareGit({
      checkout: target.checkout,
      runningRoot: target.checkout,
      sha: target.sha,
      staging,
      node: process.execPath,
      nodeEngine: target.engines?.node,
      forkDevVersion: targetVersion,
      forkDevQualification: pin.metadataCommit,
      buildPackage: true,
      timeoutMs: AUTO_UPDATE_STEP_TIMEOUT_MS,
    });
    signal?.throwIfAborted();
    if (!prepared.ok) {
      throw new Error(prepared.stderrTail);
    }
    if (prepared.version !== targetVersion || prepared.archivePath !== expectedArchive) {
      throw new Error("Fork Dev source build did not produce the expected package archive.");
    }

    const archivePath = expectedArchive;
    const manifest = readJsonRecord(
      await readArchiveEntry(archivePath, "package/package.json", { maxBytes: MAX_METADATA_BYTES }),
      "manifest",
    );
    const buildInfo = readJsonRecord(
      await readArchiveEntry(archivePath, "package/dist/build-info.json", {
        maxBytes: MAX_METADATA_BYTES,
      }),
      "build info",
    );
    signal?.throwIfAborted();
    if (manifest.name !== "openclaw" || manifest.version !== targetVersion) {
      throw new Error("Fork Dev package identity mismatch.");
    }
    assertNodeDevSourceBuildInfo(buildInfo, pin, targetVersion);
    const typed = manifest as NodeDevSourcePackage["manifest"]; // SAFETY: name and version were checked above; schema versions are validated next.
    assertNodeRuntimeSchemaVersions(parsePackageOpenClawSchemaVersions(typed));
    const integrity = await archiveIntegrity(archivePath);
    signal?.throwIfAborted();
    return { manifest: typed, integrity, archivePath, spec: `file:${archivePath}` };
  }, signal);
}
