import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import {
  NODE_LAUNCHER_REFRESH_COMMAND,
  NODE_ROLE_CONVERT_COMMAND,
  NODE_UPDATE_COMMAND,
} from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import { VERSION } from "../../version.js";
import { readNodeUpdateStatus } from "../node-registry-private.js";
import { createClient } from "./devices.test-support.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { expectNodeFailure, invokeNodeRequest } from "./nodes.invoke.test-support.js";
import { nodeHandlers } from "./nodes.js";
import { nodePairingHandlers } from "./nodes.pairing.js";
import type { GatewayClient } from "./types.js";

vi.mock("../../infra/device-pairing-node-facts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-pairing-node-facts.js")>()),
  updatePairedNodeSessionHost: vi.fn(async () => true),
}));

const admin = () => createClient(["operator.admin", "operator.pairing"]);
const requestForce = (h: NodeEventHarness, client: GatewayClient | null = admin()) =>
  invokeNodeRequest(nodePairingHandlers["node.update"]!, h.context, client, "node.update", {
    nodeId: "node-1",
    force: true,
  });
const connect = (h: NodeEventHarness, connId: string, version: string) =>
  h.register(connId, "node-1", "node-host", "linux", {
    version,
    commands: [NODE_UPDATE_COMMAND],
  });
const status = (h: NodeEventHarness) => readNodeUpdateStatus(h.nodeRegistry, "node-1");

function sentInvoke(send: { mock: { calls: unknown[][] } }) {
  const frame = send.mock.calls
    .map(([data]) => JSON.parse(String(data)))
    .find((message) => message.event === "node.invoke.request");
  return expectDefined(frame, "update request sent to the node").payload;
}

async function reportManaged(
  h: NodeEventHarness,
  client: ReturnType<typeof connect>,
  forceReinstall = true,
) {
  const respond = await invokeNodeRequest(
    nodeHandlers["node.runnerInventory.update"]!,
    h.context,
    client,
    "node.runnerInventory.update",
    {
      protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
      workerHost: {
        enabled: true,
        persona: { workerType: "managed", agentId: "agent-1", workspacePath: "/work/agent-1" },
        capacity: { total: 1, available: 1 },
        ...(forceReinstall ? { forceReinstall: true } : {}),
      },
    },
  );
  expect(respond).toHaveBeenCalledWith(true, { nodeId: "node-1" }, undefined);
}

async function startForce(h: NodeEventHarness) {
  const client = connect(h, "current", VERSION);
  await reportManaged(h, client);
  const send = vi.spyOn(client.socket, "send");
  const pending = requestForce(h);
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  return { client, pending, invoke: sentInvoke(send) };
}

function reply(h: NodeEventHarness, id: string, result: Record<string, unknown>) {
  h.nodeRegistry.handleInvokeResult({
    id,
    nodeId: "node-1",
    connId: "current",
    ...result,
  } as Parameters<typeof h.nodeRegistry.handleInvokeResult>[0]);
}

