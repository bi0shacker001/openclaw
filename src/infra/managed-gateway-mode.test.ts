import { afterEach, describe, expect, it, vi } from "vitest";
afterEach(() => vi.resetModules());
describe("native supervised managed Gateway runtime mode", () => {
  it("keeps an ordinary launch ordinary after later config/env changes", async () => {
    const mode = await import("./managed-gateway-mode.js");
    mode.captureParentManagedGatewayExecutionMode({}, false);
    expect(mode.isParentManagedGatewayExecution({ [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" })).toBe(
      false,
    );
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
  it("retains child execution mode if a later environment removes the marker", async () => {
    const mode = await import("./managed-gateway-mode.js");
    mode.captureParentManagedGatewayExecutionMode({ [mode.MANAGED_GATEWAY_CHILD_ENV]: "1" }, true);
    expect(mode.isParentManagedGatewayExecution({})).toBe(true);
    mode.captureParentManagedGatewayExecutionMode({}, false);
    expect(mode.isParentManagedGatewayExecution({})).toBe(true);
  });
});
