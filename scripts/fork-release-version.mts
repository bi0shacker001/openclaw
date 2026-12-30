import { formatForkVersion } from "../src/infra/fork-version.ts";

const [upstream, revision, bridge] = process.argv.slice(2);
if (
  !upstream ||
  !revision ||
  !/^[1-9]\d*$/u.test(revision) ||
  (bridge !== undefined && bridge !== "--legacy-bridge") ||
  process.argv.length > 5
) {
  throw new Error("Usage: fork-release-version <upstream-version> <revision> [--legacy-bridge]");
}
console.log(
  formatForkVersion(upstream, Number(revision), { legacyBridge: bridge === "--legacy-bridge" }),
);
