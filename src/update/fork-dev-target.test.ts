import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { FORK_GIT_SOURCE } from "../infra/fork-release.js";
import { checkUpdateStatus, resolveNpmChannelTag } from "../infra/update-check.js";
import { resolveDevGitUpdate } from "../infra/update-startup-refresh.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);
const advertiseForkOrigin = vi.hoisted(() => ({ enabled: true }));
vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  VERSION: "2026.12.24-omw.33",
}));
vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: async (...args: Parameters<typeof actual.runCommandWithTimeout>) => {
      const result = await actual.runCommandWithTimeout(...args);
      // The only network substitute is the public origin URL: the real Git operations
      // run against a disposable local repository instead of GitHub.
      return advertiseForkOrigin.enabled && args[0].slice(-3).join(" ") === "remote get-url origin"
        ? { ...result, stdout: FORK_GIT_SOURCE + "\n" }
        : result;
    },
  };
});
vi.mock("../infra/git-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/git-exec.js")>();
  return {
    ...actual,
    executeGitCommand: async (...args: Parameters<typeof actual.executeGitCommand>) => {
      const result = await actual.executeGitCommand(...args);
      return advertiseForkOrigin.enabled && args[1].join(" ") === "remote get-url origin"
        ? { ...result, stdout: FORK_GIT_SOURCE + "\n" }
        : result;
    },
  };
});
const sourceVersion = "2026.12.24-beta.3";
const version = sourceVersion + ".omw.34";
const pointer = "a".repeat(40);
function mockQualification(sourceCommit: string, overrides: Record<string, unknown> = {}) {
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("/ref/heads/omw/dev-qualified")
        ? { ref: "refs/heads/omw/dev-qualified", object: { type: "commit", sha: pointer } }
        : {
            sha: pointer,
            message: JSON.stringify({
              sourceCommit,
              sourceVersion,
              version,
              runNumber: 34,
              workflowRunId: 1234,
              archiveSha256: "c".repeat(64),
              ...overrides,
            }),
          },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => {
  vi.unstubAllGlobals();
  advertiseForkOrigin.enabled = true;
});

async function sourceFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-qualified-dev-"));
  const repo = path.join(root, "source");
  await fs.mkdir(repo);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args])).stdout.trim();
  await git(repo, "init", "-q", "-b", "omw/develop");
  await git(repo, "config", "user.name", "OpenClaw test");
  await git(repo, "config", "user.email", "test@example.invalid");
  await fs.writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "openclaw",
      version: sourceVersion,
      engines: { node: ">=24" },
      openclaw: { schemaVersions: { state: 43, agent: 50 } },
    }),
  );
  await git(repo, "add", "package.json");
  await git(repo, "commit", "-qm", "installed");
  const installed = await git(repo, "rev-parse", "HEAD");
  await git(repo, "commit", "--allow-empty", "-qm", "qualified");
  const qualified = await git(repo, "rev-parse", "HEAD");
  await git(repo, "commit", "--allow-empty", "-qm", "not qualified");
  const unqualified = await git(repo, "rev-parse", "HEAD");
  const checkout = path.join(root, "checkout");
  await exec("git", ["clone", "-q", "--branch", "omw/develop", repo, checkout]);
  await git(repo, "checkout", "-qb", "unrelated", qualified);
  await git(repo, "commit", "--allow-empty", "-qm", "not canonical");
  const unrelated = await git(repo, "rev-parse", "HEAD");
  return { root, checkout, installed, qualified, unqualified, unrelated, git };
}

it("discovers and selects exact qualified source instead of the newer unqualified branch tip", async () => {
  const f = await sourceFixture();
  try {
    const fetch = mockQualification(f.qualified);
    const runCommand = vi.fn();
    await expect(resolveNpmChannelTag({ channel: "dev", runCommand })).resolves.toMatchObject({
      version,
    });
    expect(runCommand).not.toHaveBeenCalled();
    const head = await f.git(f.checkout, "rev-parse", "HEAD");
    expect(head).toBe(f.unqualified);
    for (const sha of [undefined, f.qualified]) {
      await expect(
        resolveTarget({ kind: "git", channel: "dev", checkout: f.checkout, sha }),
      ).resolves.toMatchObject({
        kind: "git",
        version,
        forkDevVersion: version,
        forkDevQualification: pointer,
        sha: f.qualified,
        engines: { node: ">=24" },
        schemaVersions: { state: 43, agent: 50 },
      });
    }
    expect(await f.git(f.checkout, "rev-parse", "HEAD")).toBe(head);
    expect(fetch).toHaveBeenCalledTimes(6);
    await expect(
      resolveTarget({ kind: "git", channel: "dev", checkout: f.checkout, sha: f.unqualified }),
    ).rejects.toThrow("latest qualified");
  } finally {
    await fs.rm(f.root, { recursive: true, force: true });
  }
}, 30_000);

