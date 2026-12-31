import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveExecutablePathAsync } from "../infra/executable-path.js";
import { formatForkVersion, parseForkVersion } from "../infra/fork-version.js";
import { gitCommandArgv, gitReadOnlyEnvironment } from "../infra/git-exec.js";
import {
  irohNativeBinaryName,
  irohNativeBuildInputs,
  isIrohBuildCurrent,
} from "../infra/iroh-native-build.js";
import { tryReadJson } from "../infra/json-files.js";
import { hasPackageScript, readPackageVersion } from "../infra/package-json.js";
import { applyPathPrepend } from "../infra/path-prepend.js";
import { readServingBuildVersion } from "../infra/update-git-runtime.js";
import { resolveUpdateBuildManager } from "../infra/update-package-manager.js";
import {
  prepareCandidateCommandEnv,
  resolveGitUpdateCommandEnv,
  shouldInstallWithoutScriptsOnWindows,
} from "../infra/update-runner-git-commands.js";
import { prepareGitCandidateNodeRuntime } from "../infra/update-runner-git-node-preflight.js";
import type { RunStepOptions } from "../infra/update-runner-types.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { runsOnBun } from "./preflight.js";
import { addGitCandidateWorktree } from "./target.js";

export type PrepareResult =
  | { ok: true; releaseRoot: string; version: string; archivePath?: string }
  | { ok: false; reason: string; stderrTail: string };

const IROH_CRATE = "crates/openclaw-iroh-node";
const IROH_BUILD_STEP = "build:iroh";
const GIT_STATUS_ARGS = ["status", "--porcelain=v1", "--untracked-files=all", "--"];
async function hasNativeArtifact(file: string): Promise<boolean> {
  const stat = await fs.lstat(file).catch(ignoreMissingPath);
  return stat?.isFile() === true && stat.size > 0;
}

