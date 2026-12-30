import { userInfo } from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.js";
import { readPersonaWorker } from "./persona-worker.js";
import { runNodePtyCommand } from "./pty-command.js";

function isDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2000;
}

/** The node chooses the shell and workspace from its own trusted persona identity; callers send only the persona id and size. */
export async function runManagedPersonaTerminal(
  paramsJSON: string | null | undefined,
  io: OpenClawPluginNodeHostCommandIo | undefined,
): Promise<string> {
  if (!io) {
    throw new Error("INVALID_REQUEST: managed terminal requires duplex transport");
  }
  let request: unknown;
  try {
    request = JSON.parse(paramsJSON ?? "");
  } catch {
    throw new Error("INVALID_REQUEST: managed terminal params must be valid JSON");
  }
  if (
    !isRecord(request) ||
    Object.keys(request).length !== 3 ||
    typeof request.agentId !== "string" ||
    !isDimension(request.cols) ||
    !isDimension(request.rows)
  ) {
    throw new Error("INVALID_REQUEST: managed terminal requires exactly agentId, cols and rows");
  }
  const persona = readPersonaWorker();
  if (persona?.workerType !== "managed" || persona.agentId !== request.agentId) {
    throw new Error("INVALID_REQUEST: managed terminal requires the exact bound persona");
  }
  const shell = userInfo().shell;
  return JSON.stringify(
    await runNodePtyCommand(
      {
        file:
          shell && path.isAbsolute(shell) && !["nologin", "false"].includes(path.basename(shell))
            ? shell
            : "/bin/sh",
        args: [],
        cwd: persona.workspacePath,
        requiredCwd: true,
        cols: request.cols,
        rows: request.rows,
      },
      io,
    ),
  );
}
