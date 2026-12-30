import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as tar from "tar/raw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { formatForkVersion } from "../infra/fork-version.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import {
  assertInstalledNodeDevSource,
  prepareNodeDevSourcePackage,
} from "./auto-update-dev-source.js";
import { prepareNodeRuntimeUpdate } from "./auto-update-install.js";

const mocks = vi.hoisted(() => ({
  ensureGitCheckout: vi.fn(),
  resolveTarget: vi.fn(),
  prepareGit: vi.fn(),
  withInstallWorkspace: vi.fn(),
  usesForkFeed: vi.fn(() => false),
}));

vi.mock("../cli/update-cli/shared.js", () => ({ ensureGitCheckout: mocks.ensureGitCheckout }));
vi.mock("../update/target.js", () => ({ resolveTarget: mocks.resolveTarget }));
vi.mock("../update/prepare-git.js", () => ({ prepareGit: mocks.prepareGit }));
// This state-preservation fixture uses its existing explicit temporary workspace;
// the native install workspace ownership/cleanup has separate regression coverage.
vi.mock("../infra/install-source-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-source-utils.js")>()),
  withInstallWorkspace: mocks.withInstallWorkspace,
}));
vi.mock("../infra/fork-release.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/fork-release.js")>()),
  usesForkFeed: mocks.usesForkFeed,
}));

const version = formatForkVersion("2026.12.24-beta.3", 7);
const pin = { metadataCommit: "a".repeat(40), sourceCommit: "b".repeat(40) };
const schemaVersions = {
  state: OPENCLAW_STATE_SCHEMA_VERSION,
  agent: OPENCLAW_AGENT_SCHEMA_VERSION,
};

