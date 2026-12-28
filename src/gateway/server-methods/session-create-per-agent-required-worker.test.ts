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
    expect(prepared).toEqual({ requiredProfile: "secondary", requiredDeviceId: b, automaticEmptyWorkspace: true });
    expect(p).toMatchObject({ worktree: true, worktreeSource: "empty" });
    expect(() => assertRequiredWorkerSessionCreateCurrent(cfg, "secondary", p, "secondary", b)).not.toThrow();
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
    expect(() => assertRequiredWorkerSessionCreateCurrent(changed, "secondary", p, "secondary", b)).toThrow();
  });
});