describe("forced same-version node update", () => {
  it("asks an eligible connected node to reinstall exactly the Gateway version", async () => {
    const h = new NodeEventHarness();
    const { pending, invoke } = await startForce(h);
    expect(JSON.parse(invoke.paramsJSON)).toEqual({ targetVersion: VERSION, force: true });
    reply(h, invoke.id, {
      ok: true,
      payloadJSON: JSON.stringify({ requestId: "force-1", force: true }),
    });
    expect(await pending).toHaveBeenCalledWith(
      true,
      { nodeId: "node-1", requestId: "force-1" },
      undefined,
    );
  });

  it("does not turn a force request into an ordinary request on an older runner", async () => {
    const h = new NodeEventHarness();
    const { pending, invoke } = await startForce(h);
    reply(h, invoke.id, { ok: true, payloadJSON: JSON.stringify({ requestId: "ordinary-1" }) });
    expectNodeFailure(await pending, {
      message: expect.stringContaining("cannot reinstall it yet"),
    });
  });

  it("surfaces a launcher that refuses the reinstall and publishes no progress", async () => {
    const h = new NodeEventHarness();
    const { pending, invoke } = await startForce(h);
    reply(h, invoke.id, {
      ok: false,
      error: { code: "UNAVAILABLE", message: "Refresh the launcher first." },
    });
    expectNodeFailure(await pending, { message: expect.stringContaining("Refresh the launcher") });
    expect(status(h)).toBeUndefined();
  });

  it("refuses a non-admin caller without asking the node", async () => {
    const h = new NodeEventHarness();
    const send = vi.spyOn(connect(h, "current", VERSION).socket, "send");
    send.mockClear();
    const caller = createClient(["operator.pairing"], "node-1", { isDeviceTokenAuth: true });
    expectNodeFailure(await requestForce(h, caller), {
      message: "Only an admin can force a node update.",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses an offline node", async () => {
    const h = new NodeEventHarness();
    expectNodeFailure(await requestForce(h), { message: expect.stringContaining("offline") });
  });

  it.each(["2026.1.1", "2999.1.1", "unknown-build"])(
    "refuses to force a managed node on version %s instead of updating or downgrading it",
    async (version) => {
      const h = new NodeEventHarness();
      const client = connect(h, "other", version);
      await reportManaged(h, client);
      const send = vi.spyOn(client.socket, "send");
      send.mockClear();
      expectNodeFailure(await requestForce(h), {
        message: expect.stringContaining("only reinstalls the Gateway version"),
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("shows the node's own failure when a forced reinstall is rolled back", async () => {
    const h = new NodeEventHarness();
    const { client, pending, invoke } = await startForce(h);
    reply(h, invoke.id, {
      ok: true,
      payloadJSON: JSON.stringify({ requestId: "force-2", force: true }),
    });
    await pending;
    await h.send(
      client,
      { requestId: "force-2", phase: "restarting", targetVersion: VERSION },
      "node.update.status",
    );
    expect(status(h)).toMatchObject({ phase: "restarting" });
    const failure = {
      requestId: "force-2",
      phase: "failed",
      targetVersion: VERSION,
      reason: "The reinstalled runtime did not reconnect, so the previous one was restored.",
    };
    await h.send(connect(h, "restored", VERSION), failure, "node.update.status");
    expect(status(h)).toEqual(failure);
  });

  it("refuses without asking the node when it cannot reinstall and has no launcher to refresh", async () => {
    const h = new NodeEventHarness();
    const client = connect(h, "legacy", VERSION);
    await reportManaged(h, client, false);
    const send = vi.spyOn(client.socket, "send");
    send.mockClear();
    expectNodeFailure(await requestForce(h), {
      message: expect.stringContaining("cannot reinstall its current version"),
    });
    expect(send).not.toHaveBeenCalled();
    expect(status(h)).toBeUndefined();
  });

  it("refuses without asking the node while Gateway policy denies the update command", async () => {
    const h = new NodeEventHarness();
    const client = connect(h, "denied", VERSION);
    await reportManaged(h, client);
    h.nodeRegistry.refreshRuntimePolicy({
      gateway: { nodes: { commands: { deny: [NODE_UPDATE_COMMAND] } } },
    });
    const send = vi.spyOn(client.socket, "send");
    send.mockClear();
    expectNodeFailure(await requestForce(h), {
      message: expect.stringContaining("cannot update itself"),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a node that has not reported managed runner proof", async () => {
    const h = new NodeEventHarness();
    const send = vi.spyOn(connect(h, "unproven", VERSION).socket, "send");
    send.mockClear();
    expectNodeFailure(await requestForce(h), {
      message: expect.stringContaining("managed node that has reported"),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refreshes an explicitly bound node without current proof, then requires its exact managed identity", async () => {
    const h = new NodeEventHarness();
    h.context.getRuntimeConfig = () => ({
      cloudWorkers: {
        requiredAgentDevices: {
          "agent-1": {
            workerType: "managed",
            profileId: "agent-1",
            deviceId: "node-1",
            workspacePath: "/work/agent-1",
          },
        },
      },
    });
    const old = h.register("old", "node-1", "node-host", "linux", {
      version: VERSION,
      sessionCommandsCeiling: [NODE_UPDATE_COMMAND, NODE_LAUNCHER_REFRESH_COMMAND],
    });
    const send = vi.spyOn(old.socket, "send");
    const pending = requestForce(h);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const refresh = sentInvoke(send);
    expect(refresh.command).toBe(NODE_LAUNCHER_REFRESH_COMMAND);
    const requestId = JSON.parse(refresh.paramsJSON).requestId;
    h.nodeRegistry.handleInvokeResult({
      id: refresh.id,
      nodeId: "node-1",
      connId: "old",
      ok: true,
      payloadJSON: JSON.stringify({ requestId, phase: "restarting" }),
    });
    expect(await pending).toHaveBeenCalledWith(true, { nodeId: "node-1", requestId }, undefined);
    const refreshed = h.register("refreshed", "node-1", "node-host", "linux", {
      version: VERSION,
      sessionCommandsCeiling: [NODE_UPDATE_COMMAND, NODE_ROLE_CONVERT_COMMAND],
    });
    const updateSend = vi.spyOn(refreshed.socket, "send");
    await reportManaged(h, refreshed);
    await vi.waitFor(() => expect(updateSend).toHaveBeenCalled(), { timeout: 4000 });
    const update = sentInvoke(updateSend);
    expect(update.command).toBe(NODE_UPDATE_COMMAND);
    expect(JSON.parse(update.paramsJSON)).toEqual({ targetVersion: VERSION, force: true });
    h.nodeRegistry.handleInvokeResult({
      id: update.id,
      nodeId: "node-1",
      connId: "refreshed",
      ok: true,
      payloadJSON: JSON.stringify({ requestId: "forced-after-recovery", force: true }),
    });
  });

  it("does not refresh an unbound node without current managed proof", async () => {
    const h = new NodeEventHarness();
    const old = h.register("old", "node-1", "node-host", "linux", {
      version: VERSION,
      sessionCommandsCeiling: [NODE_UPDATE_COMMAND, NODE_LAUNCHER_REFRESH_COMMAND],
    });
    const send = vi.spyOn(old.socket, "send");
    send.mockClear();
    expectNodeFailure(await requestForce(h), {
      message: expect.stringContaining("managed node that has reported"),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("recovers a managed node on an old supervisor through the native launcher refresh, then forces the reinstall", async () => {
    const h = new NodeEventHarness();
    const old = h.register("old", "node-1", "node-host", "linux", {
      version: VERSION,
      sessionCommandsCeiling: [
        NODE_UPDATE_COMMAND,
        NODE_ROLE_CONVERT_COMMAND,
        NODE_LAUNCHER_REFRESH_COMMAND,
      ],
    });
    await reportManaged(h, old, false);
    const wait = (client: typeof old, command: string) => {
      const send = vi.spyOn(client.socket, "send");
      return async () => {
        await vi.waitFor(
          () => expect(send.mock.calls.some(([raw]) => String(raw).includes(command))).toBe(true),
          { timeout: 4000 },
        );
        const frame = send.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .find(
            (message) =>
              message.event === "node.invoke.request" && message.payload.command === command,
          );
        return expectDefined(frame, command).payload;
      };
    };
    const refreshRequest = wait(old, NODE_LAUNCHER_REFRESH_COMMAND);
    const pending = requestForce(h);
    const refresh = await refreshRequest();
    const refreshId = JSON.parse(refresh.paramsJSON).requestId;
    expect(JSON.parse(refresh.paramsJSON)).toEqual({ requestId: refreshId });
    h.nodeRegistry.handleInvokeResult({
      id: refresh.id,
      nodeId: "node-1",
      connId: "old",
      ok: true,
      payloadJSON: JSON.stringify({ requestId: refreshId, phase: "restarting" }),
    });
    expect(await pending).toHaveBeenCalledWith(
      true,
      { nodeId: "node-1", requestId: refreshId },
      undefined,
    );

    const refreshed = h.register("refreshed", "node-1", "node-host", "linux", {
      version: VERSION,
      sessionCommandsCeiling: [NODE_UPDATE_COMMAND, NODE_ROLE_CONVERT_COMMAND],
    });
    await reportManaged(h, refreshed, true);
    const forced = await wait(refreshed, NODE_UPDATE_COMMAND)();
    expect(JSON.parse(forced.paramsJSON)).toEqual({ targetVersion: VERSION, force: true });
    h.nodeRegistry.handleInvokeResult({
      id: forced.id,
      nodeId: "node-1",
      connId: "refreshed",
      ok: true,
      payloadJSON: JSON.stringify({ requestId: "forced-after-refresh", force: true }),
    });
  });
});
