import { afterEach, expect, it, vi } from "vitest";
import {
  forkRelease,
  isForkVersion,
  readForkCompatibilityBridge,
  verifyForkArchive,
} from "./fork-release.js";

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

it("finds the actual marked regular legacy bridge even when a modern release is newer", async () => {
  const bridge = "2026.12.24-omw.33";
  const record = (tag: string, draft: boolean, body: string) => ({
    tag_name: "v" + tag,
    draft,
    prerelease: false,
    body,
    assets: [
      {
        name: "openclaw.tgz",
        browser_download_url:
          "https://github.com/bi0shacker001/openclaw/releases/download/v" + tag + "/openclaw.tgz",
        digest: "sha256:" + "a".repeat(64),
      },
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json([
        record("2026.12.24-beta.3.omw.34", false, ""),
        record("2026.12.24-omw.35", true, "OMW updater compatibility bridge."),
        record(bridge, false, "OMW updater compatibility bridge."),
      ]),
    ),
  );
  await expect(readForkCompatibilityBridge()).resolves.toBe(bridge);
});

it("finds the original compatibility bridge after many newer releases", async () => {
  const bridge = "2026.12.24-omw.33";
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("page=1")
        ? Array.from({ length: 100 }, (_, i) => ({
            tag_name: `v2026.12.24-beta.3.omw.${i + 34}`,
            draft: false,
            prerelease: true,
            body: "",
          }))
        : [
            {
              tag_name: "v" + bridge,
              draft: false,
              prerelease: false,
              body: "OMW updater compatibility bridge.",
              assets: [
                {
                  name: "openclaw.tgz",
                  browser_download_url:
                    "https://github.com/bi0shacker001/openclaw/releases/download/v" +
                    bridge +
                    "/openclaw.tgz",
                  digest: "sha256:" + "a".repeat(64),
                },
              ],
            },
          ],
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(readForkCompatibilityBridge()).resolves.toBe(bridge);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/bi0shacker001/openclaw/releases?per_page=100&page=1",
    "https://api.github.com/repos/bi0shacker001/openclaw/releases?per_page=100&page=2",
  ]);
});

it("selects the newer marked carrier only for explicit old-node bridge lookup, not ordinary channels", async () => {
  const carrier = "2026.12.24-omw.40";
  const normalBeta = "2026.12.24-beta.3.omw.41";
  const stable = "2026.12.24-omw.34";
  const record = (tag: string, prerelease: boolean, body: string) => ({
    tag_name: "v" + tag,
    draft: false,
    prerelease,
    body,
    assets: [
      {
        name: "openclaw.tgz",
        browser_download_url:
          "https://github.com/bi0shacker001/openclaw/releases/download/v" + tag + "/openclaw.tgz",
        digest: "sha256:" + "a".repeat(64),
      },
    ],
  });
  const old = record(stable, false, "OMW updater compatibility bridge");
  const newCarrier = record(
    carrier,
    false,
    "OMW node supervisor compatibility carrier. OMW updater compatibility bridge.",
  );
  const beta = record(normalBeta, true, "");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/latest")
          ? old
          : url.endsWith("tags/v" + carrier)
            ? newCarrier
            : [old, beta, newCarrier],
      ),
    ),
  );
  await expect(readForkCompatibilityBridge()).resolves.toBe(carrier);
  await expect(forkRelease()).resolves.toMatchObject({ version: stable });
  await expect(forkRelease(undefined, undefined, "beta")).resolves.toMatchObject({
    version: normalBeta,
  });
  await expect(forkRelease(carrier)).resolves.toMatchObject({ version: carrier });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(newCarrier)),
  );
  await expect(forkRelease()).rejects.toThrow("Invalid fork release");
});
