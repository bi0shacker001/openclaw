import { describe, expect, it } from "vitest";
import {
  assertRequiredWorkerDispatch,
  assertRequiredWorkerLocalExecution,
  assertRequiredWorkerMove,
  assertRequiredWorkerSelection,
  assertRequiredWorkerSelectionForNewSession,
  requiredWorkerHelperError,
  resolveRequiredWorkerProfile,
  resolveRequiredWorkerBindingForNewSession,
} from "./required-worker-profile.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { CloudWorkersConfigSchema } from "./zod-schema.cloud-workers.js";

const a = "a".repeat(64);
const b = "b".repeat(64);
const profiles = {
  primary: { provider: "device", settings: { device: a } },
  secondary: { provider: "device", settings: { device: b } },
};
const staged: OpenClawConfig = {
  cloudWorkers: {
    requiredProfile: "primary",
    requiredAgentDevices: {
      main: { profileId: "primary", deviceId: a },
      secondary: { profileId: "secondary", deviceId: b },
    },
    profiles,
  },
};
const owner = {
  agentId: "secondary",
  sessionKey: "agent:secondary:main",
  storageOwnerAgentId: "secondary",
};

describe("staged per-persona admission slice", () => {
  it("accepts only explicit valid interactive device bindings or the unchanged scalar policy", () => {
    expect(CloudWorkersConfigSchema.safeParse(staged.cloudWorkers).success).toBe(false);
    const { requiredProfile: _legacy, ...mapped } = staged.cloudWorkers!;
    expect(CloudWorkersConfigSchema.safeParse(mapped).success).toBe(true);
    expect(
      CloudWorkersConfigSchema.safeParse({
        ...mapped,
        profiles: { ...profiles, secondary: { ...profiles.secondary, install: "npm" } },
      }).success,
    ).toBe(false);
    expect(
      CloudWorkersConfigSchema.safeParse({
        ...mapped,
        profiles: { ...profiles, secondary: { ...profiles.secondary, settings: { device: a } } },
      }).success,
    ).toBe(false);
    expect(
      CloudWorkersConfigSchema.safeParse({
        ...mapped,
        requiredAgentDevices: {
          ...mapped.requiredAgentDevices,
          other: { profileId: "secondary", deviceId: b },
        },
      }).success,
    ).toBe(false);
    expect(
      CloudWorkersConfigSchema.safeParse({ requiredProfile: "primary", profiles }).success,
    ).toBe(true);
  });

  it("selects the required profile for the canonical new roster owner", () => {
    expect(resolveRequiredWorkerBindingForNewSession(staged, "secondary")).toEqual({
      profileId: "secondary",
      deviceId: b,
    });
    expect(() => resolveRequiredWorkerBindingForNewSession(staged)).toThrow();
    expect(() => resolveRequiredWorkerBindingForNewSession(staged, "developer")).toThrow();
    expect(() =>
      assertRequiredWorkerSelectionForNewSession(staged, { profileId: "primary" }, "secondary"),
    ).toThrow();
    expect(() => assertRequiredWorkerSelectionForNewSession(staged, {}, "secondary")).not.toThrow();
  });

  it("refuses missing or mixed existing-owner proof, never falls back globally", () => {
    expect(resolveRequiredWorkerProfile(staged, owner)).toBe("secondary");
    expect(() => resolveRequiredWorkerProfile(staged)).toThrow();
    expect(() =>
      resolveRequiredWorkerProfile(staged, { ...owner, storageOwnerAgentId: "main" }),
    ).toThrow();
    expect(() => assertRequiredWorkerSelection(staged, {})).toThrow();
    expect(() => assertRequiredWorkerSelection(staged, { autoDevice: true }, owner)).toThrow();
    expect(() => assertRequiredWorkerSelection(staged, { deviceId: b }, owner)).toThrow();
  });

  it("requires exact signed device at dispatch and denies move/override/fallback", () => {
    const request = { profileId: "secondary", deviceId: b, executionMode: "remote-exec" };
    expect(() => assertRequiredWorkerDispatch(staged, request, owner)).not.toThrow();
    expect(() =>
      assertRequiredWorkerDispatch(staged, { ...request, executionMode: "worker-turn" }, owner),
    ).toThrow();
    expect(() => assertRequiredWorkerDispatch(staged, request)).toThrow();
    expect(() =>
      assertRequiredWorkerDispatch(staged, { ...request, deviceId: a }, owner),
    ).toThrow();
    expect(() =>
      assertRequiredWorkerDispatch(staged, { ...request, deviceId: undefined }, owner),
    ).toThrow();
    expect(() =>
      assertRequiredWorkerDispatch(staged, { ...request, profileId: "primary" }, owner),
    ).toThrow();
    expect(() =>
      assertRequiredWorkerDispatch(staged, { ...request, executionMode: "local" }, owner),
    ).toThrow();
    expect(() =>
      assertRequiredWorkerMove(staged, { kind: "profile", profileId: "secondary" }, owner),
    ).not.toThrow();
    expect(() => assertRequiredWorkerMove(staged, { kind: "gateway" }, owner)).toThrow();
    expect(() =>
      assertRequiredWorkerMove(staged, { kind: "profile", profileId: "primary" }, owner),
    ).toThrow();
    expect(() =>
      assertRequiredWorkerMove(staged, { kind: "profile", profileId: "secondary" }),
    ).toThrow();
    expect(() => assertRequiredWorkerLocalExecution(staged)).toThrow();
    expect(requiredWorkerHelperError(staged, true)).toBeDefined();
  });

  it("preserves scalar legacy semantics with absent map", () => {
    const legacy = { cloudWorkers: { requiredProfile: "primary", profiles } };
    expect(resolveRequiredWorkerProfile(legacy)).toBe("primary");
    expect(resolveRequiredWorkerBindingForNewSession(legacy)).toBeUndefined();
    expect(() => assertRequiredWorkerSelection(legacy, { profileId: "primary" })).not.toThrow();
    expect(() =>
      assertRequiredWorkerDispatch(legacy, {
        profileId: "primary",
        executionMode: "remote-exec",
      }),
    ).not.toThrow();
    expect(requiredWorkerHelperError(legacy, true)).toBeUndefined();
    expect(() => assertRequiredWorkerMove(legacy, { kind: "gateway" })).toThrow();
  });
});
