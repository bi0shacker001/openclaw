import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  NODE_UPDATE_COMMAND,
  NODE_ROLE_CONVERT_COMMAND,
  NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
} from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import { VERSION } from "../../version.js";
import { updateNodeRunnerInventory } from "../node-registry-private.js";
import { clearRemovedNodeRuntimeState } from "../node-runtime-state.js";
import { createClient } from "./devices.test-support.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { invokeNodeRequest } from "./nodes.invoke.test-support.js";
import {
  nodeRoleConversionHandlers,
  projectConvertedBinding,
  readNodeRoleConversionStatus,
} from "./nodes.role-conversion.js";

const configMutation = vi.hoisted(() => vi.fn());
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  mutateConfigFileWithRetry: configMutation,
}));

const nodeId = "a".repeat(64),
  otherId = "b".repeat(64),
  workspacePath = "/home/fixture/workspace";
function cfg(): OpenClawConfig {
  return {
    agents: { list: [{ id: "fixture" }, { id: "other" }] },
    cloudWorkers: {
      profiles: {
        selected: { provider: "device", settings: { device: nodeId, inference: "gateway" } },
        other: { provider: "device", settings: { device: otherId, inference: "gateway" } },
      },
    },
  };
}
const conversion = {
  nodeId,
  agentId: "fixture",
  profileId: "selected",
  mode: "managed" as const,
  previousBinding: undefined,
};
describe("native node conversion binding", () => {
  it("only attaches the selected persona after verified workspace", () => {
    const config = cfg();
    projectConvertedBinding(config, conversion, workspacePath);
    expect(config.cloudWorkers?.requiredAgentDevices?.fixture).toEqual({
      workerType: "managed",
      profileId: "selected",
      deviceId: nodeId,
      workspacePath,
    });
  });
  it("refuses unrelated existing device/profile or changed binding", () => {
    const config = cfg();
    config.cloudWorkers!.requiredAgentDevices = {
      fixture: { deviceId: otherId, profileId: "other" },
    };
    expect(() => projectConvertedBinding(config, conversion, workspacePath)).toThrow();
  });
  it("retains unrelated bindings when converting back; only exact matching binding clears", () => {
    const config = cfg();
    const previous = {
      workerType: "managed" as const,
      deviceId: nodeId,
      profileId: "selected",
      workspacePath,
    };
    config.cloudWorkers!.requiredAgentDevices = {
      fixture: previous,
      other: { deviceId: otherId, profileId: "other" },
    };
    projectConvertedBinding(config, { ...conversion, mode: "ordinary", previousBinding: previous });
    expect(config.cloudWorkers?.requiredAgentDevices).toEqual({
      other: { deviceId: otherId, profileId: "other" },
    });
  });
  it("does not leave required scheduled jobs referring to an unbound persona", () => {
    const config = cfg(),
      previous = {
        workerType: "managed" as const,
        deviceId: nodeId,
        profileId: "selected",
        workspacePath,
      };
    config.cloudWorkers!.requiredAgentDevices = { fixture: previous };
    config.cloudWorkers!.requiredAgentCronJobs = {
      "93438421-154a-4107-9abe-77a1851b03ae": "fixture",
    };
    expect(() =>
      projectConvertedBinding(config, {
        ...conversion,
        mode: "ordinary",
        previousBinding: previous,
      }),
    ).toThrow(/scheduled jobs/);
  });
});

it("creates the native exact bundle profile only on managed commit, never overwrites a name conflict", () => {
  const config: OpenClawConfig = { agents: { entries: { fixture: {} } } };
  const request = { ...conversion, profileId: "managed-fixture" };
  projectConvertedBinding(config, request, workspacePath);
  expect(config.cloudWorkers?.profiles?.["managed-fixture"]).toEqual({
    provider: "device",
    install: "bundle",
    settings: { device: nodeId, inference: "gateway" },
  });
  const conflict: OpenClawConfig = {
    agents: { entries: { fixture: {} } },
    cloudWorkers: {
      profiles: { "managed-fixture": { provider: "device", settings: { device: otherId } } },
    },
  };
  const before = structuredClone(conflict);
  expect(() => projectConvertedBinding(conflict, request, workspacePath)).toThrow(
    /managed-fixture.*not compatible/,
  );
  expect(conflict).toEqual(before);
});

