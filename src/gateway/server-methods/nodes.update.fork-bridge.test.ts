import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { readForkCompatibilityBridge } from "../../infra/fork-release.js";
import {
  NODE_UPDATE_COMMAND,
  NODE_ROLE_CONVERT_COMMAND,
  NODE_LAUNCHER_REFRESH_COMMAND,
} from "../../infra/node-commands.js";
import { readNodeUpdateStatus } from "../node-registry-private.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { invokeNodeRequest } from "./nodes.invoke.test-support.js";
import { nodePairingHandlers } from "./nodes.pairing.js";

vi.mock("../../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../version.js")>()),
  VERSION: "2026.12.24-beta.3.omw.39",
}));
vi.mock("../../infra/fork-release.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/fork-release.js")>()),
  readForkCompatibilityBridge: vi.fn(async () => "2026.12.24-omw.34"),
}));

it.each([
  ["2026.12.21-omw.7", "2026.12.24-omw.34"],
  ["2026.12.24-omw.34", "2026.12.24-beta.3.omw.39"],
  ["2026.12.24-beta.3.omw.37", "2026.12.24-beta.3.omw.39"],
])("manual Devices update routes %s through the compatible target %s", async (version, target) => {
  vi.mocked(readForkCompatibilityBridge).mockClear();
  const h = new NodeEventHarness();
  const client = h.register("old", "node-1", "node-host", "linux", {
    version,
    commands: [NODE_UPDATE_COMMAND],
  });
  const send = vi.spyOn(client.socket, "send");
  const pending = invokeNodeRequest(
    nodePairingHandlers["node.update"]!,
    h.context,
    null,
    "node.update",
    {
      nodeId: "node-1",
    },
  );
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const frame = send.mock.calls
    .map(([data]) => JSON.parse(String(data)))
    .find((message) => message.event === "node.invoke.request");
  const invoke = expectDefined(frame, "update request sent to the node").payload;
  expect(invoke.command).toBe(NODE_UPDATE_COMMAND);
  expect(JSON.parse(invoke.paramsJSON)).toEqual({ targetVersion: target });
  expect(readForkCompatibilityBridge).toHaveBeenCalledTimes(version.includes("-omw.") ? 1 : 0);
  h.nodeRegistry.handleInvokeResult({
    id: invoke.id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({ requestId: "synthetic-update" }),
  });
  expect(await pending).toHaveBeenCalledWith(
    true,
    { nodeId: "node-1", requestId: "synthetic-update" },
    undefined,
  );
});

it("the same Devices update drives actual legacy carrier, same-pairing launcher refresh and modern package dispatch", async () => {
  const carrier = "2026.12.24-omw.38";
  const modern = "2026.12.24-beta.3.omw.39";
  vi.mocked(readForkCompatibilityBridge).mockResolvedValueOnce(carrier);
  const h = new NodeEventHarness();
  const old = h.register("old", "node-1", "node-host", "linux", {
    version: "2026.12.21-omw.7",
    commands: [NODE_UPDATE_COMMAND],
  });
  const prepare = (client: typeof old, command: string) => {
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
      return expectDefined(frame, "native request").payload;
    };
  };
  const oldRequest = prepare(old, NODE_UPDATE_COMMAND);
  const pending = invokeNodeRequest(
    nodePairingHandlers["node.update"]!,
    h.context,
    null,
    "node.update",
    { nodeId: "node-1" },
  );
  const oldInvoke = await oldRequest();
  expect(JSON.parse(oldInvoke.paramsJSON)).toEqual({ targetVersion: carrier });
  h.nodeRegistry.handleInvokeResult({
    id: oldInvoke.id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({ requestId: "bridge" }),
  });
  await pending;
  await h.send(
    old,
    { requestId: "bridge", phase: "restarting", targetVersion: carrier },
    "node.update.status",
  );
  const staged = h.register("carrier", "node-1", "node-host", "linux", {
    version: carrier,
    sessionCommandsCeiling: [
      NODE_UPDATE_COMMAND,
      NODE_ROLE_CONVERT_COMMAND,
      NODE_LAUNCHER_REFRESH_COMMAND,
    ],
  });
  const refresh = await prepare(staged, NODE_LAUNCHER_REFRESH_COMMAND)();
  const refreshId = JSON.parse(refresh.paramsJSON).requestId;
  h.nodeRegistry.handleInvokeResult({
    id: refresh.id,
    nodeId: "node-1",
    connId: "carrier",
    ok: true,
    payloadJSON: JSON.stringify({ requestId: refreshId, phase: "restarting" }),
  });
  const refreshed = h.register("refreshed", "node-1", "node-host", "linux", {
    version: carrier,
    sessionCommandsCeiling: [NODE_UPDATE_COMMAND, NODE_ROLE_CONVERT_COMMAND],
  });
  const final = await prepare(refreshed, NODE_UPDATE_COMMAND)();
  expect(JSON.parse(final.paramsJSON)).toEqual({ targetVersion: modern });
  h.nodeRegistry.handleInvokeResult({
    id: final.id,
    nodeId: "node-1",
    connId: "refreshed",
    ok: true,
    payloadJSON: JSON.stringify({ requestId: "modern" }),
  });
});

it("does not claim a modern update completed when the original launcher cannot refresh", async () => {
  const h = new NodeEventHarness();
  const carrier = "2026.12.24-omw.34";
  const old = h.register("old", "node-1", "node-host", "linux", {
    version: "2026.12.21-omw.7",
    commands: [NODE_UPDATE_COMMAND],
  });
  const send = vi.spyOn(old.socket, "send");
  const pending = invokeNodeRequest(
    nodePairingHandlers["node.update"]!,
    h.context,
    null,
    "node.update",
    { nodeId: "node-1" },
  );
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const request = expectDefined(
    send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .find((frame) => frame.event === "node.invoke.request"),
    "bridge invoke",
  ).payload;
  h.nodeRegistry.handleInvokeResult({
    id: request.id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({ requestId: "bridge-only" }),
  });
  await pending;
  await h.send(
    old,
    { requestId: "bridge-only", phase: "restarting", targetVersion: carrier },
    "node.update.status",
  );
  const unsupported = h.register("unsupported", "node-1", "node-host", "linux", {
    version: carrier,
    commands: [NODE_UPDATE_COMMAND],
  });
  const modernSend = vi.spyOn(unsupported.socket, "send");
  await vi.waitFor(
    () =>
      expect(readNodeUpdateStatus(h.nodeRegistry, "node-1")).toMatchObject({
        phase: "failed",
        reason: expect.stringContaining("The modern update did not run."),
      }),
    { timeout: 4000 },
  );
  expect(modernSend.mock.calls.some(([raw]) => String(raw).includes(NODE_UPDATE_COMMAND))).toBe(
    false,
  );
});
