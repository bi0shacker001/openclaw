import { describe, expect, it } from "vitest";
import {
  assertRequiredAgentDeviceLease,
  resolveRequiredAgentDeviceBinding,
  validateRequiredAgentDeviceBindings,
} from "./required-agent-device-placement.js";

const mainDevice = "a".repeat(64);
const secondaryDevice = "b".repeat(64);
const bindings = {
  main: { profileId: "primary", deviceId: mainDevice },
  secondary: { profileId: "secondary", deviceId: secondaryDevice },
};
const profiles = {
  primary: { provider: "device", settings: { device: mainDevice } },
  secondary: { provider: "device", settings: { device: secondaryDevice, inference: "gateway" } },
};
const owner = {
  agentId: "secondary",
  storageOwnerAgentId: "secondary",
  sessionKey: "agent:secondary:dashboard:fixture",
};
const lease = {
  ...owner,
  state: "active",
  connected: true,
  profileId: "secondary",
  executionMode: "worker-turn",
  deviceId: secondaryDevice,
};

describe("required per-agent device placement primitive", () => {
  it("resolves explicit independent profiles, including legacy main", () => {
    expect(resolveRequiredAgentDeviceBinding(bindings, profiles, owner)).toEqual(bindings.secondary);
    expect(resolveRequiredAgentDeviceBinding(bindings, profiles, {
      agentId: "main", storageOwnerAgentId: "main", sessionKey: "agent:main:main",
    })).toEqual(bindings.main);
  });

  it.each([
    { agentId: "main" },
    { storageOwnerAgentId: "main" },
    { sessionKey: "agent:main:main" },
    { sessionKey: "agent:secondary:" },
    { sessionKey: "agent:secondary::fixture" },
    { sessionKey: "main" },
    { agentId: "Ｐurrcilla" },
  ])("refuses missing or mixed identity: %j", (change) => {
    expect(() => resolveRequiredAgentDeviceBinding(bindings, profiles, { ...owner, ...change })).toThrow();
  });

  it("does not give an unmapped persona the legacy profile", () => {
    expect(() => resolveRequiredAgentDeviceBinding(bindings, profiles, {
      agentId: "developer", storageOwnerAgentId: "developer", sessionKey: "agent:developer:main",
    })).toThrow();
    expect(() => validateRequiredAgentDeviceBindings({}, profiles)).toThrow();
  });

  it("refuses a shared device, shared profile, display selector, or changed device", () => {
    expect(() => validateRequiredAgentDeviceBindings(
      { ...bindings, secondary: { profileId: "secondary", deviceId: mainDevice } }, profiles,
    )).toThrow();
    expect(() => validateRequiredAgentDeviceBindings(
      { ...bindings, secondary: bindings.main }, profiles,
    )).toThrow();
    expect(() => validateRequiredAgentDeviceBindings(
      { ...bindings, secondary: { profileId: "secondary", deviceId: "Secondary" } }, profiles,
    )).toThrow();
    expect(() => validateRequiredAgentDeviceBindings(bindings, {
      ...profiles, secondary: { provider: "device", settings: { device: mainDevice } },
    })).toThrow();
    expect(() => validateRequiredAgentDeviceBindings(bindings, {
      ...profiles, secondary: { provider: "device", settings: { device: secondaryDevice, inference: "worker" } },
    })).toThrow();
  });

  it("allows only the exact current device lease", () => {
    expect(() => assertRequiredAgentDeviceLease(bindings, profiles, owner, lease)).not.toThrow();
    expect(() => assertRequiredAgentDeviceLease(bindings, profiles, owner, undefined)).toThrow();
  });

  it.each([
    { connected: false },
    { state: "local" },
    { state: "recovering" },
    { executionMode: "remote-exec" },
    { deviceId: mainDevice },
    { profileId: "primary" },
    { agentId: "main" },
    { sessionKey: "agent:secondary:other" },
  ])("fails closed against stale/misplaced lease: %j", (change) => {
    expect(() => assertRequiredAgentDeviceLease(bindings, profiles, owner, { ...lease, ...change })).toThrow();
  });
});
