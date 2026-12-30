import { flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import type { ManagedGatewayInvokeRequest } from "./managed-gateway-model.ts";
import { ManagedGatewayPanel } from "./managed-gateway-panel.tsx";
import "../../styles.css";
import "../../styles/settings.css";
import "../../styles/devices.css";

it("uses the current device controls without auto-starting or retaining stale records", async () => {
  await i18n.setLocale("en");
  await page.viewport(1100, 800);
  let statusAvailable = true;
  const invoke = vi.fn(async (request: ManagedGatewayInvokeRequest) => {
    if (request.command === "gateway.lifecycle.v1") {
      return statusAvailable ? { state: "started", sharedRoot: "/srv/shared-fixture" } : undefined;
    }
    if (request.params.operation === "plugins.list") {
      return {
        mutationAllowed: true,
        plugins: [
          {
            id: "fixture",
            name: "Fixture plugin",
            installed: true,
            enabled: true,
            state: "enabled",
            version: "1.0",
            canUpdate: true,
          },
        ],
      };
    }
    if (request.params.operation === "secrets.store.list") {
      return {
        entries: [
          { name: "FIXTURE_KEY", kind: "secret", updatedAtMs: 1, value: "must-not-render" },
        ],
      };
    }
    return { ok: true, restartRequired: true };
  });
  const mounted = mountSolid(() => (
    <ManagedGatewayPanel
      nodeId="managed-fixture"
      agentId="synthetic"
      lifecycle
      admin
      invoke={invoke}
    />
  ));
  flush();
  try {
    expect(mounted.container.textContent).toContain("Check status");
    expect(invoke).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    await expect.element(page.getByText("State: running")).toBeVisible();
    await expect.element(page.getByText("Shared workspace: /srv/shared-fixture")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Load / refresh details" }));
    await expect.element(page.getByText("Fixture plugin")).toBeVisible();
    await expect.element(page.getByText("FIXTURE_KEY")).toBeVisible();
    expect(mounted.container.textContent).not.toContain("must-not-render");
    statusAvailable = false;
    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    await expect.element(page.getByText("State: not checked")).toBeVisible();
    expect(mounted.container.textContent).not.toContain("Fixture plugin");
    expect(mounted.container.textContent).not.toContain("/srv/shared-fixture");
    expect(mounted.container.textContent).not.toContain("FIXTURE_KEY");
    expect(
      invoke.mock.calls.every(
        ([request]) => request.nodeId === "managed-fixture" && request.agentId === "synthetic",
      ),
    ).toBe(true);
  } finally {
    mounted.unmount();
  }
});
