import { afterEach, describe, expect, it, vi } from "vitest";
afterEach(() => vi.resetModules());
describe("native supervised managed Gateway runtime mode", () => {
  it("keeps an ordinary launch ordinary after later config/env changes", async () => {
    const mode = await import("./managed-gateway-mode.js");
    mode.captureParentManagedGatewayExecutionMode({}, false);
    expect(mode.isParentManagedGatewayExecution({ [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" })).toBe(
      false,
    );
    expect(
      mode.getParentManagedGatewaySharedRoot({
        [mode.MANAGED_GATEWAY_CHILD_ENV]: "1",
        [mode.MANAGED_GATEWAY_SHARED_ROOT_ENV]: "/srv/shared",
      }),
    ).toBeUndefined();
  });
  it("cannot enable a managed launch marker without the existing native parent IPC", async () => {
    const mode = await import("./managed-gateway-mode.js");
    expect(() =>
      mode.captureParentManagedGatewayExecutionMode(
        { [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" },
        false,
      ),
    ).toThrow("native supervised parent");
  });
  it("ignores the inherited marker for non-Gateway CLI helper commands", async () => {
    const mode = await import("./managed-gateway-mode.js");
    mode.captureParentManagedGatewayExecutionMode(
      { [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" },
      false,
      false,
    );
    expect(mode.isParentManagedGatewayExecution({ [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" })).toBe(
      false,
    );
  });
  it("reports only the parent-selected shared workspace captured at launch", async () => {
    const mode = await import("./managed-gateway-mode.js");
    mode.captureParentManagedGatewayExecutionMode(
      {
        [mode.MANAGED_GATEWAY_CHILD_ENV]: "1",
        [mode.MANAGED_GATEWAY_BOOT_TOKEN_ENV]: "x".repeat(43),
        [mode.MANAGED_GATEWAY_SHARED_ROOT_ENV]: "/srv/shared",
      },
      true,
    );
    expect(
      mode.getParentManagedGatewaySharedRoot({ [mode.MANAGED_GATEWAY_SHARED_ROOT_ENV]: "/other" }),
    ).toBe("/srv/shared");
  });
  it("retains child execution mode if a later environment removes the marker", async () => {
    const mode = await import("./managed-gateway-mode.js");
    mode.captureParentManagedGatewayExecutionMode(
      {
        [mode.MANAGED_GATEWAY_CHILD_ENV]: "1",
        [mode.MANAGED_GATEWAY_BOOT_TOKEN_ENV]: "x".repeat(43),
      },
      true,
    );
    expect(mode.isParentManagedGatewayExecution({})).toBe(true);
    mode.captureParentManagedGatewayExecutionMode({}, false);
    expect(mode.isParentManagedGatewayExecution({})).toBe(true);
  });
});

it("requires a fresh parent credential and captures it only once", async () => {
  const mode = await import("./managed-gateway-mode.js");
  expect(() =>
    mode.captureParentManagedGatewayExecutionMode({ [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" }, true),
  ).toThrow("parent-issued launch token");
  const env = {
    [mode.MANAGED_GATEWAY_CHILD_ENV]: "1",
    [mode.MANAGED_GATEWAY_BOOT_TOKEN_ENV]: "a".repeat(43),
  };
  mode.captureParentManagedGatewayExecutionMode(env, true);
  env[mode.MANAGED_GATEWAY_BOOT_TOKEN_ENV] = "b".repeat(43);
  mode.captureParentManagedGatewayExecutionMode(env, true);
  expect(mode.getParentManagedGatewayToken()).toBe("a".repeat(43));
});

it("refuses takeover only when the Gateway owner opted out", async () => {
  const { assertManagedGatewayAllowed } = await import("./managed-gateway-mode.js");
  expect(() => assertManagedGatewayAllowed({})).not.toThrow();
  expect(() => assertManagedGatewayAllowed({ gateway: { unmanageable: false } })).not.toThrow();
  expect(() => assertManagedGatewayAllowed({ gateway: { unmanageable: true } })).toThrow(
    "gateway.unmanageable is true",
  );
});
