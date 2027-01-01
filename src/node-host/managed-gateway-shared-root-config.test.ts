import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createManagedGatewayControl } from "./managed-gateway-control.js";
import { startManagedGatewayProcess } from "./managed-gateway-process.js";
import { commissionManagedGatewayProfile } from "./managed-gateway-profile-commission.js";
import { createManagedGatewaySharedRootConfig } from "./managed-gateway-shared-root-config.js";
import { MANAGED_GATEWAY_SHARED_ROOT_ENV } from "./managed-gateway-shared-root.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
async function profileFixture(root: string, agentId: string, fallback?: string) {
  const home = path.join(root, agentId);
  const workspacePath = path.join(home, "workspace");
  await fs.mkdir(workspacePath, { recursive: true, mode: 0o700 });
  const env = {
    HOME: home,
    OPENCLAW_STATE_DIR: path.join(home, ".openclaw"),
    OPENCLAW_PERSONA_WORKSPACE: workspacePath,
    PATH: process.env.PATH,
  };
  const profile = await commissionManagedGatewayProfile({ env, agentId, workspacePath });
  const launch = { profile, ...(fallback ? { sharedRoot: fallback } : {}) };
  const configPath = path.join(home, `.openclaw-${profile}`, "openclaw.json");
  const config = () => fs.readFile(configPath, "utf8").then(JSON.parse);
  const store = () =>
    createManagedGatewaySharedRootConfig({
      launch,
      agentId,
      workspacePath,
      env,
      homedir: () => home,
    });
  return { home, workspacePath, env, launch, config, store };
}

it("sets, starts and clears the same underlying shared directory in two dedicated profiles without changing private workspaces or credentials", async () => {
  const root = await fs.realpath(tempDirs.make("shared-workspace-profiles-"));
  const shared = path.join(root, "shared");
  await fs.mkdir(shared, { mode: 0o770 });
  const first = await profileFixture(root, "first", shared);
  const second = await profileFixture(root, "second");
  const before = await Promise.all([first.config(), second.config()]);
  expect(before[0].gateway.auth.token).not.toBe(before[1].gateway.auth.token);
  const controls = [first, second].map((p, index) =>
    createManagedGatewayControl({
      launch: p.launch,
      sharedRootConfig: p.store(),
      startProcess: (args) =>
        startManagedGatewayProcess({
          ...args,
          env: p.env,
          resolveInvocation: () => ({
            command: process.execPath,
            cwd: p.workspacePath,
            args: [
              "-e",
              `const fs = require('node:fs'); const path = require('node:path'); const root = process.env.${MANAGED_GATEWAY_SHARED_ROOT_ENV}; if (root) fs.writeFileSync(path.join(root, 'result-${index}'), '${index}'); setInterval(()=>{},1000);`,
            ],
          }),
        }),
    }),
  );
  try {
    for (const control of controls) {
      await expect(control.request("setSharedRoot", shared)).rejects.toThrow();
      control.parentConnected();
      expect(await control.request("setSharedRoot", shared)).toEqual({
        state: "stopped",
        sharedRoot: shared,
        sharedRootEditable: true,
      });
      expect(await control.request("start")).toEqual({
        state: "started",
        sharedRoot: shared,
        sharedRootEditable: true,
      });
      await expect(control.request("setSharedRoot", null)).rejects.toThrow(/Stop/);
    }
    await vi.waitFor(async () => {
      expect(await fs.readFile(path.join(shared, "result-0"), "utf8")).toBe("0");
      expect(await fs.readFile(path.join(shared, "result-1"), "utf8")).toBe("1");
    });
    const inode = await fs.stat(shared);
    for (const [index, control] of controls.entries()) {
      await control.request("stop");
      expect(await control.request("setSharedRoot", null)).toEqual({
        state: "stopped",
        sharedRootEditable: true,
      });
      const p = [first, second][index]!;
      expect(await p.store().read()).toEqual({ root: undefined, editable: true });
      const legacyFallback = createManagedGatewaySharedRootConfig({
        launch: { profile: p.launch.profile, sharedRoot: shared },
        agentId: index === 0 ? "first" : "second",
        workspacePath: p.workspacePath,
        env: p.env,
        homedir: () => p.home,
      });
      expect(await legacyFallback.read()).toEqual({ root: undefined, editable: true });
      expect(await p.config()).toMatchObject({
        agents: before[index].agents,
        gateway: before[index].gateway,
      });
      expect(await fs.readdir(p.workspacePath)).toEqual([]);
    }
    expect((await fs.stat(shared)).ino).toBe(inode.ino);
    expect((await fs.readdir(shared)).sort()).toEqual(["result-0", "result-1"]);
  } finally {
    await Promise.all(controls.map((control) => control.close()));
  }
});

it("refuses private or missing directories, preserves previous native config, and checks current authority", async () => {
  const root = await fs.realpath(tempDirs.make("shared-workspace-profile-invalid-"));
  const p = await profileFixture(root, "fixture");
  const before = await p.config();
  const store = p.store();
  for (const candidate of [root, p.home, p.workspacePath, path.join(root, "missing"), "/"]) {
    await expect(store.write(candidate, () => {})).rejects.toThrow("Managed Gateway shared root");
  }
  const shared = path.join(root, "shared");
  await fs.mkdir(shared);
  await expect(
    store.write(shared, () => {
      throw new Error("revoked");
    }),
  ).rejects.toThrow("revoked");
  expect(await p.config()).toEqual(before);
});

it("reports owner refusal without allowing shared-root mutation", async () => {
  const root = await fs.realpath(tempDirs.make("unmanageable-profile-"));
  const f = await profileFixture(root, "refused");
  const configPath = path.join(f.home, ".openclaw-" + f.launch.profile, "openclaw.json");
  const config = await f.config();
  config.gateway.unmanageable = true;
  await fs.writeFile(configPath, JSON.stringify(config));
  const store = f.store();
  expect(await store.read()).toMatchObject({ editable: false, unmanageable: true });
  await expect(store.write(null, () => {})).rejects.toThrow("refuses managed takeover");
  expect((await f.config()).gateway.unmanageable).toBe(true);
});
