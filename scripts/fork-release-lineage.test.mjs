import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseRevision } from "./fork-release-lineage.mjs";

function fixture(t, version = "2026.12.24-beta.3") {
  const cwd = mkdtempSync(join(tmpdir(), "openclaw-release-lineage-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
  git("add", "package.json");
  git("commit", "-qm", "Upstream release");
  const upstream = git("rev-parse", "HEAD");
  const commit = (message) => {
    writeFileSync(join(cwd, "file"), message);
    git("add", "file");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  return { cwd, git, upstream, version, commit };
}

test("counts only linear additions above the exact upstream tag", (t) => {
  const f = fixture(t);
  f.commit("first");
  const target = f.commit("second");
  assert.equal(releaseRevision({ ...f, channel: "testing", target }), 2);
  assert.throws(() => releaseRevision({ ...f, channel: "stable", target }), /Invalid release/);
  assert.throws(() => releaseRevision({ ...f, channel: "testing", target: f.upstream }), /Checkout/);
});

test("rejects a picked upstream commit rather than counting it as a fork change", (t) => {
  const f = fixture(t);
  const target = f.commit("sync\n\n(cherry picked from commit 0123456789012345678901234567890123456789)");
  assert.throws(() => releaseRevision({ ...f, channel: "testing", target }), /cherry-pick/);
});

test("rejects missing lineage and merges", (t) => {
  const f = fixture(t);
  f.git("checkout", "-q", "--orphan", "other");
  f.git("rm", "-rf", ".");
  writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ version: f.version }));
  f.git("add", "package.json");
  f.git("commit", "-qm", "unrelated root");
  const target = f.git("rev-parse", "HEAD");
  assert.throws(() => releaseRevision({ ...f, channel: "testing", target }), /descend/);
  f.git("checkout", "-q", "--detach", f.upstream);
  const first = f.commit("one");
  f.git("checkout", "-q", "--detach", f.upstream);
  f.commit("two");
  f.git("merge", "-q", "--no-ff", "-s", "ours", first, "-m", "merge");
  assert.throws(() => releaseRevision({ ...f, channel: "testing", target: f.git("rev-parse", "HEAD") }), /merge commits/);
});

test("validates upstream version and disallows a zero-addition release", (t) => {
  const f = fixture(t, "2026.12.24");
  assert.throws(() => releaseRevision({ ...f, channel: "stable", target: f.upstream }), /at least one/);
  const target = f.commit("fork");
  assert.throws(() => releaseRevision({ ...f, channel: "stable", target, version: "2026.12.25" }), /versions must match/);
});

test("advances the existing fork tip without rewriting history or counting upstream commits", (t) => {
  const f = fixture(t);
  const oldTip = f.commit("first fork addition");
  assert.equal(releaseRevision({ ...f, channel: "testing", target: oldTip }), 1);
  f.git("checkout", "-q", "--detach", f.upstream);
  writeFileSync(join(f.cwd, "upstream-file"), "upstream changes");
  f.git("add", "upstream-file");
  f.git("commit", "-qm", "upstream work");
  const version = "2026.12.24-beta.4";
  writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ version }));
  f.git("add", "package.json");
  f.git("commit", "-qm", "upstream release beta.4");
  const upstream = f.git("rev-parse", "HEAD");
  f.git("checkout", "-q", "--detach", oldTip);
  f.git("merge", "-q", "--no-ff", upstream, "-m", "Integrate latest upstream release");
  const target = f.commit("second fork addition");
  f.git("merge-base", "--is-ancestor", oldTip, target);
  assert.equal(releaseRevision({ ...f, version, upstream, channel: "testing", target }), 3);
});
