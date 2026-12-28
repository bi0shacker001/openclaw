import { describe, expect, it } from "vitest";
import { requiredWorkerHelperError } from "../config/required-worker-profile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  assertMappedWorkerInferenceAuthority,
  captureMappedWorkerInferenceAuthority,
} from "./required-worker-inference-authority.js";

const a = "a".repeat(64),
  b = "b".repeat(64);
const config: OpenClawConfig = {
  cloudWorkers: {
    profiles: {
      first: { provider: "device", settings: { device: a, inference: "gateway" } },
      second: { provider: "device", settings: { device: b, inference: "gateway" } },
    },
    requiredAgentDevices: {
      main: { profileId: "first", deviceId: a },
      secondary: { profileId: "second", deviceId: b },
    },
  },
};
const owner = {
  agentId: "secondary",
  storageOwnerAgentId: "secondary",
  sessionKey: "agent:secondary:dashboard:test",
};
const identity = { ...owner, sessionId: "session-b" };
describe("mapped worker model authorization", () => {
  it("admits the exact live source only and rejects a forged generic helper callback", () => {
    let current = structuredClone(config);
    let live = true;
    let sameOwner = true;
    const mint = () =>
      captureMappedWorkerInferenceAuthority({
        config,
        getConfig: () => current,
        owner: () => (sameOwner ? owner : undefined),
        identity,
        profileId: "second",
        deviceId: b,
        assertTurnCurrent: () => {
          if (!live) {
            throw new Error("turn released");
          }
        },
      });
    const authority = mint();
    expect(assertMappedWorkerInferenceAuthority(authority, config, owner.agentId, identity)).toBe(
      true,
    );
    expect(
      assertMappedWorkerInferenceAuthority({ assertCurrent() {} }, config, owner.agentId),
    ).toBe(false);
    expect(requiredWorkerHelperError(config, true)).toBeDefined();
    expect(() =>
      assertMappedWorkerInferenceAuthority(authority, config, "main", identity),
    ).toThrow();
    expect(() =>
      assertMappedWorkerInferenceAuthority(authority, config, owner.agentId, {
        ...identity,
        sessionId: "other",
      }),
    ).toThrow();
    current.cloudWorkers!.profiles!.second!.settings = { device: a };
    expect(() =>
      assertMappedWorkerInferenceAuthority(authority, config, owner.agentId, identity),
    ).toThrow();
    current = structuredClone(config);
    live = false;
    expect(() =>
      assertMappedWorkerInferenceAuthority(authority, config, owner.agentId, identity),
    ).toThrow(/turn released/);
    live = true;
    sameOwner = false;
    expect(() =>
      assertMappedWorkerInferenceAuthority(authority, config, owner.agentId, identity),
    ).toThrow();
  });
  it("does not mint a capability with mixed storage owner or wrong device", () => {
    for (const change of [
      { deviceId: a },
      { owner: () => ({ ...owner, storageOwnerAgentId: "main" }) },
    ]) {
      expect(() =>
        captureMappedWorkerInferenceAuthority({
          config,
          getConfig: () => config,
          owner: () => owner,
          identity,
          profileId: "second",
          deviceId: b,
          assertTurnCurrent() {},
          ...change,
        }),
      ).toThrow();
    }
  });
});