async function selectIrohArtifact(
  roots: string[],
  releaseRoot: string,
  binary: string,
  gitRead: (cwd: string, args: string[]) => Promise<string | undefined>,
): Promise<{ reuse?: string } | undefined> {
  const candidates: string[] = [];
  for (const root of new Set(roots)) {
    if (await hasNativeArtifact(path.join(root, IROH_CRATE, binary))) {
      candidates.push(root);
    }
  }
  if (candidates.length === 0) {
    return undefined;
  }
  const crateTree = ["rev-parse", "--verify", "--quiet", "HEAD:" + IROH_CRATE];
  const targetTree = await gitRead(releaseRoot, crateTree);
  if (targetTree) {
    for (const root of candidates) {
      const crate = path.join(root, IROH_CRATE);
      if ((await gitRead(root, crateTree)) !== targetTree || !isIrohBuildCurrent(crate, binary)) {
        continue;
      }
      const dirty = await gitRead(root, [
        ...GIT_STATUS_ARGS,
        ...irohNativeBuildInputs.map((file) => IROH_CRATE + "/" + file),
      ]);
      if (dirty === "") {
        return { reuse: path.join(crate, binary) };
      }
    }
  }
  return {};
}
export async function prepareGit(params: {
  checkout: string;
  runningRoot: string;
  sha: string;
  staging: string;
  replayedRoot?: string;
  node: string;
  nodeEngine?: string;
  forkDevVersion?: string;
  forkDevQualification?: string;
  buildPackage?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  onStep?: (name: string, status: "in_progress" | "completed") => void | Promise<void>;
}): Promise<PrepareResult> {
  const releaseRoot = params.replayedRoot ?? path.join(params.staging, "openclaw");
  const deadline = Date.now() + params.timeoutMs;
  let env: NodeJS.ProcessEnv = {
    ...resolveGitUpdateCommandEnv(params.env),
    OPENCLAW_UPDATE_IN_PROGRESS: "1",
    OPENCLAW_UPDATE_RESTART_CMD: "",
    sourceRuntimePrepared: "false",
    GIT_COMMIT: params.sha,
    OPENCLAW_FORK_DEV_VERSION: params.buildPackage ? undefined : params.forkDevVersion,
    OPENCLAW_FORK_DEV_QUALIFICATION_SHA: params.forkDevQualification,
  };
  applyPathPrepend(env, [path.dirname(params.node)]);
  let reason = "preflight-node-runtime-incompatible";
  let cleanupManager: (() => Promise<void>) | undefined;
  let restoreWorkspace: (() => Promise<void>) | undefined;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) {
      reason = "timeout";
      throw new Error("Update preparation exceeded its deadline.");
    }
    return ms;
  };
  const runCommand: RunStepOptions["runCommand"] = (argv, options) =>
    runCommandWithTimeout(argv, {
      ...options,
      env: options.env ?? env,
      timeoutMs: remaining(),
      killProcessTree: true,
    });
  const runReadOnlyGit = (cwd: string, args: string[]) =>
    runCommand(gitCommandArgv(cwd, args), {
      cwd,
      env: gitReadOnlyEnvironment(args, { ...env, GIT_OPTIONAL_LOCKS: "0" }),
    });
  const step = (name: string, argv: string[], cwd: string): RunStepOptions => ({
    name,
    argv,
    cwd,
    runCommand,
    timeoutMs: remaining(),
    env,
    stepIndex: 0,
    totalSteps: 1,
    progress: {
      onStepStart: async ({ name: stepName }) => {
        await params.onStep?.(stepName, "in_progress");
      },
      onStepComplete: async ({ name: stepName, exitCode }) => {
        if (exitCode === 0) {
          await params.onStep?.(stepName, "completed");
        }
      },
    },
  });
  try {
    // Bun can shadow the Node that pnpm needs when its own directory leads PATH.
    if (runsOnBun(params.node)) {
      const runtime = await prepareGitCandidateNodeRuntime(
        params.replayedRoot ?? params.checkout,
        env,
        "package-tooling",
        params.nodeEngine ?? null,
        () => Math.min(5_000, remaining()),
      );
      remaining();
      if (runtime.step) {
        const { stdoutTail, stderrTail } = runtime.step;
        throw new Error([stdoutTail, stderrTail].filter(Boolean).join("\n"));
      }
      env = runtime.env;
    }
    reason = "worktree-failed";
    if (!params.replayedRoot) {
      await addGitCandidateWorktree(params.checkout, releaseRoot, params.sha, step);
    }
    const runPnpm = async (name: string, commandEnv: NodeJS.ProcessEnv, ...args: string[]) => {
      reason = `${name}-failed`;
      await params.onStep?.(name, "in_progress");
      const result = await runCommand(["pnpm", name, ...args], {
        cwd: releaseRoot,
        env: commandEnv,
      });
      if (result.code !== 0 || result.killed || result.signal) {
        throw new Error(result.stderr || result.stdout || `${name} exited ${result.code}`);
      }
      await params.onStep?.(name, "completed");
    };
    reason = "package-manager-unavailable";
    const manager = await resolveUpdateBuildManager(runCommand, releaseRoot, remaining(), env, {
      timeoutMs: remaining(),
    });
    if (manager.kind !== "resolved" || manager.manager !== "pnpm") {
      throw new Error(
        `Could not provide the target's pnpm (${manager.kind === "resolved" ? manager.manager : manager.reason}). Install pnpm or enable Corepack, then retry the update.`,
      );
    }
    cleanupManager = manager.cleanup;
    const candidate = await prepareCandidateCommandEnv(
      "pnpm",
      manager.env ?? env,
      releaseRoot,
      runCommand,
      remaining(),
    );
    restoreWorkspace = candidate.restoreWorkspace;
    const pnpmEnv = candidate.env;
    reason = IROH_BUILD_STEP + "-failed";
    const binary = irohNativeBinaryName();
    const iroh = await selectIrohArtifact(
      [params.runningRoot, params.checkout],
      releaseRoot,
      binary,
      async (cwd, args) => {
        const result = await runReadOnlyGit(cwd, args);
        return result.code === 0 && !result.killed && !result.signal
          ? result.stdout.trim()
          : undefined;
      },
    );
    const irohEnv: NodeJS.ProcessEnv = { ...pnpmEnv, RUSTUP_TOOLCHAIN: undefined };
    if (iroh && !iroh.reuse) {
      if (!(await hasPackageScript(releaseRoot, IROH_BUILD_STEP))) {
        throw new Error(
          "The target Git revision does not define pnpm build:iroh. Select a revision that can build the OpenClaw ID transport.",
        );
      }
      if (!(await resolveExecutablePathAsync("cargo", { env: irohEnv, useCache: false }))) {
        await params.onStep?.(IROH_BUILD_STEP, "in_progress");
        throw new Error(
          "Cargo was not found on the update build PATH. To rebuild the OpenClaw ID Iroh binding, make Cargo available to the updater. For a managed Gateway, check the service PATH, not your interactive shell.",
        );
      }
    }
    await runPnpm(
      "install",
      pnpmEnv,
      "--frozen-lockfile",
      ...(shouldInstallWithoutScriptsOnWindows("pnpm") ? ["--ignore-scripts"] : []),
    );
    if (params.buildPackage) {
      // This mode is only used for a fresh disposable, exact qualified source worktree.
      // Stamp its package identity as the existing native CI does; ordinary source
      // updates never modify the checked-out root manifest.
      reason = "fork-dev-package-version";
      if (
        params.replayedRoot ||
        !params.forkDevQualification ||
        !/^[a-f0-9]{40}$/u.test(params.forkDevQualification) ||
        !params.forkDevVersion
      ) {
        throw new Error("Native Dev package build requires an exact qualified source worktree.");
      }
      const manifestPath = path.join(releaseRoot, "package.json");
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      const parsed = parseForkVersion(params.forkDevVersion);
      if (
        !parsed ||
        typeof manifest.version !== "string" ||
        formatForkVersion(manifest.version, parsed.revision, { legacyBridge: parsed.legacy }) !==
          params.forkDevVersion
      ) {
        throw new Error("Fork Dev package version does not match its source manifest.");
      }
      manifest.version = params.forkDevVersion;
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
      await runPnpm("build:package", pnpmEnv);
    } else {
      await runPnpm("build", pnpmEnv);
    }
    if (iroh) {
      reason = IROH_BUILD_STEP + "-failed";
      const destination = path.join(releaseRoot, IROH_CRATE, binary);
      if (iroh.reuse) {
        remaining();
        await fs.copyFile(iroh.reuse, destination, fsConstants.COPYFILE_EXCL);
        remaining();
      } else {
        await runPnpm(IROH_BUILD_STEP, irohEnv);
        if (!(await hasNativeArtifact(destination))) {
          throw new Error(
            "pnpm build:iroh did not produce the expected OpenClaw ID binding: " + binary,
          );
        }
      }
    }
    if (restoreWorkspace) {
      reason = "workspace-restore-failed";
      const restore = restoreWorkspace;
      restoreWorkspace = undefined;
      await restore();
      const status = await runReadOnlyGit(releaseRoot, [...GIT_STATUS_ARGS, "pnpm-workspace.yaml"]);
      if (status.code !== 0 || status.killed || status.signal || status.stdout.trim()) {
        throw new Error(
          status.stderr || "The prepared release's pnpm-workspace.yaml is not clean.",
        );
      }
    }
    reason = "metadata-failed";
    const version = params.forkDevVersion
      ? await readServingBuildVersion(releaseRoot)
      : await readPackageVersion(releaseRoot);
    if (params.forkDevVersion && version !== params.forkDevVersion) {
      throw new Error("Prepared source build does not match the qualified fork Dev version.");
    }
    if (!version) {
      throw new Error("Prepared release has no package version.");
    }
    if (params.forkDevQualification) {
      const info = (await tryReadJson(path.join(releaseRoot, "dist", "build-info.json"))) as {
        commit?: string;
        forkDevQualification?: string;
      } | null;
      if (
        info?.commit !== params.sha ||
        info.forkDevQualification !== params.forkDevQualification
      ) {
        throw new Error("Prepared source build does not match the immutable Dev qualification.");
      }
    }
    if (params.buildPackage) {
      const archivePath = path.join(params.staging, "openclaw.tgz");
      reason = "package-archive-failed";
      await params.onStep?.("package:archive", "in_progress");
      const result = await runCommand(
        [
          "pnpm",
          "exec",
          "node",
          "scripts/package-openclaw-for-docker.mjs",
          "--skip-build",
          "--allow-unreleased-changelog",
          "--output-dir",
          params.staging,
          "--output-name",
          "openclaw.tgz",
        ],
        { cwd: releaseRoot, env: pnpmEnv },
      );
      if (result.code !== 0 || result.killed || result.signal) {
        throw new Error(result.stderr || result.stdout || `package:archive exited ${result.code}`);
      }
      await params.onStep?.("package:archive", "completed");
      const archive = await fs.stat(archivePath);
      if (!archive.isFile() || archive.size === 0) {
        throw new Error("Native Dev package build produced no archive.");
      }
      return { ok: true, releaseRoot, version, archivePath };
    }
    return { ok: true, releaseRoot, version };
  } catch (error) {
    return { ok: false, reason, stderrTail: formatErrorMessage(error).slice(-8192) };
  } finally {
    try {
      await restoreWorkspace?.();
    } finally {
      await cleanupManager?.();
    }
  }
}
