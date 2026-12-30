import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { VERSION } from "../version.js";
import { isForkVersion, parseForkVersion } from "./fork-version.js";
import { compareOpenClawReleaseVersions } from "./semver.js";

export { isForkVersion };

export function usesForkFeed(): boolean {
  return isForkVersion(VERSION);
}

export const FORK_REPOSITORY = "bi0shacker001/openclaw";
export const FORK_GIT_SOURCE = `https://github.com/${FORK_REPOSITORY}.git`;
export const FORK_DEV_BRANCH = "omw/develop";
export type ForkPackageChannel = "stable" | "beta";

type ForkReleaseRecord = {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  body?: string | null;
  target_commitish?: string;
  assets: { name: string; browser_download_url: string; digest: string }[];
};

function isNodeCompatibilityCarrier(release: ForkReleaseRecord): boolean {
  return (
    typeof release?.body === "string" &&
    release.body.includes("OMW node supervisor compatibility carrier")
  );
}

function betaForkVersion(tag: string): boolean {
  return (
    tag.startsWith("v") && (parseForkVersion(tag.slice(1))?.upstream?.includes("-beta.") ?? false)
  );
}

async function readForkReleaseFeed(selector: string, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(
    `https://api.github.com/repos/${FORK_REPOSITORY}/releases${selector}`,
    {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    },
  );
  if (!response.ok) {
    throw new Error(`Fork release lookup failed (HTTP ${response.status})`);
  }
  return response.json();
}

function validateForkRelease(
  release: ForkReleaseRecord,
  channel: ForkPackageChannel,
  version?: string,
) {
  const selected = release?.tag_name?.slice(1);
  const parsed = selected ? parseForkVersion(selected) : null;
  const url = `https://github.com/${FORK_REPOSITORY}/releases/download/v${selected}/openclaw.tgz`;
  const asset = release?.assets?.find((a) => a.name === "openclaw.tgz");
  // A promoted beta is also a qualified beta. Stable only accepts the regular Latest release
  // or an explicitly selected regular release. Existing legacy regular releases remain usable
  // as the compatibility bridge, but must not be mistaken for an upstream stable source.
  const isModernBeta = parsed?.upstream?.includes("-beta.") ?? false;
  const channelMatch =
    channel === "stable"
      ? release?.prerelease === false
      : isModernBeta || (parsed?.legacy && release?.prerelease === false);
  if (
    release?.draft !== false ||
    (!version && isNodeCompatibilityCarrier(release)) ||
    !channelMatch ||
    !parsed ||
    release.tag_name !== "v" + selected ||
    (version && selected !== version) ||
    asset?.browser_download_url !== url ||
    !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)
  ) {
    throw new Error("Invalid fork release or missing package checksum");
  }
  return { version: parsed.version, url, digest: asset.digest };
}

export async function forkRelease(
  version?: string,
  signal?: AbortSignal,
  channel: ForkPackageChannel = "stable",
) {
  if (version && !isForkVersion(version)) {
    throw new Error("Invalid fork release version");
  }
  if (version || channel === "stable") {
    const selector = version ? "/tags/v" + version : "/latest";
    return validateForkRelease(
      (await readForkReleaseFeed(selector, signal)) as ForkReleaseRecord,
      channel,
      version,
    );
  }
  const records = await readForkReleaseFeed("?per_page=100", signal);
  if (!Array.isArray(records)) {
    throw new Error("Invalid fork Beta release feed");
  }
  const beta = (records as ForkReleaseRecord[])
    .filter(
      (release) =>
        release?.draft === false &&
        typeof release.tag_name === "string" &&
        betaForkVersion(release.tag_name),
    )
    .sort(
      (left, right) =>
        compareOpenClawReleaseVersions(right.tag_name.slice(1), left.tag_name.slice(1)) ?? 0,
    )[0];
  if (beta) {
    return validateForkRelease(beta, channel);
  }
  // One transition path: before the first full beta-named release, keep the old compatible
  // regular fork release available to the Beta channel. Never query the stock registry.
  const bridge = (await readForkReleaseFeed("/latest", signal)) as ForkReleaseRecord;
  return validateForkRelease(bridge, channel);
}

/** The one regular legacy release that installed the modern-name updater. */
export async function readForkCompatibilityBridge(signal?: AbortSignal) {
  // Prefer the legacy-layout node supervisor carrier when available. The
  // original updater-only bridge remains a fallback before it is published.
  // Neither is a normal channel lookup.
  let originalBridge: ForkReleaseRecord | undefined;
  for (let page = 1; ; page++) {
    signal?.throwIfAborted();
    const records = await readForkReleaseFeed(`?per_page=100&page=${page}`, signal);
    if (!Array.isArray(records)) {
      throw new Error("Invalid fork compatibility bridge feed");
    }
    const bridges = (records as ForkReleaseRecord[]).filter(
      (record) =>
        record?.draft === false &&
        record.prerelease === false &&
        typeof record.tag_name === "string" &&
        parseForkVersion(record.tag_name.slice(1))?.legacy === true &&
        typeof record.body === "string" &&
        record.body.includes("OMW updater compatibility bridge"),
    );
    const carrier = bridges.find(isNodeCompatibilityCarrier);
    if (carrier) {
      return validateForkRelease(carrier, "stable", carrier.tag_name.slice(1)).version;
    }
    originalBridge ??= bridges[0];
    if (records.length < 100) {
      if (originalBridge) {
        return validateForkRelease(originalBridge, "stable", originalBridge.tag_name.slice(1))
          .version;
      }
      throw new Error("The OMW updater compatibility bridge is unavailable.");
    }
  }
}

export async function verifyForkArchive(file: string, digest: string) {
  const check = createHash("sha256");
  const integrity = createHash("sha512");
  for await (const chunk of createReadStream(file)) {
    check.update(chunk);
    integrity.update(chunk);
  }
  if ("sha256:" + check.digest("hex") !== digest) {
    throw new Error("Fork package checksum mismatch");
  }
  return "sha512-" + integrity.digest("base64");
}

export async function downloadForkPackage(
  cwd: string,
  version: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
  channel: ForkPackageChannel = "stable",
) {
  const release = await forkRelease(version, signal, channel);
  const { packNpmSpecToArchive } = await import("./install-source-utils.js");
  const packed = await packNpmSpecToArchive({ spec: release.url, cwd, timeoutMs, signal });
  if (!packed.ok) {
    throw new Error(packed.error);
  }
  const integrity = await verifyForkArchive(packed.archivePath, release.digest);
  const { readArchiveEntry } = await import("./archive.js");
  const raw = await readArchiveEntry(packed.archivePath, "package/package.json", {
    maxBytes: 1 << 20,
  });
  const manifest = JSON.parse(raw.toString("utf8")) as {
    name: string;
    version: string;
    engines?: { node?: string };
    openclaw?: Record<string, unknown>;
  };
  if (manifest.name !== "openclaw" || manifest.version !== release.version) {
    throw new Error("Fork package identity mismatch");
  }
  return { manifest, integrity, archivePath: packed.archivePath, spec: release.url };
}
