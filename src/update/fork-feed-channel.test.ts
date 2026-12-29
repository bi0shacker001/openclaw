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
const version = "2026.12.24-omw.25";
const feed = "https://api.github.com/repos/bi0shacker001/openclaw/releases/";
const asset = `https://github.com/bi0shacker001/openclaw/releases/download/v${version}/openclaw.tgz`;
function mockRelease(digest = "a".repeat(64)) {
  const fetch = vi.fn(async () =>
    Response.json({
      tag_name: `v${version}`,
      draft: false,
      prerelease: false,
      assets: [{ name: "openclaw.tgz", browser_download_url: asset, digest: `sha256:${digest}` }],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => {
  vi.unstubAllGlobals();
  packNpmSpecToArchive.mockReset();
});

it.each(["stable", "beta"] as const)(
  "discovers the same fork release from the native %s channel",
  async (channel) => {
    const fetch = mockRelease();
    const runCommand = vi.fn();
    await expect(resolveNpmChannelTag({ channel, runCommand })).resolves.toMatchObject({ version });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(feed + "latest", expect.anything());
    expect(runCommand).not.toHaveBeenCalled();
  },
);

it.each([
  { channel: "stable", tag: undefined },
  { channel: "stable", tag: "latest" },
  { channel: "beta", tag: undefined },
  { channel: "beta", tag: "beta" },
  { channel: "beta", tag: version },
] as const)("qualifies the actual fork package for $channel / $tag", async ({ channel, tag }) => {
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
      spec: asset,
      version,
      archivePath,
      schemaVersions: { state: 43, agent: 50 },
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      feed + (tag === version ? `tags/v${version}` : "latest"),
      expect.anything(),
    );
    expect(packNpmSpecToArchive).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ spec: asset }),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
