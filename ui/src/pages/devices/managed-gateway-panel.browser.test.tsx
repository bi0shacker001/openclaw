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

it("configures and clears only a stopped exact managed profile on its existing lifecycle", async () => {
  await i18n.setLocale("en");
  let root: string | undefined;
  let state = "stopped";
  const invoke = vi.fn(async (request: ManagedGatewayInvokeRequest) => {
    if (request.params.action === "setSharedRoot")
      root = (request.params.sharedRoot ?? undefined) as string | undefined;
    if (request.params.action === "start") state = "started";
    return { state, sharedRoot: root, sharedRootEditable: true };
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
  try {
    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    const input = page.getByRole("textbox", { name: "Shared workspace directory" });
    await userEvent.fill(input, "/srv/shared-fixture");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(page.getByText("Shared workspace: /srv/shared-fixture")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith({
      nodeId: "managed-fixture",
      agentId: "synthetic",
      command: "gateway.lifecycle.v1",
      params: { agentId: "synthetic", action: "setSharedRoot", sharedRoot: "/srv/shared-fixture" },
    });
    await userEvent.click(page.getByRole("button", { name: "Clear shared workspace" }));
    await expect.element(input).toHaveValue("");
    expect(invoke).toHaveBeenLastCalledWith({
      nodeId: "managed-fixture",
      agentId: "synthetic",
      command: "gateway.lifecycle.v1",
      params: { agentId: "synthetic", action: "setSharedRoot", sharedRoot: null },
    });
    await userEvent.click(page.getByRole("button", { name: "Start" }));
    await expect.element(page.getByText("State: running")).toBeVisible();
    await expect.element(input).not.toBeInTheDocument();
  } finally {
    mounted.unmount();
  }
});
