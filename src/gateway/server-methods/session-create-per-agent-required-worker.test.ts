import { describe, expect, it } from "vitest";
import type { SessionsCreateParams } from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  assertRequiredWorkerSessionCreateCurrent,
  prepareRequiredWorkerSessionCreate,
} from "./session-create-required-worker.js";

const a = "a".repeat(64);
const b = "b".repeat(64);
const cfg: OpenClawConfig = {
  cloudWorkers: {
    requiredProfile: "primary",
    requiredAgentDevices: {
      main: { profileId: "primary", deviceId: a },
      secondary: { profileId: "secondary", deviceId: b },
    },
    profiles: {
      primary: { provider: "device", settings: { device: a } },
      secondary: { provider: "device", settings: { device: b } },
    },
  },
};

describe("staged mapped session creation preflight", () => {
  it("uses selected canonical roster owner before changing workspace selection", () => {
    const p: SessionsCreateParams = {};
    const prepared = prepareRequiredWorkerSessionCreate(p, cfg, "secondary");
    expect(prepared).toEqual({
      requiredProfile: "secondary",
      requiredDeviceId: b,
      automaticEmptyWorkspace: true,
    });
    expect(p).toMatchObject({ worktree: true, worktreeSource: "empty" });
    expect(() =>
      assertRequiredWorkerSessionCreateCurrent(cfg, "secondary", p, "secondary", b),
    ).not.toThrow();
  });
  it("refuses unowned or wrong destination creation without altering request", () => {
    for (const [agentId, value] of [
      [undefined, {}],
      ["developer", {}],
      ["secondary", { profileId: "primary" }],
      ["secondary", { autoDevice: true }],
    ] as const) {
      const request: SessionsCreateParams = { ...value };
      expect(prepareRequiredWorkerSessionCreate(request, cfg, agentId).error).toBeDefined();
      expect(request).toEqual(value);
    }
  });
  it("refuses recheck when same profile changes device", () => {
    const p: SessionsCreateParams = {};
    prepareRequiredWorkerSessionCreate(p, cfg, "secondary");
    const changed = structuredClone(cfg);
    changed.cloudWorkers!.requiredAgentDevices!.secondary.deviceId = "c".repeat(64);
    changed.cloudWorkers!.profiles!.secondary.settings!.device = "c".repeat(64);
    expect(() =>
      assertRequiredWorkerSessionCreateCurrent(changed, "secondary", p, "secondary", b),
    ).toThrow();
  });
});

describe("persistent persona session creation", () => {
  const workspacePath = "/srv/agents/secondary/workspace";
  const persistentCfg: OpenClawConfig = {
    cloudWorkers: {
      requiredAgentDevices: {
        main: {
          profileId: "primary",
          deviceId: a,
          workspacePath: "/srv/agents/primary/workspace",
        },
        secondary: { profileId: "secondary", deviceId: b, workspacePath },
      },
      profiles: cfg.cloudWorkers!.profiles!,
    },
  };
  it("defaults a normal conversation to the exact persona workspace rather than an empty git checkout", () => {
    const p: SessionsCreateParams = { message: "hello" };
    const result = prepareRequiredWorkerSessionCreate(p, persistentCfg, "secondary");
    expect(result).toEqual({
      requiredProfile: "secondary",
      requiredDeviceId: b,
      requiredWorkspacePath: workspacePath,
      automaticEmptyWorkspace: false,
    });
    expect(p).toEqual({ message: "hello", deviceFolder: { deviceId: b, path: workspacePath } });
    expect(() =>
      assertRequiredWorkerSessionCreateCurrent(
        persistentCfg,
        "secondary",
        p,
        "secondary",
        b,
        workspacePath,
      ),
    ).not.toThrow();
  });
  it("keeps explicit fresh managed and registered repository choices on the required device", () => {
    for (const selection of [
      { worktree: true, worktreeSource: "empty" as const },
      { projectId: "developer-project" },
    ]) {
      const p: SessionsCreateParams = { ...selection };
      const result = prepareRequiredWorkerSessionCreate(p, persistentCfg, "secondary");
      expect(result.error).toBeUndefined();
      expect(result.requiredProfile).toBe("secondary");
      expect(p.deviceFolder).toBeUndefined();
      expect(p).toMatchObject(selection);
    }
  });
  it("rejects arbitrary devices, paths, conflicting sources and upload initializations without mutating requests", () => {
    const cases: SessionsCreateParams[] = [
      { deviceFolder: { deviceId: a, path: workspacePath } },
      { deviceFolder: { deviceId: b, path: "/srv/agents/primary/workspace" } },
      { deviceFolder: { deviceId: b, path: workspacePath }, worktree: true },
      { deviceId: b },
      { autoDevice: true },
      { profileId: "primary" },
      {
        attachments: [{ type: "image", mimeType: "image/png", content: "AA==" }],
      } as SessionsCreateParams,
    ];
    for (const original of cases) {
      const p = structuredClone(original);
      expect(prepareRequiredWorkerSessionCreate(p, persistentCfg, "secondary").error).toBeDefined();
      expect(p).toEqual(original);
    }
  });
  it("refuses any path change during admission even on the same signed device and profile", () => {
    const p: SessionsCreateParams = {};
    prepareRequiredWorkerSessionCreate(p, persistentCfg, "secondary");
    const changed = structuredClone(persistentCfg);
    changed.cloudWorkers!.requiredAgentDevices!.secondary.workspacePath =
      "/srv/agents/secondary/other";
    expect(() =>
      assertRequiredWorkerSessionCreateCurrent(
        changed,
        "secondary",
        p,
        "secondary",
        b,
        workspacePath,
      ),
    ).toThrow();
  });
});
