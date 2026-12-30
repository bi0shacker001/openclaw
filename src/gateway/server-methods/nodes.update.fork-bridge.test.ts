import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { readForkCompatibilityBridge } from "../../infra/fork-release.js";
import { NODE_UPDATE_COMMAND } from "../../infra/node-commands.js";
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
