import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { isNodePairingGenerationCurrent } from "../../infra/device-pairing-node-state.js";
import { NODE_UPDATE_COMMAND } from "../../infra/node-commands.js";
import { readNodeUpdateStatus } from "../node-registry-private.js";
import { clearRemovedNodeRuntimeState } from "../node-runtime-state.js";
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
vi.mock("../../infra/update-run-timeouts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-run-timeouts.js")>()),
  AUTO_UPDATE_STEP_TIMEOUT_MS: 250,
}));
vi.mock("../../infra/device-pairing-node-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-pairing-node-state.js")>()),
  isNodePairingGenerationCurrent: vi.fn(async () => true),
}));

it.each([
  ["keeps its pairing", true],
  ["has its pairing revoked", false],
])(
  "reports an unconfirmed compatibility update only when the disconnected node %s",
  async (_label, paired) => {
    const generationCurrent = vi.mocked(isNodePairingGenerationCurrent);
    generationCurrent.mockClear();
    generationCurrent.mockResolvedValue(paired);
    const h = new NodeEventHarness();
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
      payloadJSON: JSON.stringify({ requestId: "bridge" }),
    });
    await pending;
    await h.send(
      old,
      { requestId: "bridge", phase: "restarting", targetVersion: "2026.12.24-omw.34" },
      "node.update.status",
    );
    if (!paired) {
      clearRemovedNodeRuntimeState({ nodeId: "node-1", context: h.context });
    }
    h.nodeRegistry.unregister("old");
    await vi.waitFor(
      () =>
        expect(generationCurrent).toHaveBeenCalledWith({
          nodeId: "node-1",
          key: "generation-1",
        }),
      { timeout: 4000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(readNodeUpdateStatus(h.nodeRegistry, "node-1")).toEqual(
      paired
        ? expect.objectContaining({
            requestId: "bridge",
            phase: "failed",
            reason: expect.stringContaining("Update outcome unconfirmed"),
          })
        : undefined,
    );
  },
);
