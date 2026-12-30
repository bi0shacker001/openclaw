import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { NODE_UPDATE_COMMAND } from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import { VERSION } from "../../version.js";
import {
  getNodeWorkerSupervisorTransport,
  readNodeUpdateStatus,
  updateNodeRunnerInventory,
} from "../node-registry-private.js";
import { createClient } from "./devices.test-support.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { expectNodeFailure, invokeNodeRequest } from "./nodes.invoke.test-support.js";
import { nodePairingHandlers } from "./nodes.pairing.js";
import type { GatewayClient } from "./types.js";

const sourceFixture = vi.hoisted(() => ({
  version: undefined as string | undefined,
  pin: null as { metadataCommit: string; sourceCommit: string } | null,
}));
vi.mock("../../version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../version.js")>();
  return {
    ...actual,
    get VERSION() {
      return sourceFixture.version ?? actual.VERSION;
    },
    resolveRuntimeServiceForkDevSourcePin: () => sourceFixture.pin,
  };
});

const requestUpdate = (h: NodeEventHarness, client: GatewayClient | null = null) =>
  invokeNodeRequest(nodePairingHandlers["node.update"]!, h.context, client, "node.update", {
    nodeId: "node-1",
  });
const connect = (h: NodeEventHarness, connId: string, version: string) =>
  h.register(connId, "node-1", "node-host", "linux", {
    version,
    commands: [NODE_UPDATE_COMMAND],
  });
const status = (h: NodeEventHarness) => readNodeUpdateStatus(h.nodeRegistry, "node-1");

async function startUpdate(h: NodeEventHarness) {
  const client = connect(h, "old", "2026.1.1");
  const send = vi.spyOn(client.socket, "send");
  const pending = requestUpdate(h);
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const frame = send.mock.calls
    .map(([data]) => JSON.parse(String(data)))
    .find((message) => message.event === "node.invoke.request");
  const invoke = expectDefined(frame, "update request sent to the node").payload;
  const { targetVersion } = JSON.parse(invoke.paramsJSON);
  const requestId = "request-1";
  expect(invoke.command).toBe(NODE_UPDATE_COMMAND);
  expect(targetVersion).toBe(VERSION);
  h.nodeRegistry.handleInvokeResult({
    id: invoke.id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({ requestId }),
  });
  expect(await pending).toHaveBeenCalledWith(true, { nodeId: "node-1", requestId }, undefined);
  await h.send(client, { requestId, phase: "restarting", targetVersion }, "node.update.status");
  return { requestId, targetVersion };
}

it("refuses a node that is offline or does not advertise updates", async () => {
  const h = new NodeEventHarness();
  expectNodeFailure(await requestUpdate(h), { message: expect.stringContaining("offline") });
  h.register("legacy");
  expectNodeFailure(await requestUpdate(h), {
    message: expect.stringContaining(
      "stop the node, run openclaw update, then start the node again",
    ),
  });
  expect(status(h)).toBeUndefined();
});

it("tells a caller who is not an admin how to update another device", async () => {
  const h = new NodeEventHarness();
  const send = vi.spyOn(connect(h, "old", "2026.1.1").socket, "send");
  send.mockClear();
  const client = createClient(["operator.pairing"], "other-device", { isDeviceTokenAuth: true });
  expectNodeFailure(await requestUpdate(h, client), {
    message:
      "Only an admin can update another device from here. On the device, stop the node, run openclaw update, then start the node again.",
  });
  expect(send).not.toHaveBeenCalled();
});

it("refuses an update that Gateway policy denies without asking the node", async () => {
  const h = new NodeEventHarness();
  const send = vi.spyOn(connect(h, "old", "2026.1.1").socket, "send");
  h.nodeRegistry.refreshRuntimePolicy({
    gateway: { nodes: { commands: { deny: [NODE_UPDATE_COMMAND] } } },
  });
  send.mockClear();
  expectNodeFailure(await requestUpdate(h), {
    message: expect.stringContaining(
      "stop the node, run openclaw update, then start the node again",
    ),
  });
  expect(send.mock.calls.filter(([data]) => String(data).includes(NODE_UPDATE_COMMAND))).toEqual(
    [],
  );
  expect(status(h)).toBeUndefined();
});

