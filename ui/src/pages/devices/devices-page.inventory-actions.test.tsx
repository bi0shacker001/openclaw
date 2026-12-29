/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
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
