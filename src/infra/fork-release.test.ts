import { afterEach, expect, it, vi } from "vitest";
import { forkRelease, isForkVersion, verifyForkArchive } from "./fork-release.js";

afterEach(() => vi.unstubAllGlobals());

const version = "2026.12.21-omw.6";
const url =
  "https://github.com/bi0shacker001/openclaw/releases/download/v" + version + "/openclaw.tgz";
function mockRelease(download = url) {
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      tag_name: "v" + version,
      draft: false,
      prerelease: false,
      assets: [
        {
          name: "openclaw.tgz",
          browser_download_url: download,
          digest: "sha256:" + "a".repeat(64),
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("pins a gateway-requested client version to its release", async () => {
  const fetch = mockRelease();
  expect(await forkRelease(version)).toMatchObject({ version, url });
  expect(fetch.mock.calls[0][0]).toMatch(/releases\/tags\/v2026\.12\.21-omw\.6$/u);
});
it("keeps upstream releases separate", () => {
  expect(isForkVersion("2026.12.21")).toBe(false);
  expect(isForkVersion("2026.12.21-beta.1")).toBe(false);
});
it("rejects a substituted version or external asset", async () => {
  mockRelease();
  await expect(forkRelease("2026.12.21-omw.5")).rejects.toThrow("Invalid fork release");
  mockRelease("https://example.org/openclaw.tgz");
  await expect(forkRelease()).rejects.toThrow("Invalid fork release");
});
it("rejects a checksum mismatch", async () => {
  await expect(verifyForkArchive(import.meta.filename, "sha256:" + "0".repeat(64))).rejects.toThrow(
    "checksum mismatch",
  );
});

it("recognizes modern and legacy fork versions", () => {
  expect(isForkVersion("2026.12.24-beta.3.omw.32")).toBe(true);
  expect(isForkVersion("2026.12.24-omw.32")).toBe(true);
  expect(isForkVersion("2026.12.24-beta.3.omw.0")).toBe(false);
});
it("pins a modern fork release to its exact feed entry", async () => {
  const modern = "2026.12.24-beta.3.omw.32";
  const modernUrl =
    "https://github.com/bi0shacker001/openclaw/releases/download/v" + modern + "/openclaw.tgz";
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      tag_name: "v" + modern,
      draft: false,
      prerelease: false,
      assets: [
        {
          name: "openclaw.tgz",
          browser_download_url: modernUrl,
          digest: "sha256:" + "b".repeat(64),
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  expect(await forkRelease(modern)).toMatchObject({ version: modern, url: modernUrl });
  expect(fetch.mock.calls[0][0]).toMatch(/releases\/tags\/v2026\.12\.24-beta\.3\.omw\.32$/u);
});