it("reports success once the node reconnects on the requested version", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  connect(h, "new", update.targetVersion);
  expect(status(h)).toEqual({ ...update, phase: "done" });
  connect(h, "same", update.targetVersion);
  expect(status(h)).toEqual({ ...update, phase: "done" });
  connect(h, "newer", "2999.1.1");
  expect(status(h)).toBeUndefined();
});

it("keeps an unsaved-update warning until the node runs another version", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  const client = connect(h, "new", update.targetVersion);
  const unsaved = { ...update, phase: "done", reason: "It could not be saved for the next start." };
  await h.send(client, unsaved, "node.update.status");
  connect(h, "same", update.targetVersion);
  expect(status(h)).toEqual(unsaved);
  connect(h, "previous", "2026.1.1");
  expect(status(h)).toBeUndefined();
});

it("replaces the version mismatch with the node's rollback reason after reconnect", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  const client = connect(h, "rolled-back", "2026.1.1");
  expect(status(h)).toMatchObject({
    phase: "failed",
    reason: expect.stringContaining("2026.1.1"),
  });
  const rollback = { ...update, phase: "failed", reason: "The new version exited with code 42." };
  await h.send(client, rollback, "node.update.status");
  expect(status(h)).toEqual(rollback);
  expect(h.changes()).toContainEqual({ nodeId: "node-1" });
  connect(h, "still-old", "2026.1.1");
  expect(status(h)).toEqual(rollback);
  connect(h, "updated-later", update.targetVersion);
  expect(status(h)).toBeUndefined();
});

it("does not mark a managed node update successful when an unrequested newer version reconnects", async () => {
  const h = new NodeEventHarness();
  h.nodeRegistry.refreshRuntimePolicy({
    cloudWorkers: {
      requiredAgentDevices: {
        example: {
          workerType: "managed",
          deviceId: "node-1",
          profileId: "example",
          workspacePath: "/data/example",
        },
      },
    },
  });
  const update = await startUpdate(h);
  const client = connect(h, "drifted", "2999.1.1");
  expect(status(h)).toMatchObject({
    ...update,
    phase: "failed",
    reason: expect.stringContaining("2999.1.1"),
  });
  const rollback = { ...update, phase: "failed", reason: "The exact candidate could not run." };
  await h.send(client, rollback, "node.update.status");
  expect(status(h)).toEqual(rollback);
  connect(h, "still-drifted", "2999.1.1");
  expect(status(h)).toEqual(rollback);
  connect(h, "exact-recovery", update.targetVersion);
  expect(status(h)).toBeUndefined();
});

const managedPersona = { agentId: "example", workspacePath: "/data/example" };

function publishManagedInventory(
  h: NodeEventHarness,
  connId: string,
  workerType: "managed" | "persona" = "managed",
  source?: {
    forkDevSource: null | { metadataCommit: string; sourceCommit: string };
    forkSourceTransition: true;
  },
) {
  expect(
    updateNodeRunnerInventory({
      registry: h.nodeRegistry,
      nodeId: "node-1",
      connId,
      declaration: {
        protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
        workerHost: {
          enabled: true,
          capacity: { total: 1, available: 1 },
          persona: { workerType, ...managedPersona },
          ...source,
        },
      },
    }),
  ).toEqual({ changed: true });
}

function alignManaged(h: NodeEventHarness, timeoutMs = 2_000) {
  return expectDefined(
    getNodeWorkerSupervisorTransport(h.nodeRegistry).alignManagedNodeVersion,
    "managed alignment",
  )({
    nodeId: "node-1",
    persona: managedPersona,
    targetVersion: VERSION,
    assertCurrent: () => {},
    timeoutMs,
  });
}

function updateRequests(client: ReturnType<typeof connect>) {
  return vi
    .mocked(client.socket.send)
    .mock.calls.map(([data]) => JSON.parse(String(data)))
    .filter((message) => message.event === "node.invoke.request")
    .map((message) => message.payload);
}

