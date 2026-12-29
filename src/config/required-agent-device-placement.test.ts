import { describe, expect, it } from "vitest";
import {
  assertRequiredAgentDeviceLease,
  assertRequiredAgentDeviceFolder,
  requiredAgentDefaultDeviceFolder,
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
  executionMode: "remote-exec",
  deviceId: secondaryDevice,
};

describe("required per-agent device placement primitive", () => {
  it("resolves explicit independent profiles, including legacy main", () => {
    expect(resolveRequiredAgentDeviceBinding(bindings, profiles, owner)).toEqual(
      bindings.secondary,
    );
    expect(
      resolveRequiredAgentDeviceBinding(bindings, profiles, {
        agentId: "main",
        storageOwnerAgentId: "main",
        sessionKey: "agent:main:main",
      }),
    ).toEqual(bindings.main);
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
    expect(() =>
      resolveRequiredAgentDeviceBinding(bindings, profiles, { ...owner, ...change }),
    ).toThrow();
  });

  it("does not give an unmapped persona the legacy profile", () => {
    expect(() =>
      resolveRequiredAgentDeviceBinding(bindings, profiles, {
        agentId: "developer",
        storageOwnerAgentId: "developer",
        sessionKey: "agent:developer:main",
      }),
    ).toThrow();
    expect(() => validateRequiredAgentDeviceBindings({}, profiles)).toThrow();
  });

  it("refuses a shared device, shared profile, display selector, or changed device", () => {
    expect(() =>
      validateRequiredAgentDeviceBindings(
        { ...bindings, secondary: { profileId: "secondary", deviceId: mainDevice } },
        profiles,
      ),
    ).toThrow();
    expect(() =>
      validateRequiredAgentDeviceBindings({ ...bindings, secondary: bindings.main }, profiles),
    ).toThrow();
    expect(() =>
      validateRequiredAgentDeviceBindings(
        { ...bindings, secondary: { profileId: "secondary", deviceId: "Secondary" } },
        profiles,
      ),
    ).toThrow();
    expect(() =>
      validateRequiredAgentDeviceBindings(bindings, {
        ...profiles,
        secondary: { provider: "device", settings: { device: mainDevice } },
      }),
    ).toThrow();
    expect(() =>
      validateRequiredAgentDeviceBindings(bindings, {
        ...profiles,
        secondary: {
          provider: "device",
          settings: { device: secondaryDevice, inference: "worker" },
        },
      }),
    ).toThrow();
  });

  it("allows only the exact current device lease", () => {
    expect(() => assertRequiredAgentDeviceLease(bindings, profiles, owner, lease)).not.toThrow();
    expect(() => assertRequiredAgentDeviceLease(bindings, profiles, owner, undefined)).toThrow();
  });

  it.each([
    { connected: false },
    { state: "local" },
    { state: "recovering" },
    { executionMode: "worker-turn" },
    { deviceId: mainDevice },
    { profileId: "primary" },
    { agentId: "main" },
    { sessionKey: "agent:secondary:other" },
  ])("fails closed against stale/misplaced lease: %j", (change) => {
    expect(() =>
      assertRequiredAgentDeviceLease(bindings, profiles, owner, { ...lease, ...change }),
    ).toThrow();
  });
});

describe("required persona persistent workspace", () => {
  const workspace = "/srv/agents/secondary/workspace";
  const binding = { ...bindings.secondary, workspacePath: workspace };
  it("binds only the configured exact device and canonical workspace", () => {
    expect(requiredAgentDefaultDeviceFolder(binding)).toEqual({
      deviceId: secondaryDevice,
      path: workspace,
    });
    expect(() =>
      assertRequiredAgentDeviceFolder(binding, { deviceId: secondaryDevice, path: workspace }),
    ).not.toThrow();
    expect(() =>
      assertRequiredAgentDeviceFolder(binding, { deviceId: mainDevice, path: workspace }),
    ).toThrow();
    expect(() =>
      assertRequiredAgentDeviceFolder(binding, {
        deviceId: secondaryDevice,
        path: "/srv/agents/primary/workspace",
      }),
    ).toThrow();
    expect(() =>
      assertRequiredAgentDeviceFolder(bindings.secondary, {
        deviceId: secondaryDevice,
        path: workspace,
      }),
    ).toThrow();
    expect(requiredAgentDefaultDeviceFolder(bindings.secondary)).toBeUndefined();
  });
  it.each(["/", "~/workspace", " /a", "/a/", "/a/../b", "//a/b", "/a//b", "/a/./b", "/a\\b"])(
    "rejects noncanonical admitted path %s",
    (workspacePath) => {
      expect(() =>
        validateRequiredAgentDeviceBindings(
          { ...bindings, secondary: { ...binding, workspacePath } },
          profiles,
        ),
      ).toThrow();
    },
  );
  it("keeps managed explicit sources separate from default folder", () => {
    expect(() => assertRequiredAgentDeviceFolder(binding, undefined)).not.toThrow();
  });
});

it.each(["persona", "managed"] as const)(
  "requires a canonical workspace for a %s worker",
  (workerType) => {
    const main = { ...bindings.main, workerType };
    expect(() => validateRequiredAgentDeviceBindings({ ...bindings, main }, profiles)).toThrow();
    expect(() =>
      validateRequiredAgentDeviceBindings(
        { ...bindings, main: { ...main, workspacePath: "/data/example" } },
        profiles,
      ),
    ).not.toThrow();
  },
);
