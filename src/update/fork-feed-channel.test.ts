import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { resolveNpmChannelTag } from "../infra/update-check.js";
import { resolveTarget } from "./target.js";

vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  VERSION: "2026.12.21-omw.7",
}));
const packNpmSpecToArchive = vi.hoisted(() => vi.fn());
vi.mock("../infra/install-source-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-source-utils.js")>()),
  packNpmSpecToArchive,
}));
const stableVersion = "2026.12.24-omw.33";
const betaVersion = "2026.12.24-beta.3.omw.34";
const feed = "https://api.github.com/repos/bi0shacker001/openclaw/releases";
const asset = (version: string) =>
  `https://github.com/bi0shacker001/openclaw/releases/download/v${version}/openclaw.tgz`;
function record(version: string, prerelease: boolean, digest: string) {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease,
    assets: [
      { name: "openclaw.tgz", browser_download_url: asset(version), digest: `sha256:${digest}` },
    ],
  };
}
function mockRelease(digest = "a".repeat(64), includeBeta = true) {
  const stable = record(stableVersion, false, digest);
  const beta = record(betaVersion, true, digest);
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("?per_page=100")
        ? includeBeta
          ? [stable, beta]
          : [stable]
        : url.endsWith(`/tags/v${betaVersion}`)
          ? beta
          : stable,
    ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => {
  vi.unstubAllGlobals();
  packNpmSpecToArchive.mockReset();
});

it.each([
  { channel: "stable", version: stableVersion, selector: "/latest" },
  { channel: "beta", version: betaVersion, selector: "?per_page=100" },
] as const)("discovers the native fork $channel feed", async ({ channel, version, selector }) => {
  const fetch = mockRelease();
  const runCommand = vi.fn();
  await expect(resolveNpmChannelTag({ channel, runCommand })).resolves.toMatchObject({ version });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(feed + selector, expect.anything());
  expect(runCommand).not.toHaveBeenCalled();
});

it("uses the existing legacy fork as a transition before the first full beta", async () => {
  const fetch = mockRelease(undefined, false);
  const runCommand = vi.fn();
  await expect(resolveNpmChannelTag({ channel: "beta", runCommand })).resolves.toMatchObject({
    version: stableVersion,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(runCommand).not.toHaveBeenCalled();
});

it.each([
  { channel: "stable", tag: undefined },
  { channel: "stable", tag: "latest" },
  { channel: "beta", tag: undefined },
  { channel: "beta", tag: "beta" },
  { channel: "beta", tag: betaVersion },
] as const)("qualifies the actual fork package for $channel / $tag", async ({ channel, tag }) => {
  const version = channel === "beta" ? betaVersion : stableVersion;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fork-feed-"));
  try {
    await fs.mkdir(path.join(root, "package"));
    await fs.writeFile(
      path.join(root, "package", "package.json"),
      JSON.stringify({
        name: "openclaw",
        version,
        engines: { node: ">=24" },
        openclaw: { schemaVersions: { state: 43, agent: 50 } },
      }),
    );
    const archivePath = path.join(root, "openclaw.tgz");
    await promisify(execFile)("tar", ["-czf", archivePath, "-C", root, "package"]);
    const fetch = mockRelease(
      createHash("sha256")
        .update(await fs.readFile(archivePath))
        .digest("hex"),
    );
    packNpmSpecToArchive.mockResolvedValue({ ok: true, archivePath });
    await expect(
      resolveTarget({ kind: "package", channel, tag, staging: root }),
    ).resolves.toMatchObject({
      kind: "package",
      spec: asset(version),
      version,
      archivePath,
      schemaVersions: { state: 43, agent: 50 },
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      feed +
        (tag === version ? `/tags/v${version}` : channel === "beta" ? "?per_page=100" : "/latest"),
      expect.anything(),
    );
    expect(packNpmSpecToArchive).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ spec: asset(version) }),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("does not install a stock version through the fork feed", async () => {
  const fetch = mockRelease();
  await expect(
    resolveTarget({ kind: "package", channel: "beta", tag: "2026.12.24-beta.3" }),
  ).rejects.toThrow("exact fork release");
  expect(fetch).not.toHaveBeenCalled();
  expect(packNpmSpecToArchive).not.toHaveBeenCalled();
});

it("does not select an unpromoted Beta release from Stable", async () => {
  mockRelease();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fork-feed-"));
  try {
    await expect(
      resolveTarget({ kind: "package", channel: "stable", tag: betaVersion, staging: root }),
    ).rejects.toThrow("Invalid fork release");
    expect(packNpmSpecToArchive).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