it("can bind the implicit main persona without requiring a prior chat or explicit roster", () => {
  const config: OpenClawConfig = {};
  projectConvertedBinding(
    config,
    { ...conversion, agentId: "main", profileId: "managed-main" },
    workspacePath,
  );
  expect(config.cloudWorkers?.requiredAgentDevices?.main).toMatchObject({
    workerType: "managed",
    deviceId: nodeId,
    workspacePath,
  });
  expect(() =>
    projectConvertedBinding(
      { agents: { entries: {} } },
      { ...conversion, agentId: "main", profileId: "managed-main" },
      workspacePath,
    ),
  ).toThrow();
});

async function requestConversion(
  h: NodeEventHarness,
  client: ReturnType<NodeEventHarness["register"]>,
  mode: "ordinary" | "managed",
  profileId = "managed-fixture",
) {
  const send = vi.spyOn(client.socket, "send");
  send.mockClear();
  const pending = invokeNodeRequest(
    nodeRoleConversionHandlers["node.role.convert"]!,
    h.context,
    createClient(["operator.admin"]),
    "node.role.convert",
    { nodeId, agentId: "fixture", profileId, mode },
  );
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const frame = send.mock.calls
    .map(([raw]) => JSON.parse(String(raw)))
    .find((frame) => frame.event === "node.invoke.request");
  const payload = expectDefined(frame, "actual native role request").payload;
  expect(payload.command).toBe(NODE_ROLE_CONVERT_COMMAND);
  const requestId = JSON.parse(payload.paramsJSON).requestId;
  h.nodeRegistry.handleInvokeResult({
    id: payload.id,
    nodeId,
    connId: client.connId,
    ok: true,
    payloadJSON: JSON.stringify({ requestId }),
  });
  await pending;
  expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe("restarting");
  return requestId;
}

function publishPersona(
  h: NodeEventHarness,
  connId: string,
  workerType: "persona" | "managed",
  workspace = workspacePath,
) {
  return updateNodeRunnerInventory({
    registry: h.nodeRegistry,
    nodeId,
    connId,
    declaration: {
      protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
      workerHost: {
        enabled: true,
        capacity: { total: 1, available: 1 },
        persona: { workerType, agentId: "fixture", workspacePath: workspace },
      },
    },
  });
}

it.each([true, false])(
  "adopts a legacy persona only with its original signed workspace (%s)",
  async (same) => {
    const h = new NodeEventHarness();
    let config = cfg();
    config.cloudWorkers!.requiredAgentDevices = {
      fixture: { workerType: "persona", profileId: "selected", deviceId: nodeId, workspacePath },
    };
    Object.assign(h.context, { getRuntimeConfig: () => config });
    configMutation.mockClear();
    configMutation.mockImplementation(async ({ mutate }) => {
      const draft = structuredClone(config);
      await mutate(draft);
      config = draft;
    });
    const legacy = h.register("legacy", nodeId, "node-host", "linux", {
      commands: [NODE_ROLE_CONVERT_COMMAND],
    });
    publishPersona(h, "legacy", "persona");
    const requestId = await requestConversion(h, legacy, "managed", "selected");
    const managed = h.register("managed", nodeId, "node-host", "linux", {
      commands: [NODE_ROLE_CONVERT_COMMAND, NODE_MANAGED_GATEWAY_CONTROL_COMMAND],
    });
    publishPersona(h, "managed", "managed", same ? workspacePath : "/home/other/workspace");
    await h.send(managed, { requestId, mode: "managed", agentId: "fixture" }, "node.role.status");
    expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe(
      same ? "done" : "failed",
    );
    expect(config.cloudWorkers?.requiredAgentDevices?.fixture).toMatchObject({
      workerType: same ? "managed" : "persona",
      profileId: "selected",
      deviceId: nodeId,
      workspacePath,
    });
    expect(configMutation).toHaveBeenCalledTimes(same ? 1 : 0);
  },
);

