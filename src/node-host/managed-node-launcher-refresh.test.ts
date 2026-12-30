import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeExit } from "../daemon/systemd-exec.test-support.js";
import { parseSystemdExecStart } from "../daemon/systemd-unit.js";
import { VERSION } from "../version.js";
import {
  refreshOwnedNodeLauncher,
  refreshOwnedNodeLauncherForRole,
  canRefreshOwnedNodeLauncher,
} from "./managed-node-launcher-refresh.js";

const boundary = vi.hoisted(() => ({
  exec: vi.fn<typeof import("../daemon/systemd-exec.js").execSystemctlUser>(),
  available: vi.fn<typeof import("../daemon/systemd-exec.js").assertSystemdAvailable>(),
  location:
    vi.fn<typeof import("../daemon/systemd-service-files.js").readSystemdServiceCommandLocation>(),
  read: vi.fn<typeof import("../daemon/systemd-service-files.js").readSystemdServiceExecStart>(),
  active: vi.fn<typeof import("../daemon/systemd-exec.js").isSystemdUnitActive>(),
  checkSystem: vi.fn<typeof import("../daemon/systemd-system.js").assertNoSystemSystemdOwnership>(),
  target: vi.fn<typeof import("../daemon/systemd-scope.js").findInstalledSystemdGatewayScope>(),
  identity:
    vi.fn<typeof import("../daemon/systemd-service-identity.js").captureSystemdServiceIdentity>(),
  root: vi.fn<typeof import("../infra/openclaw-root.js").resolveOpenClawPackageRootSync>(),
  reload: vi.fn<typeof import("../daemon/systemd-exec.js").reloadSystemdUserManager>(),
}));
vi.mock("../daemon/systemd-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-exec.js")>()),
  execSystemctlUser: boundary.exec,
  assertSystemdAvailable: boundary.available,
  reloadSystemdUserManager: boundary.reload,
  isSystemdUnitActive: boundary.active,
}));
vi.mock("../daemon/systemd-system.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-system.js")>()),
  assertNoSystemSystemdOwnership: boundary.checkSystem,
}));
vi.mock("../daemon/systemd-service-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-service-files.js")>()),
  readSystemdServiceExecStart: boundary.read,
  readSystemdServiceCommandLocation: boundary.location,
}));
vi.mock("../daemon/systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-scope.js")>()),
  findInstalledSystemdGatewayScope: boundary.target,
}));
vi.mock("../daemon/systemd-service-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-service-identity.js")>()),
  captureSystemdServiceIdentity: boundary.identity,
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRootSync: boundary.root,
}));

