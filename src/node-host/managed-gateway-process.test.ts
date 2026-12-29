import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildManagedGatewayEnv,
  MANAGED_GATEWAY_PROFILE_ENV,
  MANAGED_GATEWAY_RUN_ARGS,
  resolveManagedGatewayLaunch,
  startManagedGatewayProcess,
} from "./managed-gateway-process.js";

const HOME = "/home/synthetic";
const homedir = () => HOME;
const nodeServiceEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  HOME,
  OPENCLAW_SERVICE_MARKER: "openclaw",
  OPENCLAW_SERVICE_KIND: "node",
  [MANAGED_GATEWAY_PROFILE_ENV]: "managed",
  ...extra,
});

describe("resolveManagedGatewayLaunch", () => {
  it("is a no-op without the service-owned opt-in", () => {
    expect(resolveManagedGatewayLaunch({ HOME }, homedir)).toBeUndefined();
    expect(
      resolveManagedGatewayLaunch({ HOME, OPENCLAW_SERVICE_KIND: "node" }, homedir),
    ).toBeUndefined();
  });

  it("accepts a nondefault profile from the node service", () => {
    expect(resolveManagedGatewayLaunch(nodeServiceEnv(), homedir, () => true)).toEqual({
      profile: "managed",
    });
  });

  it("rejects an ordinary node even with a node service marker", () => {
    expect(() => resolveManagedGatewayLaunch(nodeServiceEnv(), homedir, () => false)).toThrow(
      MANAGED_GATEWAY_PROFILE_ENV,
    );
  });

  it.each([
    ["the default profile", { [MANAGED_GATEWAY_PROFILE_ENV]: "default" }],
    ["a blank profile", { [MANAGED_GATEWAY_PROFILE_ENV]: "" }],
    ["an invalid profile", { [MANAGED_GATEWAY_PROFILE_ENV]: "../escape" }],
    ["a padded profile", { [MANAGED_GATEWAY_PROFILE_ENV]: " managed" }],
    ["the node's own profile", { OPENCLAW_PROFILE: "Managed" }],
    ["the node's own state dir", { OPENCLAW_STATE_DIR: `${HOME}/.openclaw-managed` }],
    ["the node's own config", { OPENCLAW_CONFIG_PATH: `${HOME}/.openclaw-managed/openclaw.json` }],
  ])("rejects %s", (_name, extra) => {
    expect(() => resolveManagedGatewayLaunch(nodeServiceEnv(extra), homedir, () => true)).toThrow(
      MANAGED_GATEWAY_PROFILE_ENV,
    );
  });
});

describe("buildManagedGatewayEnv", () => {
  it("selects the native profile and drops parent identity and service overrides", () => {
    const env = buildManagedGatewayEnv(
      nodeServiceEnv({
        PATH: "/usr/bin",
        OPENCLAW_PROFILE: "node-parent",
        OPENCLAW_STATE_DIR: "/parent/state",
        OPENCLAW_CONFIG_PATH: "/parent/openclaw.json",
        OPENCLAW_GATEWAY_PORT: "18789",
        OPENCLAW_GATEWAY_URL: "wss://parent",
        OPENCLAW_GATEWAY_TOKEN: "parent-token",
        OPENCLAW_GATEWAY_PASSWORD: "parent-password", // pragma: allowlist secret
        openclaw_workspace_dir: "/parent/workspace",
        OPENCLAW_SYSTEMD_UNIT: "openclaw-node",
        OPENCLAW_NO_AUTO_UPDATE: "0",
      }),
      { profile: "managed" },
      4242,
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME,
      OPENCLAW_PROFILE: "managed",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_CLI_RESPAWN_PARENT: "4242",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_MANAGED_GATEWAY_CHILD: "1",
    });
    for (const key of [
      MANAGED_GATEWAY_PROFILE_ENV,
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_GATEWAY_PORT",
      "OPENCLAW_GATEWAY_URL",
      "OPENCLAW_GATEWAY_TOKEN",
      "OPENCLAW_GATEWAY_PASSWORD",
      "openclaw_workspace_dir",
      "OPENCLAW_SERVICE_MARKER",
      "OPENCLAW_SERVICE_KIND",
      "OPENCLAW_SYSTEMD_UNIT",
    ]) {
      expect(env).not.toHaveProperty(key);
    }
  });
});