it.each([
  { same: true, reportedBeforeUpdate: true },
  { same: false, reportedBeforeUpdate: true },
  { same: true, reportedBeforeUpdate: false },
  { same: false, reportedBeforeUpdate: false },
])(
  "rechecks the legacy persona after updating ($same, $reportedBeforeUpdate)",
  async ({ same, reportedBeforeUpdate }) => {
    const h = new NodeEventHarness();
    const config = cfg();
    config.cloudWorkers!.requiredAgentDevices = {
      fixture: { workerType: "persona", profileId: "selected", deviceId: nodeId, workspacePath },
    };
    Object.assign(h.context, { getRuntimeConfig: () => config });
    const old = h.register("old", nodeId, "node-host", "linux", {
      version: "2026.11.1",
      commands: [NODE_UPDATE_COMMAND],
    });
    if (reportedBeforeUpdate) publishPersona(h, "old", "persona");
    const send = vi.spyOn(old.socket, "send");
    const pending = invokeNodeRequest(
      nodeRoleConversionHandlers["node.role.convert"]!,
      h.context,
      createClient(["operator.admin"]),
      "node.role.convert",
      { nodeId, agentId: "fixture", profileId: "selected", mode: "managed" },
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const update = JSON.parse(String(send.mock.calls[0]![0])).payload;
    expect(update.command).toBe(NODE_UPDATE_COMMAND);
    h.nodeRegistry.handleInvokeResult({
      id: update.id,
      nodeId,
      connId: "old",
      ok: true,
      payloadJSON: JSON.stringify({ requestId: "upgrade" }),
    });
    const fresh = h.register("fresh", nodeId, "node-host", "linux", {
      version: VERSION,
      commands: [NODE_ROLE_CONVERT_COMMAND],
    });
    publishPersona(h, "fresh", "persona", same ? workspacePath : "/home/other/workspace");
    const next = vi.spyOn(fresh.socket, "send");
    if (same) {
      await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
      const convert = JSON.parse(String(next.mock.calls[0]![0])).payload;
      expect(convert.command).toBe(NODE_ROLE_CONVERT_COMMAND);
      h.nodeRegistry.handleInvokeResult({
        id: convert.id,
        nodeId,
        connId: "fresh",
        ok: true,
        payloadJSON: convert.paramsJSON,
      });
    }
    await pending;
    if (!same) {
      expect(next).not.toHaveBeenCalled();
    }
    expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe(
      same ? "restarting" : "failed",
    );
  },
);

it("only commits the exact new authenticated node binding once, and demotes after its own reconnect", async () => {
  const h = new NodeEventHarness();
  let config: OpenClawConfig = { agents: { entries: { fixture: {}, other: {} } } };
  Object.assign(h.context, { getRuntimeConfig: () => config });
  configMutation.mockClear();
  configMutation.mockImplementation(async ({ mutate }) => {
    const draft = structuredClone(config);
    await mutate(draft);
    config = draft;
  });
  const current = h.register("old", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND],
  });
  const request = (client: typeof current, mode: "ordinary" | "managed") =>
    requestConversion(h, client, mode);
  const requestId = await request(current, "managed");
  expect(config.cloudWorkers?.requiredAgentDevices).toBeUndefined();
  await h.send(current, { requestId, mode: "managed", agentId: "fixture" }, "node.role.status");
  expect(configMutation).not.toHaveBeenCalled();
  const managed = h.register("managed", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND, NODE_MANAGED_GATEWAY_CONTROL_COMMAND],
  });
  expect(
    updateNodeRunnerInventory({
      registry: h.nodeRegistry,
      nodeId,
      connId: "managed",
      declaration: {
        protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
        workerHost: {
          enabled: true,
          capacity: { total: 1, available: 1 },
          persona: { workerType: "managed", agentId: "fixture", workspacePath },
        },
      },
    }),
  ).toEqual({ changed: true });
  await h.send(managed, { requestId, mode: "managed", agentId: "fixture" }, "node.role.status");
  expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe("done");
  expect(config.cloudWorkers?.profiles?.["managed-fixture"]).toMatchObject({
    provider: "device",
    install: "bundle",
    settings: { device: nodeId, inference: "gateway" },
  });
  expect(config.cloudWorkers?.requiredAgentDevices?.fixture).toMatchObject({
    workerType: "managed",
    deviceId: nodeId,
    workspacePath,
  });
  await h.send(managed, { requestId, mode: "managed", agentId: "fixture" }, "node.role.status");
  expect(configMutation).toHaveBeenCalledTimes(1);
  const demote = await request(managed, "ordinary");
  const ordinary = h.register("ordinary", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND],
  });
  await h.send(ordinary, { requestId: demote, mode: "ordinary" }, "node.role.status");
  expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe("done");
  expect(config.cloudWorkers?.requiredAgentDevices).toBeUndefined();
  expect(configMutation).toHaveBeenCalledTimes(2);
  // Parent lost its pending conversion record, but the signed node has the
  // exact managed identity. Explicit demotion must still be possible.
  const orphan = h.register("orphan", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND, NODE_MANAGED_GATEWAY_CONTROL_COMMAND],
  });
  updateNodeRunnerInventory({
    registry: h.nodeRegistry,
    nodeId,
    connId: "orphan",
    declaration: {
      protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
      workerHost: {
        enabled: true,
        capacity: { total: 1, available: 1 },
        persona: { workerType: "managed", agentId: "fixture", workspacePath },
      },
    },
  });
  const orphanDemote = await request(orphan, "ordinary");
  const recovered = h.register("recovered", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND],
  });
  await h.send(recovered, { requestId: orphanDemote, mode: "ordinary" }, "node.role.status");
  expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe("done");
  expect(configMutation).toHaveBeenCalledTimes(2);
});