const roots: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  boundary.available.mockResolvedValue(undefined);
  boundary.reload.mockResolvedValue(undefined);
  boundary.checkSystem.mockResolvedValue(undefined);
  boundary.location.mockResolvedValue({ kind: "not-loaded" });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(restartFails = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-node-launcher-refresh-"));
  roots.push(root);
  const unitName = "openclaw-persona-node.service";
  const unitPath = path.join(root, ".config/systemd/user", unitName);
  const state = path.join(root, "state"),
    workspace = path.join(root, "workspace"),
    oldRoot = path.join(root, "old"),
    pkg = path.join(root, "selected");
  for (const dir of [path.dirname(unitPath), state, workspace, oldRoot, pkg])
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(workspace, 0o700);
  const oldEntry = path.join(oldRoot, "openclaw.mjs"),
    newEntry = path.join(pkg, "openclaw.mjs");
  await fs.writeFile(oldEntry, "// fixture");
  for (const file of ["openclaw.mjs", "node-host-launcher.mjs", "node-host-role.mjs"])
    await fs.writeFile(path.join(pkg, file), "// synthetic");
  await fs.writeFile(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "openclaw", version: VERSION }),
  );
  const original = `# operator comment\n[Unit]\nDescription=Existing persona node\n[Service]\nType=simple\nExecStart=${process.execPath} ${oldEntry} --profile persona node run --host fixture.local --port 443 --tls\nEnvironmentFile=${state}/account.env\nWorkingDirectory=${workspace}\nRestart=always\nRestartSec=3\n[Install]\nWantedBy=default.target\n`;
  const expected = original.replace(oldEntry, newEntry);
  await fs.writeFile(unitPath, original, { mode: 0o600 });
  const environmentFile = path.join(state, "account.env");
  await fs.writeFile(environmentFile, "SYNTHETIC_TOKEN=not-real\n", { mode: 0o600 });
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(root, ".config"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_PROFILE", "persona");
  const uid = os.userInfo().uid;
  const realRead = fs.readFile.bind(fs);
  vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    if (args[0] === "/proc/self/cgroup")
      return `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unitName}\n` as never;
    if (typeof args[0] === "string" && args[0].startsWith("/proc/self/fdinfo/"))
      return "mnt_id:\t1\n" as never;
    if (args[0] === "/proc/self/mountinfo") return "1 0 0:1 / / rw - tmpfs tmpfs rw\n" as never;
    return realRead(...args) as never;
  });
  const target = { scope: "user" as const, unitName, unitPath };
  boundary.target.mockResolvedValue(target);
  boundary.identity.mockResolvedValue({
    ...target,
    bus: { address: "unix:path=/fixture" },
    busId: "fixture",
    managerOwner: ":1.2",
    managerUid: uid,
    serviceUser: os.userInfo().username,
  });
  boundary.root.mockReturnValue(pkg);
  boundary.read.mockImplementation(async () => {
    const content = await realRead(unitPath, "utf8");
    const exec = content.split("\n").find((line) => line.startsWith("ExecStart="))!;
    return {
      programArguments: parseSystemdExecStart(exec.slice(10)),
      sourcePath: unitPath,
      definitionPaths: [unitPath, environmentFile],
      workingDirectory: workspace,
      environment: {
        HOME: root,
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_SERVICE_KIND: "node",
        OPENCLAW_PROFILE: "persona",
      },
    };
  });
  boundary.exec.mockImplementation(async (_env, args) => {
    if (args[0] === "show") return nativeExit(String(process.ppid));
    if (args.includes("restart"))
      return restartFails ? nativeExit("", "synthetic restart refused", 1) : nativeExit("");
    return nativeExit("");
  });
  return {
    unitName,
    unitPath,
    original,
    expected,
    environmentFile,
    state,
    workspace,
    request: {
      requestId: "93438421-154a-4107-9abe-77a1851b03ae",
      expectedMode: "ordinary" as const,
      mode: "managed" as const,
      agentId: "fixture",
    },
    role: {
      mode: "managed" as const,
      user: os.userInfo().username,
      workspacePath: workspace,
      agentId: "fixture",
      gatewayProfile: "managed-fixture",
    },
  };
}
const eligible = process.platform === "linux" && (process.getuid?.() ?? 0) > 0;
it.skipIf(!eligible)(
  "refreshes only the same existing user unit ExecStart and stages conversion with native file transaction",
  async () => {
    const f = await fixture();
    expect(await canRefreshOwnedNodeLauncher()).toBe(true);
    await refreshOwnedNodeLauncherForRole({
      request: f.request,
      role: f.role,
      beforeRestart: async () => {
        expect(await fs.readFile(f.unitPath, "utf8")).toBe(f.expected);
        expect(
          JSON.parse(
            await fs.readFile(path.join(f.state, "node-runtime", "role.pending.json"), "utf8"),
          ).requestId,
        ).toBe(f.request.requestId);
      },
    });
    expect(await fs.readFile(f.unitPath, "utf8")).toBe(f.expected);
    expect(await fs.readFile(f.environmentFile, "utf8")).toBe("SYNTHETIC_TOKEN=not-real\n");
    expect(
      boundary.exec.mock.calls
        .filter(([, args]) => args.includes("restart"))
        .map(([, args]) => args),
    ).toEqual([["--no-block", "restart", f.unitName]]);
    expect(
      boundary.identity.mock.calls.every(([args]) => args.target.unitName === f.unitName),
    ).toBe(true);
  },
);
it.skipIf(!eligible)(
  "native failed service restart restores exact prior unit and removes pending conversion",
  async () => {
    const f = await fixture(true);
    await expect(
      refreshOwnedNodeLauncherForRole({
        request: f.request,
        role: f.role,
        beforeRestart: async () => {},
      }),
    ).rejects.toThrow("did not accept restart");
    expect(await fs.readFile(f.unitPath, "utf8")).toBe(f.original);
    expect(await fs.readFile(f.environmentFile, "utf8")).toBe("SYNTHETIC_TOKEN=not-real\n");
    await expect(
      fs.stat(path.join(f.state, "node-runtime", "role.pending.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);
it.skipIf(!eligible)("wrong existing service MainPID refuses without publication", async () => {
  const f = await fixture();
  boundary.exec.mockImplementation(async (_env, args) =>
    args[0] === "show" ? nativeExit("1") : nativeExit(""),
  );
  expect(await canRefreshOwnedNodeLauncher()).toBe(false);
  await expect(
    refreshOwnedNodeLauncherForRole({
      request: f.request,
      role: f.role,
      beforeRestart: async () => {},
    }),
  ).rejects.toThrow("does not own");
  expect(await fs.readFile(f.unitPath, "utf8")).toBe(f.original);
  expect(boundary.exec.mock.calls.some(([, args]) => args.includes("restart"))).toBe(false);
});

it.skipIf(!eligible)(
  "compatibility-only existing unit refresh leaves ordinary role and local profile untouched",
  async () => {
    const f = await fixture();
    await refreshOwnedNodeLauncher({ beforeRestart: async () => {} });
    expect(await fs.readFile(f.unitPath, "utf8")).toBe(f.expected);
    expect(await fs.readFile(f.environmentFile, "utf8")).toBe("SYNTHETIC_TOKEN=not-real\n");
    await expect(
      fs.stat(path.join(f.state, "node-runtime", "role.pending.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(f.state, "node-runtime", "role.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      boundary.exec.mock.calls
        .filter(([, args]) => args.includes("restart"))
        .map(([, args]) => args),
    ).toEqual([["--no-block", "restart", f.unitName]]);
  },
);