describe("startManagedGatewayProcess", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-gateway-test-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const launch = { profile: "managed" };
  const synthetic = (script: string) => () => ({
    command: process.execPath,
    args: ["-e", script],
    cwd: dir,
  });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("launches the native loopback gateway run without bypass flags", async () => {
    const resolveInvocation = vi.fn(synthetic("setInterval(() => {}, 1000)"));
    const handle = await startManagedGatewayProcess({
      launch,
      onUnexpectedExit: vi.fn(),
      resolveInvocation: resolveInvocation as never,
    });
    try {
      expect(resolveInvocation).toHaveBeenCalledTimes(1);
      expect(resolveInvocation).toHaveBeenCalledWith([...MANAGED_GATEWAY_RUN_ARGS]);
      const args = resolveInvocation.mock.calls[0]![0] as string[];
      expect(args.join(" ")).toBe("gateway run --bind loopback --tailscale off");
      for (const forbidden of ["--allow-unconfigured", "--force", "--token", "--password"]) {
        expect(args).not.toContain(forbidden);
      }
    } finally {
      await handle.stop();
    }
  });

  it("gives the child its own profile environment", async () => {
    const out = path.join(dir, "env.json");
    const script = `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); setInterval(() => {}, 1000)`;
    const handle = await startManagedGatewayProcess({
      launch,
      env: nodeServiceEnv({ OPENCLAW_STATE_DIR: "/parent/state", OPENCLAW_GATEWAY_TOKEN: "t" }),
      onUnexpectedExit: vi.fn(),
      resolveInvocation: synthetic(script) as never,
    });
    try {
      await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
      const env = JSON.parse(fs.readFileSync(out, "utf8")) as Record<string, string>;
      expect(env.OPENCLAW_PROFILE).toBe("managed");
      expect(env.OPENCLAW_NO_AUTO_UPDATE).toBe("1");
      expect(env.OPENCLAW_STATE_DIR).toBeUndefined();
      expect(env.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
      expect(env.OPENCLAW_SERVICE_MARKER).toBeUndefined();
    } finally {
      await handle.stop();
    }
  });

  it("rejects startup when the process cannot be spawned", async () => {
    const onUnexpectedExit = vi.fn();
    await expect(
      startManagedGatewayProcess({
        launch,
        onUnexpectedExit,
        resolveInvocation: (() => ({
          command: path.join(dir, "missing-binary"),
          args: [],
          cwd: dir,
        })) as never,
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(onUnexpectedExit).not.toHaveBeenCalled();
  });

  it("reports an unexpected exit once and not after stop", async () => {
    const onUnexpectedExit = vi.fn();
    const handle = await startManagedGatewayProcess({
      launch,
      onUnexpectedExit,
      resolveInvocation: synthetic("process.exit(3)") as never,
    });
    await vi.waitFor(() => expect(onUnexpectedExit).toHaveBeenCalledTimes(1));
    expect(onUnexpectedExit.mock.calls[0]![0].message).toContain("code 3");
    await handle.stop();
    await handle.stop();
    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
  });

  it("stops a cooperative child with SIGTERM without reporting an unexpected exit", async () => {
    const ready = path.join(dir, "ready");
    const onUnexpectedExit = vi.fn();
    const handle = await startManagedGatewayProcess({
      launch,
      onUnexpectedExit,
      resolveInvocation: synthetic(
        `require("fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000)`,
      ) as never,
    });
    await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true));
    const pid = Number(fs.readFileSync(ready, "utf8"));
    await handle.stop();
    expect(alive(pid)).toBe(false);
    expect(onUnexpectedExit).not.toHaveBeenCalled();
  });

  it("escalates to SIGKILL within the bound when SIGTERM is ignored", async () => {
    const ready = path.join(dir, "ready");
    const handle = await startManagedGatewayProcess({
      launch,
      onUnexpectedExit: vi.fn(),
      stopTimeoutMs: 300,
      resolveInvocation: synthetic(
        `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000)`,
      ) as never,
    });
    await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true));
    const pid = Number(fs.readFileSync(ready, "utf8"));
    const startedAt = Date.now();
    await handle.stop();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(alive(pid)).toBe(false);
  });
});
