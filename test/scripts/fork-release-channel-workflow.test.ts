import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflowCondition,
  readWorkflowOutputs,
  runWorkflowShellScript,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const source = readFileSync(".github/workflows/fork-build.yml", "utf8");
const workflow = parse(source) as {
  jobs: Record<string, { steps: Array<{ id?: string; name?: string; run?: string; if?: string }> }>;
};
const mode = workflow.jobs.revisions.steps.find((step) => step.id === "release_mode")!.run!;
const publish = workflow.jobs.publish.steps.find(
  (step) => step.name === "Publish the successful branch tip",
)!.run!;

it.each([
  [[], "true", "false"],
  [[{ draft: false, tag_name: "v2026.12.24-omw.32", body: "Old fork" }], "true", "false"],
  [[{ draft: true, tag_name: "v2026.12.24-beta.3.omw.34", body: "" }], "true", "false"],
  [
    [{ draft: false, tag_name: "v2026.12.24-omw.33", body: "OMW updater compatibility bridge." }],
    "false",
    "false",
  ],
  [[{ draft: false, tag_name: "v2026.12.24-beta.3.omw.34", body: "" }], "false", "true"],
])("selects exactly one legacy compatibility bridge for %j", (records, expected, hasModern) => {
  const root = tempDirs.make("openclaw-release-mode-");
  const output = join(root, "output");
  const result = runWorkflowShellScript('gh() { printf "%s\\n" "$RELEASE_FIXTURE"; }\n' + mode, {
    cwd: root,
    linuxWorkflow: true,
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "fixture/repo",
      RELEASE_FIXTURE: JSON.stringify(records),
    },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(readWorkflowOutputs(output)).toEqual({ bridge: expected, has_modern: hasModern });
});

it("publishes qualified Dev metadata with native ordinary fast-forward Git refs and never moves the source ref", () => {
  const root = tempDirs.make("openclaw-dev-qualification-workflow-");
  const bare = join(root, "fixture.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(root, "init", "-q", "--bare", bare);
  const ref = "refs/heads/omw/dev-qualified";
  const block = publish.slice(
    publish.indexOf('metadata_repo="$RUNNER_TEMP'),
    publish.indexOf('echo "Qualified fork Dev source'),
  );
  const write = (run: number, previous: string) => {
    const runner = join(root, "runner-" + run);
    mkdirSync(runner);
    const metadata = JSON.stringify({
      sourceCommit: "b".repeat(40),
      sourceVersion: "2026.12.24-beta.3",
      version: "2026.12.24-beta.3.omw." + run,
      runNumber: run,
      workflowRunId: run,
      archiveSha256: "c".repeat(64),
    });
    // Only the public read API is stubbed; all Git objects, fetches and pushes are real.
    const result = runWorkflowShellScript(
      'set -euo pipefail\ngh() { git -C "$BARE" show -s --format=%B "$previous"; }\n' + block,
      {
        cwd: root,
        linuxWorkflow: true,
        env: {
          ...process.env,
          BARE: bare,
          RUNNER_TEMP: runner,
          GITHUB_RUN_NUMBER: String(run),
          GITHUB_SERVER_URL: "file://" + root,
          GH_REPO: "fixture",
          dev_ref: ref,
          metadata,
          previous,
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const sha = git(bare, "rev-parse", ref);
    expect(git(bare, "show", "-s", "--format=%B", sha)).toBe(metadata);
    expect(git(bare, "ls-tree", sha)).toBe("");
    return sha;
  };
  const first = write(33, "");
  const second = write(34, first);
  expect(git(bare, "rev-parse", second + "^")).toBe(first);
  expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe(ref);
  expect(publish).toContain("release_mode=(--prerelease --latest=false)");
  expect(publish).toContain('[[ "$version" == "$beta.omw.$GITHUB_RUN_NUMBER" ]]');
  expect(publish).toContain("Compatibility bridge already published");
});

it("automatically builds one full-name beta after the bridge even on a zero-change scheduled run", () => {
  const step = workflow.jobs.revisions.steps.find((entry) => entry.id === "bridge_followup")!;
  for (const [result, commits, bridge, modern, expected] of [
    ["success", "[]", "false", "false", true],
    ["success", "[]", "true", "false", false],
    ["success", "[]", "false", "true", false],
    ["success", '["new"]', "false", "false", false],
    ["skipped", "[]", "false", "false", false],
  ] as const) {
    expect(
      evaluateWorkflowCondition(step.if!, {
        repository: "fixture/repo",
        eventName: "schedule",
        runAttempt: 1,
        additionalNeeds: { sync: { result, outputs: { commits } } },
        steps: { release_mode: { outputs: { bridge, has_modern: modern } } },
      }),
    ).toBe(expected);
  }
  const root = tempDirs.make("openclaw-bridge-followup-");
  const output = join(root, "output");
  const sha = "b".repeat(40);
  const result = runWorkflowShellScript(step.run!, {
    cwd: root,
    linuxWorkflow: true,
    env: { ...process.env, GITHUB_OUTPUT: output, TARGET: sha },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(readWorkflowOutputs(output)).toEqual({ commits: JSON.stringify([sha]) });
  expect(source).toContain("steps.bridge_followup.outputs.commits || needs.sync.outputs.commits");
});
