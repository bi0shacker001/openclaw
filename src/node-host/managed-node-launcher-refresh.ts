import fs from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clearPendingLocalNodeRole, stagePendingLocalNodeRole } from "../../node-host-role.mjs";
import { resolveStateDir } from "../config/state-dir.js";
import { withSystemdDefinitionMutation } from "../daemon/systemd-definition-mutation.js";
import { expandSystemdSpecifier } from "../daemon/systemd-environment-files.js";
import { execSystemctlUser, reloadSystemdUserManager } from "../daemon/systemd-exec.js";
import { findInstalledSystemdGatewayScope } from "../daemon/systemd-scope.js";
import {
  readSystemdServiceExecStart,
  resolveSystemdUnitPath,
} from "../daemon/systemd-service-files.js";
import { captureSystemdServiceIdentity } from "../daemon/systemd-service-identity.js";
import { replaceSystemdServiceExecStart } from "../daemon/systemd-unit.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { VERSION } from "../version.js";
import type { ManagedNodeConversionRequest, ManagedNodeRole } from "./managed-node-conversion.js";
import {
  resolveCurrentNodeUserUnit,
  planNodeLauncherRefresh,
} from "./managed-node-launcher-plan.js";

async function discoverOwnedNodeLauncher(env: NodeJS.ProcessEnv = process.env) {
  if (process.platform !== "linux" || (process.getuid?.() ?? 0) <= 0)
    throw new Error("Node supervisor refresh requires the existing non-root Linux user service.");
  const account = userInfo();
  const unit = resolveCurrentNodeUserUnit(
    await fs.readFile("/proc/self/cgroup", "utf8"),
    account.uid,
  );
  if (!unit)
    throw new Error(
      "The running node process is not owned by an identifiable user-systemd service.",
    );
  const selectedEnv = { ...env, OPENCLAW_SYSTEMD_UNIT: unit, OPENCLAW_SERVICE_KIND: "node" };
  const target = await findInstalledSystemdGatewayScope(selectedEnv);
  if (
    target?.scope !== "user" ||
    target.unitName !== unit ||
    target.unitPath !== resolveSystemdUnitPath(selectedEnv)
  )
    throw new Error("The existing node service definition is not the exact owned user unit.");
  await captureSystemdServiceIdentity({ env: selectedEnv, target, managerUid: account.uid });
  const main = await execSystemctlUser(selectedEnv, [
    "show",
    unit,
    "--property=MainPID",
    "--value",
  ]);
  if (main.code !== 0 || ![process.pid, process.ppid].includes(Number(main.stdout.trim())))
    throw new Error("The active service does not own this node supervisor.");
  const command = await readSystemdServiceExecStart(selectedEnv, { systemdReadTarget: target });
  if (
    !command ||
    command.sourcePath !== target.unitPath ||
    command.reloadPending ||
    command.managedOverrides?.launcher ||
    command.foreignServiceAccount
  )
    throw new Error(
      "The existing node launch definition is overridden or changed; no changes were made.",
    );
  const root = resolveOpenClawPackageRootSync({
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
  });
  if (!root) throw new Error("Cannot establish the selected node runtime package.");
  const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const entry = path.join(root, "openclaw.mjs");
  if (
    manifest.name !== "openclaw" ||
    manifest.version !== VERSION ||
    (await fs.realpath(entry)) !== entry
  )
    throw new Error("The selected runtime is not the exact current installed package.");
  for (const source of ["node-host-launcher.mjs", "node-host-role.mjs"])
    await fs.access(path.join(root, source));
  const previous = command.programArguments;
  const commandStart = previous.findIndex((v, i) => v === "node" && previous[i + 1] === "run");
  const launchTokens = previous.slice(0, commandStart);
  const commandPath = launchTokens.find((arg) =>
    /[/\\](?:openclaw|openclaw\.(?:mjs|js)|dist[/\\]index\.(?:mjs|js))$/u.test(arg),
  );
  const oldEntry = commandPath ? await fs.realpath(commandPath) : undefined;
  if (!oldEntry || !/[/\\](?:openclaw\.(?:mjs|js)|dist[/\\]index\.(?:mjs|js))$/u.test(oldEntry)) {
    throw new Error("An operator-owned launcher wrapper must not be bypassed.");
  }
  const updatedArgs = planNodeLauncherRefresh(previous, entry, process.execPath);
  return { selectedEnv, target, command, updatedArgs, account };
}

export async function canRefreshOwnedNodeLauncher(): Promise<boolean> {
  try {
    await discoverOwnedNodeLauncher();
    return true;
  } catch {
    return false;
  }
}

/** Use the existing native definition transaction, update only ExecStart, keep unit name, env,
 * working directory, credentials, pairing and state. The same native user manager restarts it.
 * No new transient or permanent service is created. New supervisor commits pending role on ready.
 */
type LauncherRefreshParams = {
  beforeRestart: () => Promise<void>;
  conversion?: { request: ManagedNodeConversionRequest; role: ManagedNodeRole };
};

export async function refreshOwnedNodeLauncher(params: LauncherRefreshParams): Promise<void> {
  const { selectedEnv, target, command, updatedArgs, account } = await discoverOwnedNodeLauncher();
  const runtimeDirectory = path.join(resolveStateDir(selectedEnv), "node-runtime");
  await withSystemdDefinitionMutation(
    selectedEnv,
    command.environment ?? selectedEnv,
    async (mutation) => {
      const snapshot = mutation.snapshots.get(target.unitPath);
      if (!snapshot) throw new Error("The existing service definition disappeared.");
      const before = await readSystemdServiceExecStart(selectedEnv, { systemdReadTarget: target });
      if (!before || !isDeepStrictEqual(before.programArguments, command.programArguments))
        throw new Error("The node launch definition changed during refresh.");
      let pending = false;
      try {
        if (params.conversion) {
          stagePendingLocalNodeRole(runtimeDirectory, {
            requestId: params.conversion.request.requestId,
            expectedMode: params.conversion.request.expectedMode,
            role: params.conversion.role,
          });
          pending = true;
        }
        const content = replaceSystemdServiceExecStart(
          snapshot.contents.toString("utf8"),
          updatedArgs,
          (word) => expandSystemdSpecifier(word, selectedEnv),
        );
        await mutation.publish(target.unitPath, content, snapshot.mode);
        await reloadSystemdUserManager(selectedEnv);
        const readback = await readSystemdServiceExecStart(selectedEnv, {
          systemdReadTarget: target,
        });
        if (!readback || !isDeepStrictEqual(readback.programArguments, updatedArgs))
          throw new Error("The native user manager did not read the qualified launcher.");
        await captureSystemdServiceIdentity({ env: selectedEnv, target, managerUid: account.uid });
        await params.beforeRestart();
        const result = await execSystemctlUser(selectedEnv, [
          "--no-block",
          "restart",
          target.unitName,
        ]);
        if (result.code !== 0)
          throw new Error("The existing user-systemd service did not accept restart.");
      } catch (error) {
        if (pending && params.conversion)
          clearPendingLocalNodeRole(runtimeDirectory, params.conversion.request.requestId);
        await mutation.restoreAll();
        throw error;
      }
    },
  );
}

export function refreshOwnedNodeLauncherForRole(params: {
  request: ManagedNodeConversionRequest;
  role: ManagedNodeRole;
  beforeRestart: () => Promise<void>;
}): Promise<void> {
  return refreshOwnedNodeLauncher({
    beforeRestart: params.beforeRestart,
    conversion: { request: params.request, role: params.role },
  });
}
