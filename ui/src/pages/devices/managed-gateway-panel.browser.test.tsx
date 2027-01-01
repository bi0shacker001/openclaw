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

it("reviews exact widened native capabilities before updating the selected child", async () => {
  await i18n.setLocale("en");
  await page.viewport(1100, 850);
  const reviewToken = "a".repeat(64);
  let version = "1.0.0";
  let approved = 0;
  const details = {
    capabilityConsentCode: "PLUGIN_CAPABILITY_CONSENT_REQUIRED",
    pluginId: "fixture",
    reviewToken,
    widened: { tools: ["fixture-new-tool"] },
  };
  const inspection = {
    ok: true,
    plugin: {
      id: "fixture",
      name: "Fixture plugin",
      version: "2.0.0",
      installed: true,
      enabled: false,
    },
    reviewToken,
    declared: {
      channels: [],
      providers: [],
      tools: ["fixture-new-tool"],
      contracts: [],
      hooks: [],
      mcpServers: [],
      cliCommands: [],
      cliBackends: [],
      skills: [],
      dangerousConfigFlags: [],
    },
    components: {
      mapped: [],
      skills: [],
      mcpServers: [],
      commands: [],
      hooks: [],
      lspServers: [],
      unavailable: { capabilities: [], mcpServers: [], lspServers: [] },
    },
    grants: {
      hooks: {
        allowPromptInjection: { effective: false },
        allowConversationAccess: { effective: false },
      },
    },
  };
  const invoke = vi.fn(async (request: ManagedGatewayInvokeRequest) => {
    if (request.command === "gateway.lifecycle.v1") return { state: "started" };
    if (request.params.operation === "plugins.list")
      return {
        mutationAllowed: true,
        plugins: [
          {
            id: "fixture",
            name: "Fixture plugin",
            installed: true,
            enabled: false,
            state: "disabled",
            version,
            canUpdate: true,
          },
        ],
      };
    if (request.params.operation === "secrets.store.list") return { entries: [] };
    if (request.params.operation === "plugins.update") {
      const params = request.params.params as Record<string, unknown>;
      if (!params.acknowledgeCapabilities) return { ok: false, review: { details, inspection } };
      expect(params).toEqual({ pluginId: "fixture", acknowledgeCapabilities: { reviewToken } });
      approved++;
      version = "2.0.0";
      return { ok: true, pluginId: "fixture", enabled: false, restartRequired: false };
    }
    throw Error("unexpected managed fixture request");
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
    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    await userEvent.click(page.getByRole("button", { name: "Load / refresh details" }));
    await userEvent.click(page.getByRole("button", { name: "Update Fixture plugin" }));
    await expect.element(page.getByText("fixture-new-tool", { exact: true }).first()).toBeVisible();
    expect(approved).toBe(0);
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(approved).toBe(0);
    await userEvent.click(page.getByRole("button", { name: "Update Fixture plugin" }));
    await expect.element(page.getByText("fixture-new-tool", { exact: true }).first()).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Update", exact: true }));
    await expect.poll(() => approved).toBe(1);
    await userEvent.click(page.getByRole("button", { name: "Load / refresh details" }));
    await expect.element(page.getByText("Fixture plugin", { exact: true })).toBeVisible();
    expect(mounted.container.textContent).toContain("2.0.0");
    expect(
      invoke.mock.calls.every(([r]) => r.nodeId === "managed-fixture" && r.agentId === "synthetic"),
    ).toBe(true);
  } finally {
    mounted.unmount();
  }
});

it("shows owner refusal and never starts an unmanageable Gateway", async () => {
  await i18n.setLocale("en");
  const invoke = vi.fn(async () => ({ state: "failed", unmanageable: true }));
  const mounted = mountSolid(() => (
    <ManagedGatewayPanel nodeId="fixture" agentId="dev" lifecycle admin invoke={invoke} />
  ));
  try {
    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    await expect.element(page.getByText(/refuses managed takeover/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Start" })).toBeDisabled();
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    mounted.unmount();
  }
});

it("saves settings with the revision from the selected child", async () => {
  await i18n.setLocale("en");
  const invoke = vi.fn(async (request: ManagedGatewayInvokeRequest) => {
    if (request.command === "gateway.lifecycle.v1") {
      return { state: "started" };
    }
    switch (request.params.operation) {
      case "plugins.list":
        return { mutationAllowed: true, plugins: [] };
      case "secrets.store.list":
        return { entries: [] };
      case "agent.settings.get":
        return { agentId: "dev", revision: "r1", settings: { model: "p/old" } };
      case "agent.settings.update":
        return { ok: true, agentId: "dev", revision: "r2", settings: { model: "p/new" } };
      default:
        return undefined;
    }
  });
  const mounted = mountSolid(() => (
    <ManagedGatewayPanel nodeId="fixture" agentId="dev" lifecycle admin invoke={invoke} />
  ));
  try {
    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    await userEvent.click(page.getByRole("button", { name: "Load / refresh details" }));
    await userEvent.click(page.getByText("Managed agent settings"));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Managed agent settings" }),
      '{"model":"p/new"}',
    );
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(page.getByText(/Done. Refresh/)).toBeVisible();
    expect(invoke).toHaveBeenCalledWith({
      nodeId: "fixture",
      agentId: "dev",
      command: "gateway.admin.v1",
      params: {
        agentId: "dev",
        operation: "agent.settings.update",
        params: { revision: "r1", settings: { model: "p/new" } },
      },
    });
  } finally {
    mounted.unmount();
  }
});
