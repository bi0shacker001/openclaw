import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveProfileGatewayPort } from "../cli/profile-utils.js";
import { commissionManagedGatewayProfile } from "./managed-gateway-profile-commission.js";
import { prepareManagedNodeConversion } from "./managed-node-conversion.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
async function fixture() {
  const home = await fs.realpath(tempDirs.make("managed-profile-commission-"));
  const workspacePath = path.join(home, "workspace");
  await fs.mkdir(workspacePath, { mode: 0o700 });
  const env = {
    HOME: home,
    OPENCLAW_STATE_DIR: path.join(home, ".openclaw"),
    OPENCLAW_GATEWAY_TOKEN: "synthetic-parent-token",
  };
  return { home, workspacePath, env };
}

it("commissions an exact private native child profile without copying the parent token; reuses it byte-for-byte", async () => {
  const f = await fixture();
  const input = { ...f, agentId: "synthetic" };
  const profile = await commissionManagedGatewayProfile(input);
  expect(profile).toBe("managed-synthetic");
  const configPath = path.join(f.home, ".openclaw-managed-synthetic/openclaw.json");
  const raw = await fs.readFile(configPath, "utf8");
  const config = JSON.parse(raw);
  expect(config.gateway).toMatchObject({
    mode: "local",
    bind: "loopback",
    port: resolveProfileGatewayPort(profile),
    auth: { mode: "token" },
  });
  expect(config.agents.entries.synthetic.workspace).toBe(f.workspacePath);
  expect(config.gateway.auth.token).toHaveLength(43);
  expect(raw).not.toContain("synthetic-parent-token");
  expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
  await expect(commissionManagedGatewayProfile(input)).resolves.toBe(profile);
  expect(await fs.readFile(configPath, "utf8")).toBe(raw);
});

it("never replaces a different existing native child profile or unrelated prior state", async () => {
  const f = await fixture();
  const profile = await commissionManagedGatewayProfile({ ...f, agentId: "first" });
  const profileDir = path.join(f.home, ".openclaw-managed-first");
  const configPath = path.join(profileDir, "openclaw.json");
  const original = await fs.readFile(configPath, "utf8");
  await expect(
    commissionManagedGatewayProfile({ ...f, agentId: "second", preferredProfile: profile }),
  ).rejects.toThrow("not changed");
  expect(await fs.readFile(configPath, "utf8")).toBe(original);
  const orphan = path.join(f.home, ".openclaw-managed-orphan");
  await fs.mkdir(orphan, { mode: 0o700 });
  await fs.writeFile(path.join(orphan, "existing"), "keep");
  await expect(commissionManagedGatewayProfile({ ...f, agentId: "orphan" })).rejects.toThrow(
    "not changed",
  );
  expect(await fs.readFile(path.join(orphan, "existing"), "utf8")).toBe("keep");
});

it("refuses the node's own state and nonprivate workspaces", async () => {
  const f = await fixture();
  await expect(
    commissionManagedGatewayProfile({ ...f, agentId: "synthetic", preferredProfile: "default" }),
  ).rejects.toThrow("nondefault");
  const same = { ...f.env, OPENCLAW_PROFILE: "managed-synthetic" };
  await expect(
    commissionManagedGatewayProfile({ ...f, env: same, agentId: "synthetic" }),
  ).rejects.toThrow("own state");
  await fs.chmod(f.workspacePath, 0o755);
  await expect(commissionManagedGatewayProfile({ ...f, agentId: "synthetic" })).rejects.toThrow(
    "private workspace",
  );
});

it("uses an ordinary symlinked service home without aliasing the node state", async () => {
  const f = await fixture();
  const alias = path.join(f.home, "service-home");
  const actual = path.join(f.home, "actual-home");
  await fs.mkdir(actual, { mode: 0o700 });
  await fs.symlink(actual, alias, "dir");
  const env = { HOME: alias, OPENCLAW_STATE_DIR: path.join(alias, ".openclaw") };
  await expect(
    commissionManagedGatewayProfile({ agentId: "synthetic", workspacePath: f.workspacePath, env }),
  ).resolves.toBe("managed-synthetic");
  expect(
    await fs.stat(path.join(actual, ".openclaw-managed-synthetic/openclaw.json")),
  ).toMatchObject({ size: expect.any(Number) });
});

it("does not adopt or rewrite a Gateway that refuses takeover", async () => {
  const f = await fixture();
  const input = { ...f, agentId: "synthetic" };
  const profile = await commissionManagedGatewayProfile(input);
  const configPath = path.join(f.home, ".openclaw-" + profile, "openclaw.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  config.gateway.unmanageable = true;
  const optedOut = JSON.stringify(config, null, 2);
  await fs.writeFile(configPath, optedOut);
  await expect(commissionManagedGatewayProfile(input)).rejects.toThrow("refuses managed takeover");
  expect(await fs.readFile(configPath, "utf8")).toBe(optedOut);
});

it("commissions a never-used ordinary node after conversion initializes its local workspace", async () => {
  const f = await fixture();
  await fs.mkdir(f.env.OPENCLAW_STATE_DIR, { mode: 0o700 });
  const workspacePath = path.join(f.env.OPENCLAW_STATE_DIR, "workspace");
  const role = prepareManagedNodeConversion(
    {
      requestId: "93438421-154a-4107-9abe-77a1851b03ae",
      expectedMode: "ordinary",
      mode: "managed",
      agentId: "synthetic",
    },
    { env: f.env, localWorkspacePath: workspacePath },
  );
  expect(role).toMatchObject({ mode: "managed", agentId: "synthetic", workspacePath });
  expect((await fs.stat(workspacePath)).mode & 0o777).toBe(0o700);
  const profile = await commissionManagedGatewayProfile({
    agentId: role.agentId!,
    workspacePath: role.workspacePath,
    env: f.env,
  });
  const config = JSON.parse(
    await fs.readFile(path.join(f.home, `.openclaw-${profile}/openclaw.json`), "utf8"),
  );
  expect(config.agents.entries.synthetic.workspace).toBe(workspacePath);
  expect(config.gateway).toMatchObject({ mode: "local", bind: "loopback" });
});
