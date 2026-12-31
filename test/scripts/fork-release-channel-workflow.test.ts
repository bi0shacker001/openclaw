import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  jobs: Record<
    string,
    {
      if?: string;
      needs?: string | string[];
      steps: Array<{ id?: string; name?: string; run?: string; if?: string }>;
    }
  >;
};
const mode = workflow.jobs.revisions.steps.find((step) => step.id === "release_mode")!.run!;
const publish = workflow.jobs.publish.steps.find(
  (step) => step.name === "Qualify the successful develop tip",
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

it("checks for a new upstream beta or pending work only on ordinary canonical pushes", () => {
  const probe = workflow.jobs.push_beta_probe;
  const sync = workflow.jobs.sync;
  const revisions = workflow.jobs.revisions;
  const common = {
    repository: "bi0shacker001/openclaw",
    ref: "refs/heads/develop",
    eventName: "push" as const,
    runAttempt: 1,
  };
  expect(evaluateWorkflowCondition(probe.if!, { ...common, actor: "developer" })).toBe(true);
  expect(evaluateWorkflowCondition(probe.if!, { ...common, actor: "github-actions[bot]" })).toBe(
    false,
  );
  expect(evaluateWorkflowCondition(probe.if!, { ...common, ref: "refs/heads/other" })).toBe(false);
  expect(evaluateWorkflowCondition(probe.if!, { ...common, eventName: "schedule" })).toBe(false);
  expect(
    evaluateWorkflowCondition(sync.if!, {
      ...common,
      additionalNeeds: { push_beta_probe: { result: "success", outputs: { required: "false" } } },
    }),
  ).toBe(false);
  expect(
    evaluateWorkflowCondition(sync.if!, {
      ...common,
      additionalNeeds: { push_beta_probe: { result: "success", outputs: { required: "true" } } },
    }),
  ).toBe(true);
  expect(
    evaluateWorkflowCondition(sync.if!, {
      ...common,
      eventName: "schedule",
      additionalNeeds: { push_beta_probe: { result: "skipped", outputs: {} } },
    }),
  ).toBe(true);
  expect(
    evaluateWorkflowCondition(revisions.if!, {
      ...common,
      additionalNeeds: { sync: { result: "failure", outputs: {} } },
    }),
  ).toBe(true);
  expect(
    evaluateWorkflowCondition(revisions.if!, {
      ...common,
      eventName: "schedule",
      additionalNeeds: { sync: { result: "failure", outputs: {} } },
    }),
  ).toBe(false);
  expect(source).toContain("concurrency: fork-sync");
  expect(source).toContain("cron: '47 * * * *'");
});

it("does not fetch canonical ancestry for current beta, but retries new or held work", () => {
  const root = tempDirs.make("fork-push-probe-");
  const output = join(root, "output");
  const script = workflow.jobs.push_beta_probe.steps[0]!.run!;
  const stub = `curl() { if [[ "$FAIL" == "npm" ]]; then return 1; fi; printf '{"beta":"%s"}' "$BETA"; }
  gh() { if [[ "$FAIL" == "github" ]]; then return 1; fi; if [[ "$*" == *matching-refs* ]]; then printf '%s' "$CHECKPOINT"; else printf '%s' "$STATE"; fi; }
  `;
  for (const [state, checkpoint, failure, expected] of [
    [{ beta: "2026.12.24-beta.3", complete: true, pending: {} }, "a".repeat(40), "", "false"],
    [{ beta: "2026.12.24-beta.2", complete: true, pending: {} }, "a".repeat(40), "", "true"],
    [{ beta: "2026.12.24-beta.3", complete: false, pending: {} }, "a".repeat(40), "", "true"],
    [
      { beta: "2026.12.24-beta.3", complete: true, pending: { a: "conflict" } },
      "a".repeat(40),
      "",
      "true",
    ],
    [{}, "", "", "true"],
    [{}, "", "npm", undefined],
    [{}, "", "github", undefined],
  ] as const) {
    writeFileSync(output, "");
    const result = runWorkflowShellScript(stub + script, {
      cwd: root,
      linuxWorkflow: true,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "fixture/repo",
        BETA: "2026.12.24-beta.3",
        STATE: JSON.stringify(state),
        CHECKPOINT: checkpoint,
        FAIL: failure,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readWorkflowOutputs(output).required).toBe(expected);
  }
});

it("adds ordinary pushed revisions and native clean picks exactly once, including a no-op sync", () => {
  const root = tempDirs.make("fork-push-matrix-");
  const out = join(root, "out");
  const matrix = workflow.jobs.revisions.steps.find((step) => step.id === "build_matrix")!.run!;
  const a = "a".repeat(40),
    b = "b".repeat(40),
    c = "c".repeat(40);
  for (const [pushed, sync, expected] of [
    [[a, b], [], [a, b]],
    [
      [a, b],
      [b, c],
      [a, b, c],
    ],
    [[], [c], [c]],
    [[a], [], [a]],
  ] as const) {
    writeFileSync(out, "");
    const result = runWorkflowShellScript(matrix, {
      cwd: root,
      linuxWorkflow: true,
      env: {
        ...process.env,
        GITHUB_OUTPUT: out,
        PUSH_COMMITS: JSON.stringify(pushed),
        COMMITS: JSON.stringify(sync),
        TARGET: expected.at(-1)!,
        CARRIER: "false",
        RELEASE_CHANNEL: "",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readWorkflowOutputs(out).commits)).toEqual(expected);
    expect(JSON.parse(readWorkflowOutputs(out).builds)).toEqual(
      expected.map((sha) => ({ sha, kind: "normal" })),
    );
  }
});

it("publishes qualified Dev metadata with native ordinary fast-forward Git refs and never moves the source ref", () => {
  const root = tempDirs.make("openclaw-dev-qualification-workflow-");
  const bare = join(root, "fixture.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(root, "init", "-q", "--bare", bare);
  const ref = "refs/notes/omw/dev-qualified";
  const block = publish.slice(
    publish.indexOf('metadata_repo="$RUNNER_TEMP'),
    publish.indexOf('echo "Qualified fork Dev source'),
  );
  const write = (run: number, previous: string, previousRef = ref) => {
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
          previous_ref: previousRef,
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
  const oldRef = "refs/heads/omw/dev-qualified";
  git(bare, "update-ref", oldRef, first);
  git(bare, "update-ref", "-d", ref, first);
  const second = write(34, first, oldRef);
  expect(git(bare, "rev-parse", second + "^")).toBe(first);
  expect(git(bare, "rev-parse", oldRef)).toBe(first);
  expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe(oldRef + "\n" + ref);
  expect(publish).not.toContain("gh release create");
  expect(publish).toContain("refs/notes/omw/dev-qualified");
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

it("adds exactly one legacy-only carrier to the native matrix and retries the exact tip on an empty sync", () => {
  const matrix = workflow.jobs.revisions.steps.find((step) => step.id === "build_matrix")!.run!;
  const root = tempDirs.make("node-compatibility-matrix-");
  const sha = "a".repeat(40),
    tip = "b".repeat(40),
    out = join(root, "out");
  for (const [commits, carrier, expected] of [
    [
      [sha, tip],
      "false",
      [
        { sha, kind: "normal" },
        { sha: tip, kind: "normal" },
      ],
    ],
    [
      [sha, tip],
      "true",
      [
        { sha, kind: "normal" },
        { sha: tip, kind: "normal" },
        { sha: tip, kind: "node-bridge" },
      ],
    ],
    [
      [],
      "true",
      [
        { sha: tip, kind: "normal" },
        { sha: tip, kind: "node-bridge" },
      ],
    ],
    [[], "false", []],
  ] as const) {
    writeFileSync(out, "");
    const result = runWorkflowShellScript(matrix, {
      cwd: root,
      linuxWorkflow: true,
      env: {
        ...process.env,
        GITHUB_OUTPUT: out,
        COMMITS: JSON.stringify(commits),
        TARGET: tip,
        CARRIER: carrier,
        RELEASE_CHANNEL: "",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readWorkflowOutputs(out).builds)).toEqual(expected);
  }
});

it("publishes only the approved release branches, with explicit stable approval", () => {
  const release = workflow.jobs.release;
  const common = {
    repository: "bi0shacker001/openclaw",
    eventName: "push" as const,
    runAttempt: 1,
    additionalNeeds: { package: { result: "success", outputs: {} } },
  };
  for (const branch of ["develop", "main", "omw/develop", "omw/testing", "stable"]) {
    expect(evaluateWorkflowCondition(release.if!, { ...common, ref: "refs/heads/" + branch })).toBe(
      false,
    );
  }
  for (const branch of ["unstable", "testing"]) {
    expect(evaluateWorkflowCondition(release.if!, { ...common, ref: "refs/heads/" + branch })).toBe(
      true,
    );
  }
  expect(
    evaluateWorkflowCondition(release.if!, {
      ...common,
      eventName: "workflow_dispatch",
      ref: "refs/heads/stable",
      inputs: { publish_stable: true },
    }),
  ).toBe(true);
  expect(
    evaluateWorkflowCondition(release.if!, {
      ...common,
      eventName: "workflow_dispatch",
      ref: "refs/heads/stable",
      inputs: { publish_stable: false },
    }),
  ).toBe(false);
  expect(release.steps.some((step) => step.run?.includes("gh release create"))).toBe(true);
});

it("qualifies both real artifacts and the exact old release before either publication, only for the one carrier", () => {
  const steps = workflow.jobs.publish.steps;
  const index = steps.findIndex((step) =>
    step.name?.startsWith("Qualify the released legacy supervisor"),
  );
  const check = steps[index];
  expect(index).toBeGreaterThan(0);
  expect(index).toBeLessThan(
    steps.findIndex((step) => step.name === "Qualify the successful develop tip"),
  );
  expect(steps.some((step) => step.run?.includes("gh release create"))).toBe(false);
  expect(check.if).toBe("needs.revisions.outputs.node_carrier == 'true'");
  expect(check.run).toContain("d48d1666dab708eb084ccae47035cfad2c65f3d3bece01760b915db0d9bb4945");
  expect(check.run).toContain("7f02586af2aa93ababa74499e1d7f84cdce53e64");
  expect(check.run).toContain("sha256sum -c -");
  expect(check.run).toContain("managed-node-launcher-refresh.test.ts");
  expect(check.run).toContain("scripts/check-legacy-node-launcher-transition.mjs");
  expect(check.run).toContain('"$root/old/package" "$root/carrier/package" "$root/modern/package"');
  expect(source).not.toContain("workflow_dispatch: node-carrier");
});
