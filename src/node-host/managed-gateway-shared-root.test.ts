import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANAGED_GATEWAY_SHARED_ROOT_ENV, resolveManagedGatewaySharedRoot } from "./managed-gateway-shared-root.js";

describe("managed Gateway shared root", () => {
  let root: string;
  let shared: string;
  let workspace: string;
  let state: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "managed-gateway-shared-"));
    shared = path.join(root, "shared");
    workspace = path.join(root, "workspace");
    state = path.join(root, "state");
    await Promise.all([mkdir(shared), mkdir(workspace), mkdir(state)]);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const resolve = (value?: string) => resolveManagedGatewaySharedRoot({
    env: value === undefined ? {} : { [MANAGED_GATEWAY_SHARED_ROOT_ENV]: value },
    privatePaths: [workspace, state],
  });
  it("does not infer a shared root and accepts an explicit existing separate directory", () => {
    expect(resolve()).toBeUndefined();
    expect(resolve(shared)).toBe(shared);
  });
  it("refuses missing roots, relative paths, and private ancestors or descendants", async () => {
    const nested = path.join(workspace, "nested");
    await mkdir(nested);
    for (const value of ["", "relative", "/", root, workspace, nested, state, path.join(root, "missing")]) {
      expect(() => resolve(value)).toThrow("Managed Gateway shared root");
    }
  });
  it("refuses a symlink rather than silently sharing another directory", async () => {
    const alias = path.join(root, "alias");
    await symlink(shared, alias, "dir");
    expect(() => resolve(alias)).toThrow("Managed Gateway shared root");
  });
});
