import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { VERSION } from "../version.js";

export function isForkVersion(value: string): boolean {
  return /^\d{4}\.\d+\.\d+-omw\.[1-9]\d*$/u.test(value);
}

export function usesForkFeed(): boolean {
  return isForkVersion(VERSION);
}

export async function forkRelease(version?: string, signal?: AbortSignal) {
  if (version && !isForkVersion(version)) {
    throw new Error("Invalid fork release version");
  }
  const repo = "bi0shacker001/openclaw";
  const selector = version ? "tags/v" + version : "latest";
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/${selector}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Fork release lookup failed (HTTP ${response.status})`);
  }
  const release = (await response.json()) as {
    tag_name: string;
    draft: boolean;
    prerelease: boolean;
    assets: { name: string; browser_download_url: string; digest: string }[];
  };
  const selected = release.tag_name.slice(1);
  const url = `https://github.com/${repo}/releases/download/v${selected}/openclaw.tgz`;
  const asset = release.assets.find((a) => a.name === "openclaw.tgz");
  if (
    release.draft ||
    release.prerelease ||
    !isForkVersion(selected) ||
    release.tag_name !== "v" + selected ||
    (version && selected !== version) ||
    asset?.browser_download_url !== url ||
    !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)
  ) {
    throw new Error("Invalid fork release or missing package checksum");
  }
  return { version: selected, url, digest: asset.digest };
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
) {
  const release = await forkRelease(version, signal);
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
