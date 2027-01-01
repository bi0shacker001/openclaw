/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { pathForTerminalSession } from "../../app-route-paths.ts";
import { t } from "../../i18n/index.ts";
import { openDeviceDisclosures } from "../../test-helpers/devices-view.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  button,
  cleanups,
  clientFor,
  gatewayFixture,
  gatewaySnapshot,
  mountPage,
  responseFor,
} from "./devices-page.test-support.tsx";

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

describe("Devices inventory actions", () => {
  it("distinguishes a configured offline lock from an ordinary node and displays a failed native update", async () => {
    const nodes = [
      {
        nodeId: "offline",
        displayName: "Offline managed",
        paired: true,
        connected: false,
        managedBindingAgentId: "crabigail",
      },
      {
        nodeId: "ordinary",
        displayName: "Ordinary node",
        paired: true,
        connected: true,
        version: "2026.12.19",
        updateSupported: true as const,
        updateStatus: {
          requestId: "failed-update",
          phase: "failed" as const,
          reason: "Update refused by node",
          targetVersion: "2026.12.21",
        },
      },
      {
        nodeId: "mismatch",
        displayName: "Mismatched node",
        paired: true,
        connected: true,
        managedBindingAgentId: "purrcilla",
        workerHost: { managedAgentId: "wrong" },
      },
    ];
    const request = vi.fn(async (method: string) =>
      method === "node.list" ? { nodes } : responseFor(method),
    );
    const { client } = clientFor(request);
    const fixture = gatewayFixture(
      gatewaySnapshot(
        client,
        true,
        ["node.update"],
        ["operator.admin", "operator.read", "operator.pairing"],
      ),
    );
    const page = mountPage(fixture, { nodes });
    await waitForSolid(() =>
      expect(page.container.textContent).toContain("Locked persona: crabigail"),
    );
    openDeviceDisclosures(page.container);
    await waitForSolid(() => {
      expect(page.container.textContent).toContain(
        "Configured lock; not currently confirmed by the node.",
      );
      expect(page.container.textContent).toContain("Node reports a different persona: wrong.");
      expect(page.container.textContent).toContain("Update refused by node");
    });
    expect(
      page.container.querySelector('button[aria-label="Update node Offline managed"]'),
    ).toBeNull();
    expect(
      page.container.querySelector('button[aria-label="Update node Ordinary node"]'),
    ).not.toBeNull();
    expect(request.mock.calls.some(([method]) => method === "node.update")).toBe(false);
  });

  it.each(["ordinary", "legacy persona"] as const)(
    "converts the selected %s device and back through native Devices",
    async (kind) => {
      const nodeId = "a".repeat(64);
      const ordinary = {
        nodeId,
        displayName: "Fixture node",
        connected: true,
        paired: true,
        roleConversionSupported: true,
      };
      let nodes: Array<Record<string, unknown>> = [ordinary];
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "node.list") return { nodes };
        if (method === "node.role.convert") {
          const mode = (params as { mode: string }).mode;
          nodes =
            mode === "managed"
              ? [
                  {
                    ...ordinary,
                    workerHost: { managedAgentId: "fixture" },
                    roleConversionStatus: { phase: "done", mode },
                  },
                ]
              : [{ ...ordinary, roleConversionStatus: { phase: "done", mode } }];
          return { requestId: "synthetic-role", phase: "restarting" };
        }
        return responseFor(method);
      });
      const client = {
        request,
        addEventListener: () => () => undefined,
      } as unknown as GatewayBrowserClient;
      const fixture = gatewayFixture(
        gatewaySnapshot(
          client,
          true,
          ["node.role.convert"],
          ["operator.admin", "operator.read", "operator.pairing"],
        ),
      );
      const page = mountPage(fixture, { nodes });
      page.config.configSnapshot = {
        valid: true,
        config:
          kind === "legacy persona"
            ? {
                agents: { entries: { fixture: {}, other: {} } },
                cloudWorkers: {
                  profiles: {
                    selected: {
                      provider: "device",
                      settings: { device: nodeId, inference: "gateway" },
                    },
                  },
                  requiredAgentDevices: {
                    fixture: {
                      workerType: "persona",
                      profileId: "selected",
                      deviceId: nodeId,
                      workspacePath: "/home/fixture/workspace",
                    },
                  },
                },
              }
            : { agents: { entries: { fixture: {} } } },
      };
      const profileId = kind === "legacy persona" ? "selected" : "managed-fixture";
      page.publishConfig();
      await waitForSolid(() => expect(page.container.textContent).toContain("Fixture node"));
      openDeviceDisclosures(page.container);
      const managedLabel = t("devices.inventory.makeManaged");
      await waitForSolid(() => expect(page.container.textContent).toContain(managedLabel));
      button(page.container, managedLabel).click();
      await waitForSolid(() =>
        expect(request.mock.calls.filter(([method]) => method === "node.role.convert")).toEqual([
          ["node.role.convert", { nodeId, agentId: "fixture", profileId, mode: "managed" }],
        ]),
      );
      const ordinaryLabel = t("devices.inventory.makeOrdinary");
      await waitForSolid(() => expect(page.container.textContent).toContain(ordinaryLabel));
      button(page.container, ordinaryLabel).click();
      await waitForSolid(() =>
        expect(request.mock.calls.filter(([method]) => method === "node.role.convert")).toEqual([
          ["node.role.convert", { nodeId, agentId: "fixture", profileId, mode: "managed" }],
          ["node.role.convert", { nodeId, agentId: "fixture", profileId, mode: "ordinary" }],
        ]),
      );
    },
  );

  it.each([true, false])(
    "reports managed identity and permits updates only to admins (%s)",
    async (admin) => {
      const node = {
        nodeId: "managed-node",
        displayName: "Purrcilla worker",
        connected: true,
        paired: true,
        coreVersion: "2026.12.19",
        workerHost: { managedAgentId: "purrcilla" },
        updateSupported: true as const,
      };
      const updated = {
        ...node,
        updateStatus: {
          requestId: "update-1",
          phase: "restarting" as const,
          targetVersion: "2026.12.21",
        },
      };
      let requested = false;
      const request = vi.fn(async (method: string, _params?: unknown) => {
        if (method === "node.update") {
          requested = true;
          return { nodeId: node.nodeId, requestId: "update-1" };
        }
        if (method === "node.list") {
          return { nodes: [requested ? updated : node] };
        }
        return responseFor(method);
      });
      const { client } = clientFor(request);
      const fixture = gatewayFixture(
        gatewaySnapshot(
          client,
          true,
          ["node.update"],
          admin
            ? ["operator.admin", "operator.read", "operator.pairing"]
            : ["operator.read", "operator.pairing"],
        ),
      );
      const page = mountPage(fixture, { nodes: [node] });
      await waitForSolid(() => {
        expect(page.container.textContent).toContain("Locked persona: purrcilla");
      });
      openDeviceDisclosures(page.container);
      await waitForSolid(() => expect(page.container.textContent).toContain("2026.12.19"));
      const update = () =>
        page.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Update node Purrcilla worker"]',
        );
      if (!admin) {
        expect(update()).toBeNull();
        expect(request.mock.calls.some(([method]) => method === "node.update")).toBe(false);
        return;
      }
      await waitForSolid(() => expect(update()?.disabled).toBe(false));
      update()?.click();
      await waitForSolid(() => {
        expect(page.container.textContent).toContain("Restarting node");
        expect(page.container.textContent).toContain("Target version: 2026.12.21");
        expect(update()).toBeNull();
      });
      expect(request.mock.calls.filter(([method]) => method === "node.update")).toEqual([
        ["node.update", { nodeId: node.nodeId }],
      ]);
    },
  );

  it.each([
    ["an admin on a current node", true, true, true],
    ["a non-admin", false, true, false],
    ["an offline node", true, false, false],
  ])(
    "offers Force update only to eligible callers (%s)",
    async (_label, admin, connected, offered) => {
      const node = {
        nodeId: "current-node",
        displayName: "Current node",
        connected,
        paired: true,
        coreVersion: "2026.12.21",
        forceUpdateSupported: connected ? (true as const) : undefined,
      };
      const failed = {
        ...node,
        updateStatus: {
          requestId: "force-1",
          phase: "failed" as const,
          reason: "The previous version was restored.",
          targetVersion: "2026.12.21",
        },
      };
      let requested = false;
      const request = vi.fn(async (method: string, _params?: unknown) => {
        if (method === "node.update") {
          requested = true;
          return { nodeId: node.nodeId, requestId: "force-1" };
        }
        if (method === "node.list") return { nodes: [requested ? failed : node] };
        return responseFor(method);
      });
      const { client } = clientFor(request);
      const fixture = gatewayFixture(
        gatewaySnapshot(
          client,
          true,
          ["node.update"],
          admin
            ? ["operator.admin", "operator.read", "operator.pairing"]
            : ["operator.read", "operator.pairing"],
          undefined,
          "2026.12.21",
        ),
      );
      const page = mountPage(fixture, { nodes: [node] });
      openDeviceDisclosures(page.container);
      const force = () =>
        page.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Force update node Current node"]',
        );
      if (!offered) {
        await waitForSolid(() => expect(page.container.textContent).toContain("Current node"));
        expect(force()).toBeNull();
        expect(request.mock.calls.some(([method]) => method === "node.update")).toBe(false);
        return;
      }
      await waitForSolid(() => expect(force()?.disabled).toBe(false));
      expect(
        page.container.querySelector('button[aria-label="Update node Current node"]'),
      ).toBeNull();
      force()?.click();
      await waitForSolid(() => {
        expect(page.container.textContent).toContain("Update failed");
        expect(page.container.textContent).toContain("The previous version was restored.");
      });
      expect(request.mock.calls.filter(([method]) => method === "node.update")).toEqual([
        ["node.update", { nodeId: node.nodeId, force: true }],
      ]);
    },
  );

  describe("managed subordinate Gateway panel", () => {
    const LIFECYCLE = "gateway.lifecycle.v1";
    const ADMIN = "gateway.admin.v1";
    const managed = {
      nodeId: "managed-node",
      displayName: "Purrcilla worker",
      connected: true,
      paired: true,
      managedBindingAgentId: "purrcilla",
      workerHost: { managedAgentId: "purrcilla" },
      commands: [LIFECYCLE, ADMIN],
    };
    const admin = ["operator.admin", "operator.read", "operator.pairing"];
    const mount = (nodes: Array<Record<string, unknown>>, scopes: string[], invoke?: unknown) => {
      const request = vi.fn(async (method: string, params?: unknown) =>
        method === "node.list"
          ? { nodes }
          : method === "node.invoke"
            ? (invoke as (p: unknown) => unknown)(params)
            : responseFor(method),
      );
      const { client } = clientFor(request);
      const fixture = gatewayFixture(gatewaySnapshot(client, true, ["node.invoke"], scopes));
      const page = mountPage(fixture, { nodes });
      return { request, page };
    };
    const invokes = (request: ReturnType<typeof vi.fn>) =>
      request.mock.calls.filter(([method]) => method === "node.invoke");

    it("is hidden for ordinary, offline, mismatched, unadvertised and non-admin callers", async () => {
      const nodes = [
        {
          ...managed,
          nodeId: "ordinary",
          displayName: "Ordinary",
          managedBindingAgentId: undefined,
        },
        { ...managed, nodeId: "offline", displayName: "Offline", connected: false },
        {
          ...managed,
          nodeId: "mismatch",
          displayName: "Mismatch",
          workerHost: { managedAgentId: "x" },
        },
        { ...managed, nodeId: "nocmd", displayName: "No command", commands: [ADMIN] },
      ];
      const { request, page } = mount(nodes, admin);
      await waitForSolid(() => expect(page.container.textContent).toContain("Mismatch"));
      openDeviceDisclosures(page.container);
      expect(page.container.textContent).not.toContain(t("devices.managedGateway.title"));
      expect(invokes(request)).toHaveLength(0);

      const nonAdmin = mount([managed], ["operator.read", "operator.pairing"]);
      await waitForSolid(() => expect(nonAdmin.page.container.textContent).toContain("Purrcilla"));
      openDeviceDisclosures(nonAdmin.page.container);
      expect(nonAdmin.page.container.textContent).not.toContain(t("devices.managedGateway.title"));
    });

    it("invokes only exact explicit native commands and shows metadata only", async () => {
      const invoke = (params: unknown) => {
        const { command, params: inner } = params as {
          command: string;
          params: { operation?: string; action?: string };
        };
        if (command === LIFECYCLE) {
          return {
            ok: true,
            nodeId: managed.nodeId,
            command,
            payload: { state: "started", sharedRoot: "/srv/shared-fixture" },
            payloadJSON: null,
          };
        }
        const payload =
          inner.operation === "plugins.list"
            ? {
                agentId: "purrcilla",
                operation: "plugins.list",
                mutationAllowed: true,
                plugins: [
                  {
                    id: "demo",
                    name: "Demo plugin",
                    installed: true,
                    enabled: true,
                    state: "loaded",
                    version: "1.0.0",
                  },
                ],
              }
            : {
                agentId: "purrcilla",
                operation: "secrets.store.list",
                ownerId: "owner-1",
                entries: [
                  {
                    name: "API_KEY",
                    kind: "secret",
                    createdAtMs: 1,
                    updatedAtMs: 2,
                    value: "LEAK",
                  },
                ],
              };
        return { ok: true, nodeId: managed.nodeId, command, payload, payloadJSON: null };
      };
      const { request, page } = mount([managed], admin, invoke);
      await waitForSolid(() => expect(page.container.textContent).toContain("Purrcilla"));
      openDeviceDisclosures(page.container);
      await waitForSolid(() =>
        expect(page.container.textContent).toContain(t("devices.managedGateway.title")),
      );
      expect(invokes(request)).toHaveLength(0);

      button(page.container, t("devices.managedGateway.status")).click();
      await waitForSolid(() => expect(page.container.textContent).toContain("State: running"));
      expect(page.container.textContent).toContain("/srv/shared-fixture");
      expect(invokes(request)).toHaveLength(1);
      expect(invokes(request)[0]![1]).toMatchObject({
        nodeId: "managed-node",
        command: LIFECYCLE,
        params: { agentId: "purrcilla", action: "status" },
        idempotencyKey: expect.any(String),
      });

      button(page.container, t("devices.managedGateway.refresh")).click();
      await waitForSolid(() => expect(page.container.textContent).toContain("API_KEY"));
      expect(page.container.textContent).toContain("Demo plugin");
      expect(page.container.textContent).not.toContain("LEAK");
      expect(
        invokes(request)
          .slice(1)
          .map(([, p]) => p as { command: string; params: unknown }),
      ).toEqual([
        expect.objectContaining({
          command: ADMIN,
          params: { agentId: "purrcilla", operation: "plugins.list", params: {} },
        }),
        expect.objectContaining({
          command: ADMIN,
          params: { agentId: "purrcilla", operation: "secrets.store.list", params: {} },
        }),
      ]);
      expect(page.container.querySelector('input[type="password"]')).not.toBeNull();
    });

    it("ignores a reply naming another node or operation", async () => {
      const invoke = () => ({
        ok: true,
        nodeId: "other-node",
        command: LIFECYCLE,
        payload: { state: "started" },
        payloadJSON: null,
      });
      const { page } = mount([managed], admin, invoke);
      await waitForSolid(() => expect(page.container.textContent).toContain("Purrcilla"));
      openDeviceDisclosures(page.container);
      await waitForSolid(() =>
        expect(page.container.textContent).toContain(t("devices.managedGateway.title")),
      );
      button(page.container, t("devices.managedGateway.status")).click();
      await waitForSolid(() =>
        expect(page.container.textContent).toContain(t("devices.managedGateway.failed")),
      );
      expect(page.container.textContent).not.toContain("State: running");
    });

    describe("Open Terminal", () => {
      const TERMINAL = "gateway.terminal.v1";
      const opened = { sessionId: "term-1", agentId: "purrcilla", shell: "/bin/bash", cwd: "/srv" };
      const terminalButtons = (container: ParentNode) =>
        [...container.querySelectorAll("button")].filter(
          (candidate) => candidate.textContent?.trim() === t("terminal.open"),
        );
      const mountTerminal = (
        nodes: Array<Record<string, unknown>>,
        scopes: string[],
        open: () => unknown,
      ) => {
        const request = vi.fn(async (method: string, _params?: unknown, _options?: unknown) =>
          method === "node.list"
            ? { nodes }
            : method === "terminal.open"
              ? open()
              : responseFor(method),
        );
        const client = {
          request,
          addEventListener: () => () => undefined,
          forceReconnect: vi.fn(),
        } as unknown as GatewayBrowserClient;
        const fixture = gatewayFixture(gatewaySnapshot(client, true, ["terminal.open"], scopes));
        return { request, page: mountPage(fixture, { nodes }) };
      };

      it("opens the selected node and persona in the existing terminal route", async () => {
        const nodes = [{ ...managed, commands: [LIFECYCLE, ADMIN, TERMINAL] }];
        const { request, page } = mountTerminal(nodes, admin, () => opened);
        await waitForSolid(() => expect(page.container.textContent).toContain("Purrcilla"));
        openDeviceDisclosures(page.container);
        await waitForSolid(() => expect(terminalButtons(page.container)).toHaveLength(1));

        button(page.container, t("terminal.open")).click();

        await waitForSolid(() =>
          expect(page.navigate).toHaveBeenCalledWith("terminal", {
            pathname: pathForTerminalSession("term-1", ""),
            search: "",
            hash: "",
          }),
        );
        expect(request.mock.calls.filter(([method]) => method === "terminal.open")).toEqual([
          [
            "terminal.open",
            { nodeId: "managed-node", agentId: "purrcilla", cols: 80, rows: 24 },
            expect.anything(),
          ],
        ]);
        expect(invokes(request)).toHaveLength(0);
      });

      it("stays on the page and reports failure when the Gateway refuses", async () => {
        const nodes = [{ ...managed, commands: [LIFECYCLE, ADMIN, TERMINAL] }];
        const { page } = mountTerminal(nodes, admin, () => {
          throw new Error("terminal requires the exact current managed persona binding");
        });
        await waitForSolid(() => expect(page.container.textContent).toContain("Purrcilla"));
        openDeviceDisclosures(page.container);
        await waitForSolid(() => expect(terminalButtons(page.container)).toHaveLength(1));

        button(page.container, t("terminal.open")).click();

        await waitForSolid(() =>
          expect(page.container.textContent).toContain(t("devices.managedGateway.failed")),
        );
        expect(page.navigate).not.toHaveBeenCalled();
      });

      it("offers the action only to admins for the exact advertised persona", async () => {
        const open = vi.fn(() => opened);
        const unadvertised = mountTerminal([managed], admin, open);
        await waitForSolid(() => expect(unadvertised.page.container.textContent).toContain("Purr"));
        openDeviceDisclosures(unadvertised.page.container);
        await waitForSolid(() =>
          expect(unadvertised.page.container.textContent).toContain(
            t("devices.managedGateway.title"),
          ),
        );
        expect(terminalButtons(unadvertised.page.container)).toHaveLength(0);

        const nonAdmin = mountTerminal(
          [{ ...managed, commands: [LIFECYCLE, ADMIN, TERMINAL] }],
          ["operator.read", "operator.pairing"],
          open,
        );
        await waitForSolid(() => expect(nonAdmin.page.container.textContent).toContain("Purr"));
        openDeviceDisclosures(nonAdmin.page.container);
        expect(terminalButtons(nonAdmin.page.container)).toHaveLength(0);
        expect(open).not.toHaveBeenCalled();
      });
    });
  });

  it.each(["success", "failure", "reconnect", "navigation"])(
    "presents a pending approval until %s without changing its owner",
    async (outcome) => {
      const approved = createDeferred<unknown>();
      const inventory = {
        paired: [{ deviceId: "paired-1", displayName: "Paired browser", roles: ["operator"] }],
        pending: [
          { requestId: "request-1", deviceId: "device-1", displayName: "Browser" },
          { requestId: "request-2", deviceId: "device-2", displayName: "Tablet" },
        ],
      };
      const request = vi.fn(async (method: string) => {
        if (method === "device.pair.approve") {
          return approved.promise;
        }
        if (method === "device.pair.list") {
          return structuredClone(inventory);
        }
        return responseFor(method);
      });
      const { client } = clientFor(request);
      const fixture = gatewayFixture(gatewaySnapshot(client));
      const page = mountPage(fixture, {
        nodes: [{ nodeId: "node-1" }],
        devicesList: inventory,
      });
      const approve = () => button(page.container, t("devices.inventory.approve"));
      await waitForSolid(() => expect(approve().disabled).toBe(false));
      const details = Array.from(
        page.container.querySelectorAll<HTMLDetailsElement>("details.device-entry"),
      ).find((element) => element.textContent?.includes("Paired browser"));
      if (!details) {
        throw new Error("Expected the paired browser details");
      }
      details.open = true;
      approve().click();
      try {
        await waitForSolid(() => expect(approve().disabled).toBe(true));
        expect(
          page.container.querySelector<HTMLButtonElement>('button[aria-label="Approve Tablet"]')
            ?.disabled,
        ).toBe(false);
        expect(details.isConnected).toBe(true);
        expect(details.open).toBe(true);
        expect(
          request.mock.calls.filter(([method]) => method === "device.pair.approve"),
        ).toHaveLength(1);
        if (outcome === "reconnect") {
          fixture.emitSnapshot(gatewaySnapshot(client, false));
          fixture.emitSnapshot(gatewaySnapshot(client));
          await waitForSolid(() => expect(approve().disabled).toBe(false));
        } else if (outcome === "navigation") {
          page.leaveRoute();
          await waitForSolid(() => expect(approve().disabled).toBe(false));
        } else if (outcome === "failure") {
          approved.reject(new Error("Approval denied"));
          await waitForSolid(() => expect(page.container.textContent).toContain("Approval denied"));
          expect(approve().disabled).toBe(false);
        } else {
          approved.resolve({});
          await waitForSolid(() => expect(approve().disabled).toBe(false));
        }
        if (outcome !== "reconnect") {
          expect(details.isConnected).toBe(true);
          expect(details.open).toBe(true);
        }
      } finally {
        approved.resolve({});
      }
    },
  );
});