it("ends a pending conversion when the node pairing is revoked so the re-paired node can convert", async () => {
  const h = new NodeEventHarness();
  const config: OpenClawConfig = { agents: { entries: { fixture: {} } } };
  Object.assign(h.context, { getRuntimeConfig: () => config });
  configMutation.mockClear();
  const old = h.register("old", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND],
  });
  const stale = await requestConversion(h, old, "managed");
  clearRemovedNodeRuntimeState({ nodeId, context: h.context });
  h.nodeRegistry.unregister("old");
  expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)).toBeUndefined();
  h.binding = { ...h.binding, generation: "generation-2" };
  const repaired = h.register("repaired", nodeId, "node-host", "linux", {
    commands: [NODE_ROLE_CONVERT_COMMAND],
  });
  await h.send(
    repaired,
    { requestId: stale, mode: "managed", agentId: "fixture" },
    "node.role.status",
  );
  expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)).toBeUndefined();
  const fresh = await requestConversion(h, repaired, "managed");
  expect(fresh).not.toBe(stale);
  expect(configMutation).not.toHaveBeenCalled();
});

it.each(["success", "wrong version", "changed pairing", "update refused", "missing command"])(
  "updates before converting an older node: %s",
  async (scenario) => {
    const correct = scenario === "success";
    const h = new NodeEventHarness();
    Object.assign(h.context, { getRuntimeConfig: cfg });
    const old = h.register("old", nodeId, "node-host", "linux", {
      version: "2026.11.1",
      commands: [NODE_UPDATE_COMMAND],
    });
    const send = vi.spyOn(old.socket, "send");
    const pending = invokeNodeRequest(
      nodeRoleConversionHandlers["node.role.convert"]!,
      h.context,
      createClient(["operator.admin"]),
      "node.role.convert",
      { nodeId, agentId: "fixture", profileId: "selected", mode: "managed" },
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const update = JSON.parse(String(send.mock.calls[0]![0])).payload;
    expect(update.command).toBe(NODE_UPDATE_COMMAND);
    expect(JSON.parse(update.paramsJSON).targetVersion).toBe(VERSION);
    h.nodeRegistry.handleInvokeResult({
      id: update.id,
      nodeId,
      connId: "old",
      ok: scenario !== "update refused",
      payloadJSON: JSON.stringify({ requestId: "upgrade" }),
    });
    if (scenario === "changed pairing") h.binding = { ...h.binding, generation: "generation-2" };
    const fresh = h.register("fresh", nodeId, "node-host", "linux", {
      version: scenario === "wrong version" ? "2026.11.2" : VERSION,
      commands: scenario === "missing command" ? [] : [NODE_ROLE_CONVERT_COMMAND],
    });
    const next = vi.spyOn(fresh.socket, "send");
    if (correct) {
      await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
      const convert = JSON.parse(String(next.mock.calls[0]![0])).payload;
      expect(convert.command).toBe(NODE_ROLE_CONVERT_COMMAND);
      h.nodeRegistry.handleInvokeResult({
        id: convert.id,
        nodeId,
        connId: "fresh",
        ok: true,
        payloadJSON: convert.paramsJSON,
      });
    }
    const reply = await pending;
    expect(reply).toHaveBeenCalledTimes(1);
    if (!correct) expect(next).not.toHaveBeenCalled();
    expect(readNodeRoleConversionStatus(h.nodeRegistry, nodeId)?.phase).toBe(
      correct ? "restarting" : "failed",
    );
  },
);
