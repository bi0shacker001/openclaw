import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyManagedNodeRole,
  parseManagedNodeConversionRequest,
  prepareManagedNodeConversion,
} from "./managed-node-conversion.ts";
const id = "93438421-154a-4107-9abe-77a1851b03ae";
const workspace = "/home/fixture/workspace";
const base = {
  env: { OPENCLAW_GATEWAY_TOKEN: "synthetic-token", OPENCLAW_WORKSPACE_DIR: workspace },
  localWorkspacePath: workspace,
  platform: "linux" as const,
  account: { username: "fixture", uid: 1000, gid: 1000 },
  uid: 1000,
  gid: 1000,
  inspectWorkspace: (path: string) => ({
    realPath: path,
    directory: true,
    uid: 1000,
    gid: 1000,
    mode: 0o40700,
  }),
};
const manage = parseManagedNodeConversionRequest({
  requestId: id,
  expectedMode: "ordinary",
  mode: "managed",
  agentId: "fixture",
});
test("existing service account and local workspace are preserved in both directions", () => {
  const role = prepareManagedNodeConversion(manage, base);
  const env = applyManagedNodeRole(base.env, role);
  assert.equal(env.OPENCLAW_PERSONA_ID, "fixture");
  assert.equal(env.OPENCLAW_PERSONA_WORKSPACE, workspace);
  assert.equal(env.OPENCLAW_GATEWAY_TOKEN, "synthetic-token");
  const ordinary = prepareManagedNodeConversion(
    parseManagedNodeConversionRequest({
      requestId: id,
      expectedMode: "managed",
      mode: "ordinary",
      agentId: "fixture",
    }),
    { ...base, env },
  );
  assert.deepEqual(applyManagedNodeRole(env, ordinary), {
    ...base.env,
    OPENCLAW_NODE_CONVERTED_ROLE: "ordinary",
  });
});
test("remote cannot select a path or user", () => {
  for (const key of ["workspacePath", "user", "uid", "credentials", "commands"])
    assert.throws(() => parseManagedNodeConversionRequest({ ...manage, [key]: "remote" }));
});
test("wrong previous mode, role or user is refused", () => {
  assert.throws(
    () =>
      prepareManagedNodeConversion({ ...manage, mode: "ordinary", expectedMode: "managed" }, base),
    /Node mode changed/,
  );
  assert.throws(() => prepareManagedNodeConversion(manage, { ...base, uid: 0 }), /non-root/);
  assert.throws(
    () =>
      prepareManagedNodeConversion(manage, {
        ...base,
        env: { OPENCLAW_PERSONA_ID: "fixture", OPENCLAW_PERSONA_WORKER_TYPE: "persona" },
      }),
    /exact existing persona/,
  );
});
test("wrong workspace ownership, symlink, or mode fails", () => {
  for (const change of [
    { uid: 0 },
    { mode: 0o40755 },
    { realPath: "/elsewhere" },
    { directory: false },
  ])
    assert.throws(
      () =>
        prepareManagedNodeConversion(manage, {
          ...base,
          inspectWorkspace: (path) => ({ ...base.inspectWorkspace(path), ...change }),
        }),
      /workspace must be private/,
    );
});
test("downgrade must name actual bound persona", () => {
  const env = applyManagedNodeRole(base.env, prepareManagedNodeConversion(manage, base));
  assert.throws(
    () =>
      prepareManagedNodeConversion(
        { ...manage, expectedMode: "managed", mode: "ordinary", agentId: "wrong" },
        { ...base, env },
      ),
    /exact existing managed persona/,
  );
});

test("adopts the exact legacy persona without weakening its SELinux isolation", () => {
  const env = {
    ...base.env,
    OPENCLAW_PERSONA_ID: "fixture",
    OPENCLAW_PERSONA_USER: "fixture",
    OPENCLAW_PERSONA_WORKSPACE: workspace,
    OPENCLAW_PERSONA_WORKER_TYPE: "persona",
    OPENCLAW_PERSONA_CONTEXT: "system_u:system_r:openclaw_t:s0",
    OPENCLAW_PERSONA_WORKSPACE_CONTEXT: "system_u:object_r:openclaw_workspace_t:s0",
  };
  const role = prepareManagedNodeConversion(manage, { ...base, env });
  const next = applyManagedNodeRole(env, role);
  assert.equal(next.OPENCLAW_PERSONA_WORKER_TYPE, "managed");
  assert.equal(next.OPENCLAW_PERSONA_ISOLATION, "selinux");
  assert.equal(next.OPENCLAW_PERSONA_CONTEXT, env.OPENCLAW_PERSONA_CONTEXT);
  assert.equal(next.OPENCLAW_PERSONA_WORKSPACE_CONTEXT, env.OPENCLAW_PERSONA_WORKSPACE_CONTEXT);
  assert.equal(next.OPENCLAW_PERSONA_WORKSPACE, workspace);
  assert.equal(next.OPENCLAW_GATEWAY_TOKEN, "synthetic-token");
  for (const change of [
    { OPENCLAW_PERSONA_ID: "other" },
    { OPENCLAW_PERSONA_USER: "other" },
    { OPENCLAW_PERSONA_CONTEXT: undefined },
    { OPENCLAW_PERSONA_ISOLATION: "account" },
  ]) {
    assert.throws(() =>
      prepareManagedNodeConversion(manage, { ...base, env: { ...env, ...change } }),
    );
  }
});

test("initializes a never-used ordinary node's exact private local workspace during conversion", (t) => {
  if (process.platform !== "linux" || userInfo().uid === 0 || userInfo().gid === 0) {
    t.skip("requires a non-root Linux service account");
    return;
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openclaw-managed-workspace-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(state, { mode: 0o700 });
  const workspace = join(state, "workspace");
  const context = { env: {}, localWorkspacePath: workspace };
  const role = prepareManagedNodeConversion(manage, context);
  assert.equal(role.workspacePath, workspace);
  assert.equal(statSync(workspace).mode & 0o777, 0o700);
  assert.equal(statSync(workspace).uid, userInfo().uid);
  assert.deepEqual(prepareManagedNodeConversion(manage, context), role);

  const publicParent = join(root, "public");
  mkdirSync(publicParent, { mode: 0o755 });
  assert.throws(
    () =>
      prepareManagedNodeConversion(manage, {
        ...context,
        localWorkspacePath: join(publicParent, "workspace"),
      }),
    /private service-owned directory/,
  );
  const nested = join(publicParent, "private");
  mkdirSync(nested, { mode: 0o700 });
  // An unsafe ancestor is rejected even if the immediate parent is private.
  // Explicit chmod avoids inheriting a restrictive process umask.
  chmodSync(publicParent, 0o777);
  assert.throws(
    () =>
      prepareManagedNodeConversion(manage, {
        ...context,
        localWorkspacePath: join(nested, "workspace"),
      }),
    /unsafe ancestor/,
  );
  const alias = join(root, "alias");
  symlinkSync(state, alias);
  assert.throws(
    () =>
      prepareManagedNodeConversion(manage, {
        ...context,
        localWorkspacePath: join(alias, "missing"),
      }),
    /private service-owned directory/,
  );
});
