import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const oid = /^[0-9a-f]{40}$/u;
const versionPatterns = {
  stable: /^[1-9]\d{3}\.\d{1,2}\.\d{1,2}(?:-[1-9]\d*)?$/u,
  testing: /^[1-9]\d{3}\.\d{1,2}\.\d{1,2}-beta\.[1-9]\d*$/u,
  unstable: /^[1-9]\d{3}\.\d{1,2}\.\d{1,2}-(?:alpha|beta)\.[1-9]\d*$/u,
};

export function releaseRevision({ channel, target, upstream, version, cwd = process.cwd() }) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (!versionPatterns[channel]?.test(version) || !oid.test(target) || !oid.test(upstream)) {
    throw new Error("Invalid release channel, upstream version, or commit ID");
  }
  if (git("rev-parse", "--is-shallow-repository") !== "false") {
    throw new Error("Release lineage requires complete Git history");
  }
  if (git("rev-parse", "HEAD") !== target) {
    throw new Error("Checkout does not match the release target");
  }
  const upstreamVersion = JSON.parse(git("show", `${upstream}:package.json`)).version;
  const targetVersion = JSON.parse(git("show", `${target}:package.json`)).version;
  if (upstreamVersion !== version || targetVersion !== version) {
    throw new Error("Upstream and release source versions must match the selected upstream tag");
  }
  try {
    git("merge-base", "--is-ancestor", upstream, target);
  } catch {
    throw new Error("Release source must descend from the exact upstream release tag");
  }
  const range = `${upstream}..${target}`;
  // Advancing to the next upstream release may merge that exact upstream
  // history into the existing fork branch. Count the fork's integration merge,
  // but not any upstream commits. Reject merges of other histories.
  const merges = git("rev-list", "--merges", "--parents", range);
  for (const merge of merges.split("\n").filter(Boolean)) {
    const [, , ...incoming] = merge.split(" ");
    for (const parent of incoming) {
      try {
        git("merge-base", "--is-ancestor", parent, upstream);
      } catch {
        throw new Error("Release merge commits may only merge ancestors of the selected upstream tag");
      }
    }
  }
  const messages = git("log", "--format=%B", range);
  if (/^(?:Upstream-Commit:|\(cherry picked from commit [0-9a-f]{40}\))/mu.test(messages)) {
    throw new Error("Release additions contain upstream/cherry-pick provenance; integrate the exact release tag without upstream cherry-picks");
  }
  const revision = Number(git("rev-list", "--count", range));
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("A fork release requires at least one commit above upstream");
  }
  return revision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [channel, target, upstream, version] = process.argv.slice(2);
  if (!channel || !target || !upstream || !version || process.argv.length !== 6) {
    throw new Error("Usage: fork-release-lineage.mjs <channel> <target> <upstream-commit> <upstream-version>");
  }
  console.log(releaseRevision({ channel, target, upstream, version }));
}