it("aligns an exact managed node through the real registry and native update request", async () => {
  const h = new NodeEventHarness();
  h.nodeRegistry.refreshRuntimePolicy({
    cloudWorkers: {
      requiredAgentDevices: {
        example: {
          workerType: "managed",
          deviceId: "node-1",
          profileId: "example",
          workspacePath: managedPersona.workspacePath,
        },
      },
    },
  });
  const old = connect(h, "old", "2026.1.1");
  publishManagedInventory(h, "old");
  const running = alignManaged(h);
  const outcome = expect(running).resolves.toBeUndefined();
  await vi.waitFor(() => expect(updateRequests(old)).toHaveLength(1));
  const [invoke] = updateRequests(old);
  expect(invoke.command).toBe(NODE_UPDATE_COMMAND);
  expect(JSON.parse(invoke.paramsJSON)).toEqual({ targetVersion: VERSION });
  const requestId = "managed-request";
  h.nodeRegistry.handleInvokeResult({
    id: invoke.id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({ requestId }),
  });
  await h.send(
    old,
    { requestId, phase: "restarting", targetVersion: VERSION },
    "node.update.status",
  );
  const next = connect(h, "new", VERSION);
  publishManagedInventory(h, "new");
  await outcome;
  expect(status(h)).toEqual({ requestId, phase: "done", targetVersion: VERSION });
  expect(updateRequests(next)).toEqual([]);
  await alignManaged(h);
  expect(updateRequests(next)).toEqual([]);
});

it("does not ask an offline, ordinary or unproven node to update", async () => {
  const h = new NodeEventHarness();
  await expect(alignManaged(h)).rejects.toThrow(/offline or has no current signed transport/);
  const client = connect(h, "old", "2026.1.1");
  await expect(alignManaged(h)).rejects.toThrow(/no current signed transport/);
  publishManagedInventory(h, "old", "persona");
  await expect(alignManaged(h)).rejects.toThrow(/mismatch/);
  expect(updateRequests(client)).toEqual([]);
  expect(status(h)).toBeUndefined();
});

it("keeps ordinary node version settlement compatible with a newer release", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  connect(h, "newer", "2999.1.1");
  expect(status(h)).toEqual({ ...update, phase: "done" });
});

it("passes the exact qualified Dev source to a bound managed node from Devices, without declaring success on version alone", async () => {
  const pin = { metadataCommit: "a".repeat(40), sourceCommit: "b".repeat(40) };
  sourceFixture.version = "2026.12.24-beta.3.omw.42";
  sourceFixture.pin = pin;
  try {
    const h = new NodeEventHarness();
    const config = {
      cloudWorkers: {
        requiredAgentDevices: {
          example: {
            workerType: "managed" as const,
            deviceId: "node-1",
            profileId: "example",
            workspacePath: managedPersona.workspacePath,
          },
        },
      },
    };
    h.context.getRuntimeConfig = () => config;
    h.nodeRegistry.refreshRuntimePolicy(config);
    const client = connect(h, "old", VERSION);
    publishManagedInventory(h, "old", "managed", {
      forkDevSource: null,
      forkSourceTransition: true,
    });
    const pending = requestUpdate(h);
    await vi.waitFor(() => expect(updateRequests(client)).toHaveLength(1));
    const [invoke] = updateRequests(client);
    expect(JSON.parse(invoke.paramsJSON)).toEqual({ targetVersion: VERSION, devSource: pin });
    const requestId = "dev-request";
    h.nodeRegistry.handleInvokeResult({
      id: invoke.id,
      nodeId: "node-1",
      connId: "old",
      ok: true,
      payloadJSON: JSON.stringify({ requestId }),
    });
    expect(await pending).toHaveBeenCalledWith(true, { nodeId: "node-1", requestId }, undefined);
    await h.send(
      client,
      { requestId, phase: "restarting", targetVersion: VERSION, devSource: pin },
      "node.update.status",
    );
    const next = connect(h, "new", VERSION);
    expect(status(h)).toMatchObject({ phase: "restarting", devSource: pin });
    publishManagedInventory(h, "new", "managed", {
      forkDevSource: pin,
      forkSourceTransition: true,
    });
    await h.send(
      next,
      { requestId, phase: "done", targetVersion: VERSION, devSource: pin },
      "node.update.status",
    );
    expect(status(h)).toMatchObject({ phase: "done", devSource: pin });
  } finally {
    sourceFixture.version = undefined;
    sourceFixture.pin = null;
  }
});
