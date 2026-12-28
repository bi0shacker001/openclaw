import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveWorkerPlacementDestination } from "./placement-destination.js";

const a = "a".repeat(64),
  b = "b".repeat(64);
const cfg: OpenClawConfig = {
  cloudWorkers: {
    requiredProfile: "primary",
    profiles: {
      primary: { provider: "device", settings: { device: a } },
      secondary: { provider: "device", settings: { device: b } },
    },
    requiredAgentDevices: {
      main: { profileId: "primary", deviceId: a },
      secondary: { profileId: "secondary", deviceId: b },
    },
  },
};
const owner = {
  agentId: "secondary",
  storageOwnerAgentId: "secondary",
  sessionKey: "agent:secondary:main",
};

describe("required mapped dispatch destination", () => {
  it("defaults to exact named profile instead of shared scalar or project selection", () => {
    expect(resolveWorkerPlacementDestination({ cfg, owner })).toEqual({
      ok: true,
      value: { profileId: "secondary" },
    });
    expect(
      resolveWorkerPlacementDestination({
        cfg,
        owner: { agentId: "main", storageOwnerAgentId: "main", sessionKey: "agent:main:main" },
      }),
    ).toEqual({ ok: true, value: { profileId: "primary" } });
  });
  it("refuses mixed/missing owner and alternate explicit device or profile", () => {
    for (const input of [
      { cfg },
      { cfg, owner: { ...owner, storageOwnerAgentId: "main" } },
      { cfg, owner, deviceId: b },
      { cfg, owner, profileId: "primary" },
    ]) {
      expect(resolveWorkerPlacementDestination(input).ok).toBe(false);
    }
  });
  it("retains legacy named required profile", () => {
    const legacy = { cloudWorkers: { ...cfg.cloudWorkers, requiredAgentDevices: undefined } };
    expect(resolveWorkerPlacementDestination({ cfg: legacy })).toEqual({
      ok: true,
      value: { profileId: "primary" },
    });
  });
});
