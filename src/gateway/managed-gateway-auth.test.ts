import { describe, expect, it } from "vitest";
import { GatewayConfigSchema } from "../config/zod-schema.gateway.js";
import {
  captureParentManagedGatewayExecutionMode,
  MANAGED_GATEWAY_BOOT_TOKEN_ENV,
  MANAGED_GATEWAY_CHILD_ENV,
} from "../infra/managed-gateway-mode.js";
import { authorizeHttpGatewayConnect, authorizeWsControlUiGatewayConnect } from "./auth.js";
import { resolveGatewayRuntimeConfig } from "./server-runtime-config.js";
const token = "a".repeat(43);
captureParentManagedGatewayExecutionMode(
  { [MANAGED_GATEWAY_CHILD_ENV]: "1", [MANAGED_GATEWAY_BOOT_TOKEN_ENV]: token },
  true,
);
describe("managed Gateway authority", () => {
  it("accepts only the parent credential regardless of previous profile auth", async () => {
    const runtime = await resolveGatewayRuntimeConfig({
      cfg: { gateway: { bind: "loopback", auth: { mode: "none" } } },
      port: 19123,
    });
    expect(runtime.resolvedAuth).toMatchObject({ mode: "token", token, allowTailscale: false });
    expect(runtime.hooksConfig).toBeNull();
    for (const authorize of [authorizeHttpGatewayConnect, authorizeWsControlUiGatewayConnect]) {
      const params = { auth: runtime.resolvedAuth };
      await expect(authorize({ ...params, connectAuth: { token } })).resolves.toMatchObject({
        ok: true,
        method: "token",
      });
      await expect(
        authorize({ ...params, connectAuth: { token: "old-profile-token" } }),
      ).resolves.toMatchObject({ ok: false });
      await expect(
        authorize({ ...params, connectAuth: { password: token } }),
      ).resolves.toMatchObject({ ok: false });
      await expect(authorize(params)).resolves.toMatchObject({ ok: false });
    }
  });
  it("refuses takeover, external bind and Tailscale", async () => {
    await expect(
      resolveGatewayRuntimeConfig({
        cfg: { gateway: { unmanageable: true, bind: "loopback" } },
        port: 19123,
      }),
    ).rejects.toThrow("gateway.unmanageable is true");
    await expect(
      resolveGatewayRuntimeConfig({
        cfg: { gateway: { bind: "lan" } },
        host: "0.0.0.0",
        port: 19123,
      }),
    ).rejects.toThrow("bind to loopback");
    await expect(
      resolveGatewayRuntimeConfig({
        cfg: { gateway: { bind: "loopback", tailscale: { mode: "serve" } } },
        port: 19123,
      }),
    ).rejects.toThrow("Tailscale ingress");
  });
  it("validates the opt-out as a boolean", () => {
    expect(GatewayConfigSchema.safeParse({ unmanageable: true }).success).toBe(true);
    expect(GatewayConfigSchema.safeParse({ unmanageable: "true" }).success).toBe(false);
  });
});