describe("node Dev source package preparation", () => {
  const temporary = useAutoCleanupTempDirTracker(afterEach);
  let workspace: string;
  let archivePath: string;

  async function writeArchive(
    manifest: Record<string, unknown> = {},
    buildInfo: Record<string, unknown> = {},
  ) {
    const input = temporary.make("dev-source-archive-");
    await fs.mkdir(path.join(input, "package", "dist"), { recursive: true });
    await fs.writeFile(
      path.join(input, "package", "package.json"),
      JSON.stringify({ name: "openclaw", version, openclaw: { schemaVersions }, ...manifest }),
    );
    await fs.writeFile(
      path.join(input, "package", "dist", "build-info.json"),
      JSON.stringify({
        version,
        commit: pin.sourceCommit,
        forkDevQualification: pin.metadataCommit,
        ...buildInfo,
      }),
    );
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await tar.c({ cwd: input, file: archivePath, gzip: true }, ["package"]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usesForkFeed.mockReturnValue(false);
    workspace = temporary.make("dev-source-workspace-");
    mocks.withInstallWorkspace.mockImplementation(async (_prefix, callback) => callback(workspace));
    archivePath = path.join(workspace, "staging", "openclaw.tgz");
    mocks.ensureGitCheckout.mockResolvedValue({
      checkoutDir: path.join(workspace, "source"),
      step: null,
    });
    mocks.resolveTarget.mockImplementation(async () => ({
      kind: "git",
      checkout: path.join(workspace, "source"),
      sha: pin.sourceCommit,
      version,
      forkDevVersion: version,
      engines: { node: ">=22" },
    }));
    mocks.prepareGit.mockImplementation(async () => ({
      ok: true,
      releaseRoot: path.join(workspace, "staging", "openclaw"),
      version,
      archivePath,
    }));
  });

  const prepare = (overrides: Partial<Parameters<typeof prepareNodeDevSourcePackage>[0]> = {}) =>
    prepareNodeDevSourcePackage({ workspace, pin, targetVersion: version, ...overrides });

  it("passes the exact pin through the native boundaries and returns the verified local package", async () => {
    await writeArchive();
    const result = await prepare();

    expect(mocks.ensureGitCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ forkDev: true, dir: path.join(workspace, "source") }),
    );
    expect(mocks.resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "git",
        channel: "dev",
        sha: pin.sourceCommit,
        forkDevSource: pin,
      }),
    );
    expect(mocks.prepareGit).toHaveBeenCalledWith(
      expect.objectContaining({
        sha: pin.sourceCommit,
        staging: path.join(workspace, "staging"),
        node: process.execPath,
        nodeEngine: ">=22",
        forkDevVersion: version,
        forkDevQualification: pin.metadataCommit,
        buildPackage: true,
      }),
    );
    expect(result).toMatchObject({
      archivePath,
      spec: `file:${archivePath}`,
      manifest: { name: "openclaw", version },
      integrity: `sha512-${createHash("sha512")
        .update(await fs.readFile(archivePath))
        .digest("base64")}`,
    });
  });

  it.each([
    ["short source commit", { pin: { ...pin, sourceCommit: "b".repeat(39) } }],
    ["non-fork target version", { targetVersion: "2026.12.24" }],
  ])("rejects a %s before touching Git", async (_name, overrides) => {
    await expect(prepare(overrides)).rejects.toThrow("Invalid fork Dev source pin");
    expect(mocks.ensureGitCheckout).not.toHaveBeenCalled();
  });

  it("rejects a failed clone step and a mismatched target before building", async () => {
    mocks.ensureGitCheckout.mockResolvedValueOnce({
      checkoutDir: workspace,
      step: { exitCode: 128, stderrTail: "clone failed", termination: "exit" },
    });
    await expect(prepare()).rejects.toThrow("clone failed");
    expect(mocks.resolveTarget).not.toHaveBeenCalled();

    mocks.resolveTarget.mockResolvedValueOnce({
      kind: "git",
      checkout: workspace,
      sha: "c".repeat(40),
      version,
      forkDevVersion: version,
    });
    await expect(prepare()).rejects.toThrow("does not match the requested update");
    expect(mocks.prepareGit).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong archive path", () => ({ archivePath: path.join(workspace, "other.tgz") })],
    ["wrong built version", () => ({ version: "2026.12.24-omw.1" })],
  ])("rejects a native build result with a %s", async (_name, patch) => {
    await writeArchive();
    mocks.prepareGit.mockImplementationOnce(async () => ({
      ok: true,
      releaseRoot: workspace,
      version,
      archivePath,
      ...patch(),
    }));
    await expect(prepare()).rejects.toThrow("expected package archive");
  });

  it.each([
    ["package version", { manifest: { version: "2026.12.24-omw.1" } }, "identity mismatch"],
    ["source commit", { buildInfo: { commit: "c".repeat(40) } }, "build info"],
    ["metadata commit", { buildInfo: { forkDevQualification: "c".repeat(40) } }, "build info"],
    ["missing metadata commit", { buildInfo: { forkDevQualification: undefined } }, "build info"],
    [
      "schema versions",
      { manifest: { openclaw: { schemaVersions: { state: 0, agent: 0 } } } },
      "schema",
    ],
  ])("rejects an archive with a mismatched %s", async (_name, archive, message) => {
    await writeArchive(
      (archive as { manifest?: Record<string, unknown> }).manifest,
      (archive as { buildInfo?: Record<string, unknown> }).buildInfo,
    );
    await expect(prepare()).rejects.toThrow(message);
  });

  it("stops between native stages when cancelled", async () => {
    const controller = new AbortController();
    mocks.resolveTarget.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled"));
      return {
        kind: "git",
        checkout: workspace,
        sha: pin.sourceCommit,
        version,
        forkDevVersion: version,
      };
    });
    await expect(prepare({ signal: controller.signal })).rejects.toThrow("cancelled");
    expect(mocks.prepareGit).not.toHaveBeenCalled();
  });

  it("refuses a Dev source on a node that does not use the fork feed, leaving state untouched", async () => {
    const stateDir = temporary.make("dev-source-state-");
    await expect(
      prepareNodeRuntimeUpdate({ targetVersion: version, stateDir, devSource: pin }),
    ).rejects.toThrow("Dev source updates require an OMW fork node");
    expect(mocks.ensureGitCheckout).not.toHaveBeenCalled();
    await expect(fs.readdir(stateDir)).resolves.toEqual([]);
  });

  it("leaves the existing node state intact when the qualified fork target mismatches", async () => {
    mocks.usesForkFeed.mockReturnValue(true);
    const stateDir = temporary.make("dev-source-state-");
    const oldRuntime = path.join(stateDir, "node-runtime");
    const selector = path.join(oldRuntime, "existing-runtime");
    await fs.mkdir(oldRuntime);
    await fs.writeFile(selector, "previous candidate");
    mocks.resolveTarget.mockResolvedValueOnce({
      kind: "git",
      checkout: workspace,
      sha: pin.sourceCommit,
      version: "2026.12.24-omw.1",
      forkDevVersion: "2026.12.24-omw.1",
    });
    await expect(
      prepareNodeRuntimeUpdate({ targetVersion: version, stateDir, devSource: pin }),
    ).rejects.toThrow("does not match the requested update");
    expect(mocks.withInstallWorkspace).toHaveBeenCalledOnce();
    expect(mocks.resolveTarget).toHaveBeenCalledOnce();
    expect(mocks.prepareGit).not.toHaveBeenCalled();
    await expect(fs.readdir(oldRuntime)).resolves.toEqual(["existing-runtime"]);
    await expect(fs.readFile(selector, "utf8")).resolves.toBe("previous candidate");
  });

  it("requires the exact installed Dev build info, including retained candidate identity", async () => {
    const packageRoot = temporary.make("dev-source-installed-");
    const dist = path.join(packageRoot, "dist");
    await fs.mkdir(dist);
    const info = path.join(dist, "build-info.json");
    const exact = { version, commit: pin.sourceCommit, forkDevQualification: pin.metadataCommit };
    await fs.writeFile(info, JSON.stringify(exact));
    await expect(assertInstalledNodeDevSource(packageRoot, pin, version)).resolves.toBeUndefined();
    await fs.writeFile(info, JSON.stringify({ ...exact, forkDevQualification: "c".repeat(40) }));
    await expect(assertInstalledNodeDevSource(packageRoot, pin, version)).rejects.toThrow(
      "build info",
    );
  });
});
