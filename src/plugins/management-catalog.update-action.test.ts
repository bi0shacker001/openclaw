import { describe, expect, it } from "vitest";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveInstalledPluginUpdateAction } from "./management-catalog.js";

const env = {} as NodeJS.ProcessEnv;

function resolve(installRecord: PluginInstallRecord | undefined, pluginId = "demo") {
  return resolveInstalledPluginUpdateAction({
    pluginId,
    installOwner: pluginId,
    installRecord,
    enabled: false,
    env,
  });
}

describe("resolveInstalledPluginUpdateAction", () => {
  it("retains the authored npm spec and expected plugin id", () => {
    expect(
      resolve({ source: "npm", spec: "demo-plugin@1.2.3", resolvedName: "demo-plugin" }),
    ).toEqual({
      mode: "update",
      enable: false,
      source: "npm",
      spec: "demo-plugin@1.2.3",
      expectedPluginId: "demo",
    });
    expect(resolve({ source: "npm", spec: "@scope/demo@beta" })).toEqual({
      mode: "update",
      enable: false,
      source: "npm",
      spec: "@scope/demo@beta",
      expectedPluginId: "demo",
    });
  });

  it("has no update for unsupported or mismatched npm records", () => {
    expect(resolve({ source: "npm" })).toBeUndefined();
    expect(resolve({ source: "npm", spec: "https://example.test/demo.tgz" })).toBeUndefined();
    expect(resolve({ source: "npm", spec: "demo@^1.0.0" })).toBeUndefined();
    expect(resolve({ source: "npm", spec: "demo@1.0.0", resolvedName: "other" })).toBeUndefined();
  });

  it("has no update for untracked Git, path, archive, marketplace, or missing records", () => {
    for (const source of ["git", "path", "archive", "marketplace"] as const) {
      expect(resolve({ source, spec: "demo" })).toBeUndefined();
    }
    expect(resolve(undefined)).toBeUndefined();
  });

  it("retains the exact tracked Git source, branch, identity and enabled state", () => {
    const commit = "a".repeat(40);
    expect(
      resolve({
        source: "git",
        spec: "git:owner/demo@main",
        gitUrl: "https://github.com/owner/demo.git",
        gitRef: "main",
        gitCommit: commit,
      }),
    ).toEqual({
      mode: "update",
      source: "git",
      spec: "git:owner/demo@main",
      expectedPluginId: "demo",
      enable: false,
    });
    expect(
      resolve({
        source: "git",
        spec: "git:ssh://git@git.example.test/demo.git#main",
        gitUrl: "ssh://git@git.example.test/demo.git",
        gitRef: "main",
        gitCommit: commit,
      })?.source,
    ).toBe("git");
    expect(
      resolve({
        source: "git",
        spec: `git:owner/demo@${commit}`,
        gitUrl: "https://github.com/owner/demo.git",
        gitRef: commit,
        gitCommit: commit,
      })?.source,
    ).toBe("git");
  });

  it("does not project unverified, substituted, local, or credential-bearing Git sources", () => {
    const commit = "a".repeat(40);
    const record = {
      source: "git",
      spec: "git:owner/demo@main",
      gitUrl: "https://github.com/owner/demo.git",
      gitRef: "main",
      gitCommit: commit,
    } as const;
    for (const changed of [
      { ...record, gitUrl: "https://github.com/other/demo.git" },
      { ...record, gitRef: "other" },
      { ...record, gitCommit: "unknown" },
      { ...record, spec: `git:owner/demo@${commit}`, gitRef: commit, gitCommit: "b".repeat(40) },
      { ...record, spec: "git:file:///tmp/demo.git#main", gitUrl: "file:///tmp/demo.git" },
      {
        ...record,
        spec: "git:https://token@example.test/demo.git#main",
        gitUrl: "https://token@example.test/demo.git",
      },
      {
        ...record,
        spec: "git:https://example.test/demo.git?token=value#main",
        gitUrl: "https://example.test/demo.git?token=value",
      },
    ]) {
      expect(resolve(changed)).toBeUndefined();
    }
  });

  it("requires the install record owner to be the exact plugin", () => {
    expect(
      resolveInstalledPluginUpdateAction({
        pluginId: "demo",
        installOwner: "other",
        installRecord: { source: "npm", spec: "demo@1.0.0" },
        enabled: true,
        env,
      }),
    ).toBeUndefined();
  });

  it("preserves the authored ClawHub version, not the resolved one", () => {
    expect(
      resolve({
        source: "clawhub",
        spec: "clawhub:demo@2.0.0",
        clawhubPackage: "demo",
        version: "2.0.0",
      }),
    ).toEqual({
      mode: "update",
      enable: false,
      source: "clawhub",
      packageName: "demo",
      version: "2.0.0",
      expectedPluginId: "demo",
    });
    expect(
      resolve({
        source: "clawhub",
        spec: "clawhub:demo",
        clawhubPackage: "demo",
        version: "3.1.0",
      }),
    ).toEqual({
      mode: "update",
      enable: false,
      source: "clawhub",
      packageName: "demo",
      expectedPluginId: "demo",
    });
  });

  it("rejects ClawHub records for another registry or package", () => {
    expect(
      resolve({
        source: "clawhub",
        clawhubPackage: "demo",
        clawhubUrl: "https://other-registry.example.test",
      }),
    ).toBeUndefined();
    expect(
      resolve({ source: "clawhub", spec: "clawhub:other@1.0.0", clawhubPackage: "demo" }),
    ).toBeUndefined();
    expect(resolve({ source: "clawhub", spec: "clawhub:demo@1.0.0" })).toBeUndefined();
  });

  it("accepts a ClawHub record whose registry matches the configured one", () => {
    const configured = {
      OPENCLAW_CLAWHUB_URL: "https://registry.example.test/",
    } as NodeJS.ProcessEnv;
    expect(
      resolveInstalledPluginUpdateAction({
        pluginId: "demo",
        installOwner: "demo",
        installRecord: {
          source: "clawhub",
          clawhubPackage: "demo",
          clawhubUrl: "https://registry.example.test",
        },
        enabled: false,
        env: configured,
      }),
    ).toEqual({
      mode: "update",
      enable: false,
      source: "clawhub",
      packageName: "demo",
      expectedPluginId: "demo",
    });
  });
});
