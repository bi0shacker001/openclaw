import assert from "node:assert/strict";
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
    /separately configured/,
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