it("refuses a noncanonical source or a substituted source manifest", async () => {
  const f = await sourceFixture();
  try {
    mockQualification(f.unrelated);
    await expect(
      resolveTarget({ kind: "git", channel: "dev", checkout: f.checkout }),
    ).rejects.toThrow("merge-base");
    mockQualification(f.qualified, {
      sourceVersion: "2026.12.24-beta.4",
      version: "2026.12.24-beta.4.omw.34",
    });
    await expect(
      resolveTarget({ kind: "git", channel: "dev", checkout: f.checkout }),
    ).rejects.toThrow("source version");
    mockQualification(f.qualified);
    advertiseForkOrigin.enabled = false;
    await expect(
      resolveTarget({ kind: "git", channel: "dev", checkout: f.checkout }),
    ).rejects.toThrow("OMW fork checkout");
  } finally {
    await fs.rm(f.root, { recursive: true, force: true });
  }
}, 30_000);

it("native Dev discovery compares the running source against the qualified revision, not the newer raw tip", async () => {
  const f = await sourceFixture();
  try {
    mockQualification(f.qualified);
    await f.git(f.checkout, "checkout", "--detach", f.installed);
    const status = await checkUpdateStatus({
      root: f.checkout,
      fetchGit: true,
      includeRegistry: false,
      timeoutMs: 15_000,
      useDetachedDevUpstream: true,
    });
    expect(status.git).toMatchObject({
      sha: f.installed,
      upstreamSha: f.qualified,
      qualifiedVersion: version,
      ahead: 0,
      behind: 1,
      fetchOk: true,
    });
    await expect(resolveDevGitUpdate(status, new AbortController().signal)).resolves.toMatchObject({
      target: { kind: "git", upstreamSha: f.qualified, commitsBehind: 1 },
      available: { latestVersion: version, currentSha: f.installed },
    });
    mockQualification(f.unrelated);
    const unavailable = await checkUpdateStatus({
      root: f.checkout,
      fetchGit: true,
      includeRegistry: false,
      timeoutMs: 15_000,
      useDetachedDevUpstream: true,
    });
    expect(unavailable.git?.upstreamSha).toBeNull();
    await expect(
      resolveDevGitUpdate(unavailable, new AbortController().signal),
    ).resolves.toBeNull();
  } finally {
    await fs.rm(f.root, { recursive: true, force: true });
  }
}, 30_000);

it("resolves the exact older admitted Dev source with a historical metadata pin", async () => {
  const f = await sourceFixture();
  try {
    const head = "d".repeat(40);
    const pin = { metadataCommit: pointer, sourceCommit: f.qualified };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url.endsWith("/ref/heads/omw/dev-qualified")
            ? { ref: "refs/heads/omw/dev-qualified", object: { type: "commit", sha: head } }
            : url.includes("/compare/")
              ? { status: "ahead", merge_base_commit: { sha: pointer } }
              : {
                  sha: pointer,
                  message: JSON.stringify({
                    sourceCommit: f.qualified,
                    sourceVersion,
                    version,
                    runNumber: 34,
                    workflowRunId: 1234,
                    archiveSha256: "c".repeat(64),
                  }),
                },
        ),
      ),
    );
    await expect(
      resolveTarget({
        kind: "git",
        channel: "dev",
        checkout: f.checkout,
        sha: f.qualified,
        forkDevSource: pin,
      }),
    ).resolves.toMatchObject({ sha: f.qualified, version, forkDevQualification: pointer });
    await expect(
      resolveTarget({
        kind: "git",
        channel: "dev",
        checkout: f.checkout,
        sha: f.unqualified,
        forkDevSource: pin,
      }),
    ).rejects.toThrow("latest qualified");
  } finally {
    await fs.rm(f.root, { recursive: true, force: true });
  }
}, 30_000);
