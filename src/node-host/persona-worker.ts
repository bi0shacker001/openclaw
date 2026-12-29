import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";

// Set by the system service, never from a session or a gateway request.
export function readPersonaWorker() {
  const env = process.env;
  const agentId = env.OPENCLAW_PERSONA_ID;
  const workerType = env.OPENCLAW_PERSONA_WORKER_TYPE ?? "persona";
  if (workerType !== "persona" && workerType !== "managed") {
    throw new Error("Invalid persona worker type");
  }
  if (
    agentId === undefined &&
    env.OPENCLAW_PERSONA_USER === undefined &&
    env.OPENCLAW_PERSONA_WORKER_TYPE === undefined
  ) {
    return undefined;
  }
  const user = userInfo();
  const workspacePath = env.OPENCLAW_PERSONA_WORKSPACE;
  if (
    !agentId ||
    process.platform !== "linux" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(agentId) ||
    user.uid <= 0 ||
    user.gid <= 0 ||
    user.username !== env.OPENCLAW_PERSONA_USER ||
    process.getuid?.() !== user.uid ||
    process.getgid?.() !== user.gid ||
    !workspacePath ||
    workspacePath === "/" ||
    realpathSync(workspacePath) !== workspacePath
  ) {
    throw new Error("Invalid Linux persona worker identity or workspace");
  }
  const dir = statSync(workspacePath);
  if (
    !dir.isDirectory() ||
    dir.uid !== user.uid ||
    dir.gid !== user.gid ||
    (dir.mode & 0o777) !== 0o700
  ) {
    throw new Error("Persona workspace must be private (0700) and owned by the service account");
  }
  const context = readFileSync("/proc/self/attr/current", "utf8").replace(/[\0\n]+$/u, "");
  if (
    readFileSync("/sys/fs/selinux/enforce", "utf8").trim() !== "1" ||
    !context ||
    context !== env.OPENCLAW_PERSONA_CONTEXT ||
    /^unconfined/.test(context.split(":")[2] ?? "")
  ) {
    throw new Error(
      "Persona worker requires the configured confined SELinux context in enforcing mode",
    );
  }
  const label = execFileSync("/usr/bin/stat", ["--format=%C", "--", workspacePath], {
    encoding: "utf8",
  }).trim();
  if (!label.includes(":object_r:") || label !== env.OPENCLAW_PERSONA_WORKSPACE_CONTEXT) {
    throw new Error("Persona workspace SELinux context mismatch");
  }
  return { workerType, agentId, workspacePath };
}
