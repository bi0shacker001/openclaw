import { describe, expect, it, vi } from "vitest";
import type { NodeUpdateStatus } from "../../packages/gateway-protocol/src/schema/nodes.js";
import type { NodeInvokeResult } from "./node-invoke.types.js";
import {
  createManagedNodeVersionAligner,
  type ManagedNodeVersionRequest,
} from "./node-managed-update.js";
import { createNodeWorkerBundleTestNode } from "./worker-environments/node-worker-bundle.test-support.js";

const NODE_ID = "node-1";
const TARGET = "2026.12.24-beta.3";
const OLD = "2026.12.01";
const persona = { agentId: "example", workspacePath: "/data/example" };

type Persona = { workerType: "managed" | "persona" } & typeof persona;

function createHarness(initial: { workerType?: "managed" | "persona" } = {}) {
  const initialPersona: Persona = { workerType: initial.workerType ?? "managed", ...persona };
  const node = {
    online: true,
    stale: false,
    connId: "conn-1",
    version: OLD,
    pairingIdentity: "key-a",
    pairingGeneration: "gen-1",
    persona: initialPersona,
    forkDevSource: undefined as import("../infra/fork-dev.js").ForkDevSourcePin | null | undefined,
    forkSourceTransition: undefined as true | undefined,
  };
  let status: NodeUpdateStatus | undefined;
  const observers = new Set<() => void>();
  const notify = () => [...observers].forEach((observer) => observer());
  const accepted: NodeInvokeResult = {
    ok: true,
    payloadJSON: JSON.stringify({ requestId: "update-1" }),
  };
  let issued!: () => void;
  const requestIssued = new Promise<void>((resolve) => (issued = resolve));
  const requestUpdate = vi.fn(async (_request: Parameters<RequestUpdate>[0]) => {
    issued();
    return accepted;
  });
  type RequestUpdate = Parameters<typeof createManagedNodeVersionAligner>[0]["requestUpdate"];
  const canRequestUpdate = vi.fn(() => true);
  const resolveCompatibilityBridge = vi.fn(async () => "2026.12.24-omw.33");
  const align = createManagedNodeVersionAligner({
    getStaleNode: async () =>
      node.online && node.stale
        ? {
            nodeId: NODE_ID,
            connId: node.connId,
            pairingIdentity: node.pairingIdentity,
            pairingGeneration: node.pairingGeneration,
          }
        : undefined,
    getProof: async () =>
      node.online && !node.stale
        ? createNodeWorkerBundleTestNode({
            nodeId: NODE_ID,
            connId: node.connId,
            pairingIdentity: node.pairingIdentity,
            pairingGeneration: node.pairingGeneration,
            workerHost: {
              persona: { ...node.persona },
              ...(node.forkDevSource !== undefined ? { forkDevSource: node.forkDevSource } : {}),
              ...(node.forkSourceTransition ? { forkSourceTransition: true } : {}),
            },
          })
        : undefined,
    readVersion: (_nodeId, connId) =>
      node.online && node.connId === connId ? node.version : undefined,
    canRequestUpdate,
    resolveCompatibilityBridge,
    requestUpdate,
    readStatus: () => status,
    subscribe: (_nodeId, onChange) => {
      observers.add(onChange);
      return () => observers.delete(onChange);
    },
  });
  const run = (overrides: Partial<ManagedNodeVersionRequest> = {}) =>
    align({
      nodeId: NODE_ID,
      persona,
      targetVersion: TARGET,
      assertCurrent: () => {},
      timeoutMs: 1_000,
      ...overrides,
    });
  const setStatus = (next: NodeUpdateStatus) => {
    status = next;
    notify();
  };
  const reconnect = (patch: Partial<typeof node> = {}) => {
    Object.assign(node, { connId: "conn-2", version: TARGET, stale: false, ...patch });
    notify();
  };
  const done: NodeUpdateStatus = { requestId: "update-1", phase: "done", targetVersion: TARGET };
  return {
    node,
    run,
    requestIssued,
    requestUpdate,
    canRequestUpdate,
    resolveCompatibilityBridge,
    setStatus,
    reconnect,
    done,
  };
}

describe("managed node version alignment", () => {
  it("does not update a managed node already on the Gateway version", async () => {
    const h = createHarness();
    h.node.version = TARGET;
    await h.run();
    expect(h.requestUpdate).not.toHaveBeenCalled();
  });

  it("updates a node whose old runner cannot prove its persona, then verifies the exact persona", async () => {
    const h = createHarness();
    h.node.stale = true;
    const running = h.run();
    await h.requestIssued;
    expect(h.requestUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: NODE_ID, connId: "conn-1", targetVersion: TARGET }),
    );
    h.setStatus({ requestId: "update-1", phase: "restarting", targetVersion: TARGET });
    h.reconnect();
    h.setStatus(h.done);
    await expect(running).resolves.toBeUndefined();

    const other = createHarness();
    other.node.stale = true;
    const mismatched = other.run();
    await other.requestIssued;
    other.reconnect({ persona: { workerType: "persona", ...persona } });
    other.setStatus(other.done);
    await expect(mismatched).rejects.toThrow(
      /no longer the exact updated pairing and persona|changed/,
    );
  });

  it("does not update a stale-runner node that is already on the Gateway version", async () => {
    const h = createHarness();
    h.node.stale = true;
    h.node.version = TARGET;
    await expect(h.run()).rejects.toThrow(/runner is outdated/);
    expect(h.requestUpdate).not.toHaveBeenCalled();
  });

  it("rejects an offline node, an ordinary persona or another workspace without updating", async () => {
    const offline = createHarness();
    offline.node.online = false;
    await expect(offline.run()).rejects.toThrow(/offline or has no current signed transport/);
    const ordinary = createHarness({ workerType: "persona" });
    await expect(ordinary.run()).rejects.toThrow(/mismatch/);
    const other = createHarness();
    await expect(other.run({ persona: { ...persona, workspacePath: "/other" } })).rejects.toThrow(
      /mismatch/,
    );
    for (const h of [offline, ordinary, other]) {
      expect(h.requestUpdate).not.toHaveBeenCalled();
    }
  });

  it("requests the native update once and continues after the verified reconnect", async () => {
    const h = createHarness();
    const running = h.run();
    await h.requestIssued;
    h.setStatus({ requestId: "update-1", phase: "restarting", targetVersion: TARGET });
    h.reconnect();
    h.setStatus(h.done);
    await running;
    expect(h.requestUpdate).toHaveBeenCalledTimes(1);
    expect(h.requestUpdate).toHaveBeenCalledWith({
      nodeId: NODE_ID,
      connId: "conn-1",
      pairingGeneration: "gen-1",
      targetVersion: TARGET,
      isDispatchAuthorized: expect.any(Function),
    });
  });

  it("joins an update while the node is disconnected, before any proof is required", async () => {
    const h = createHarness();
    const first = new AbortController();
    const firstRun = expect(h.run({ signal: first.signal })).rejects.toThrow(/aborted/);
    await h.requestIssued;
    h.node.online = false;
    const joined = h.run();
    first.abort(new Error("caller canceled"));
    await firstRun;
    h.node.online = true;
    h.reconnect();
    h.setStatus(h.done);
    await joined;
    expect(h.requestUpdate).toHaveBeenCalledTimes(1);
  });

  it("joins while the node already shows the new version but the receipt is unsettled", async () => {
    const h = createHarness();
    const first = h.run();
    await h.requestIssued;
    h.reconnect();
    let joinedSettled = false;
    const joined = h.run().then(() => (joinedSettled = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.requestUpdate).toHaveBeenCalledTimes(1);
    expect(joinedSettled).toBe(false);
    h.setStatus(h.done);
    await Promise.all([first, joined]);
    expect(h.requestUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not join an update with a mismatched proof, persona or target", async () => {
    const h = createHarness();
    const first = expect(h.run()).rejects.toThrow(/changed during its update/);
    await h.requestIssued;
    h.node.pairingGeneration = "gen-2";
    await expect(h.run()).rejects.toThrow(/differs from the update in progress/);
    h.node.pairingGeneration = "gen-1";
    await expect(h.run({ persona: { ...persona, agentId: "other" } })).rejects.toThrow(/mismatch/);
    await expect(h.run({ targetVersion: "2999.1.1" })).rejects.toThrow(/different update/);
    expect(h.requestUpdate).toHaveBeenCalledTimes(1);
    h.reconnect({ pairingGeneration: "gen-2" });
    h.setStatus(h.done);
    await first;
  });

  it("reports the node's own failure reason", async () => {
    const h = createHarness();
    const outcome = expect(h.run()).rejects.toThrow(/failed: disk full/);
    await h.requestIssued;
    h.setStatus({ requestId: "update-1", phase: "failed", reason: "disk full" });
    await outcome;
  });

  it("ignores another request's status and times out", async () => {
    const h = createHarness();
    const outcome = expect(h.run({ timeoutMs: 50 })).rejects.toThrow(/did not finish/);
    await h.requestIssued;
    h.setStatus({ requestId: "other", phase: "failed", reason: "someone else" });
    await outcome;
  });

  it("refuses when the update request is rejected, lacks a request ID or is denied", async () => {
    const rejected = createHarness();
    rejected.requestUpdate.mockResolvedValueOnce({
      ok: false,
      error: { code: "UNAVAILABLE", message: "node offline" },
    });
    await expect(rejected.run()).rejects.toThrow(/did not accept.*node offline/);
    const unidentified = createHarness();
    unidentified.requestUpdate.mockResolvedValueOnce({ ok: true, payloadJSON: "{}" });
    await expect(unidentified.run()).rejects.toThrow(/without a request ID/);
    const denied = createHarness();
    denied.canRequestUpdate.mockReturnValue(false);
    await expect(denied.run()).rejects.toThrow(/cannot update itself/);
    expect(denied.requestUpdate).not.toHaveBeenCalled();
  });

  it("times out with an offline reason when the node never returns", async () => {
    const h = createHarness();
    const outcome = expect(h.run({ timeoutMs: 50 })).rejects.toThrow(/node is offline/);
    await h.requestIssued;
    h.node.online = false;
    await outcome;
  });

  it("rejects completion for a different or missing target even after an exact reconnect", async () => {
    for (const targetVersion of [OLD, undefined]) {
      const h = createHarness();
      const outcome = expect(h.run()).rejects.toThrow(/reported completion for .* instead of/);
      await h.requestIssued;
      h.reconnect();
      h.setStatus({ requestId: "update-1", phase: "done", targetVersion });
      await outcome;
    }
  });

  it("rejects a reconnect on the wrong version", async () => {
    const h = createHarness();
    const outcome = expect(h.run()).rejects.toThrow(new RegExp(`${OLD} instead of ${TARGET}`));
    await h.requestIssued;
    h.reconnect({ version: OLD });
    h.setStatus(h.done);
    await outcome;
  });

  it("rejects a reconnect with a changed pairing generation or persona", async () => {
    for (const patch of [
      { pairingGeneration: "gen-2" },
      { persona: { workerType: "managed" as const, ...persona, workspacePath: "/other" } },
    ]) {
      const h = createHarness();
      const outcome = expect(h.run()).rejects.toThrow(/changed during its update/);
      await h.requestIssued;
      h.reconnect(patch);
      h.setStatus(h.done);
      await outcome;
    }
  });

  it("does not dispatch if the caller loses authority before the native send", async () => {
    const h = createHarness();
    let current = true;
    let authorize!: () => boolean;
    let finish!: (result: NodeInvokeResult) => void;
    let issued!: () => void;
    const ready = new Promise<void>((resolve) => (issued = resolve));
    h.requestUpdate.mockImplementationOnce(({ isDispatchAuthorized }) => {
      authorize = isDispatchAuthorized;
      issued();
      return new Promise<NodeInvokeResult>((resolve) => (finish = resolve));
    });
    const outcome = expect(
      h.run({
        assertCurrent: () => {
          if (!current) {
            throw new Error("authority changed");
          }
        },
      }),
    ).rejects.toThrow(/did not accept.*authority changed/);
    await ready;
    expect(authorize()).toBe(true);
    current = false;
    expect(authorize()).toBe(false);
    finish({ ok: false, error: { message: "authority changed" } });
    await outcome;
  });

  it("revalidates the caller's authority before and after the update", async () => {
    const stale = createHarness();
    await expect(
      stale.run({
        assertCurrent: () => {
          throw new Error("authority changed");
        },
      }),
    ).rejects.toThrow(/authority changed/);
    expect(stale.requestUpdate).not.toHaveBeenCalled();

    const h = createHarness();
    let current = true;
    const outcome = expect(
      h.run({
        assertCurrent: () => {
          if (!current) {
            throw new Error("authority changed");
          }
        },
      }),
    ).rejects.toThrow(/authority changed/);
    await h.requestIssued;
    current = false;
    h.reconnect();
    h.setStatus(h.done);
    await outcome;
  });
});

const BRIDGE = "2026.12.24-omw.33";
const MODERN = "2026.12.24-beta.3.omw.34";
const DEV_PIN = { metadataCommit: "a".repeat(40), sourceCommit: "b".repeat(40) };

it("coalesces an old managed node's bridge and final exact Dev source update", async () => {
  const h = createHarness();
  h.node.version = "2026.12.24-omw.32";
  h.requestUpdate
    .mockResolvedValueOnce({ ok: true, payloadJSON: JSON.stringify({ requestId: "bridge" }) })
    .mockResolvedValueOnce({ ok: true, payloadJSON: JSON.stringify({ requestId: "final" }) });
  const first = h.run({ targetVersion: MODERN, devSource: DEV_PIN });
  await vi.waitFor(() => expect(h.requestUpdate).toHaveBeenCalledTimes(1));
  expect(h.requestUpdate.mock.calls[0]?.[0]).toMatchObject({
    targetVersion: BRIDGE,
    connId: "conn-1",
  });
  expect(h.requestUpdate.mock.calls[0]?.[0]).not.toHaveProperty("devSource");
  h.node.online = false;
  const joined = h.run({ targetVersion: MODERN, devSource: DEV_PIN });
  h.node.online = true;
  h.reconnect({ version: BRIDGE });
  h.setStatus({ requestId: "bridge", phase: "done", targetVersion: BRIDGE });
  await vi.waitFor(() => expect(h.requestUpdate).toHaveBeenCalledTimes(2));
  expect(h.requestUpdate.mock.calls[1]?.[0]).toMatchObject({
    targetVersion: MODERN,
    connId: "conn-2",
    devSource: DEV_PIN,
  });
  h.reconnect({
    version: MODERN,
    connId: "conn-3",
    forkDevSource: DEV_PIN,
    forkSourceTransition: true,
  });
  h.setStatus({ requestId: "final", phase: "done", targetVersion: MODERN, devSource: DEV_PIN });
  await Promise.all([first, joined]);
  expect(h.resolveCompatibilityBridge).toHaveBeenCalledTimes(1);
  expect(h.requestUpdate).toHaveBeenCalledTimes(2);
});

it("never dispatches the final modern update after the bridge loses the exact pairing", async () => {
  const h = createHarness();
  h.node.version = "2026.12.24-omw.32";
  h.requestUpdate.mockResolvedValueOnce({
    ok: true,
    payloadJSON: JSON.stringify({ requestId: "bridge" }),
  });
  const outcome = expect(h.run({ targetVersion: MODERN, devSource: DEV_PIN })).rejects.toThrow(
    /changed during its update/,
  );
  await vi.waitFor(() => expect(h.requestUpdate).toHaveBeenCalledTimes(1));
  h.reconnect({ version: BRIDGE, pairingGeneration: "changed" });
  h.setStatus({ requestId: "bridge", phase: "done", targetVersion: BRIDGE });
  await outcome;
  expect(h.requestUpdate).toHaveBeenCalledTimes(1);
});

it("performs an explicit same-version package-to-Dev transition only on a source-capable managed launcher", async () => {
  const h = createHarness();
  Object.assign(h.node, { version: MODERN, forkDevSource: null, forkSourceTransition: true });
  const done = h.run({ targetVersion: MODERN, devSource: DEV_PIN });
  await h.requestIssued;
  expect(h.requestUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ targetVersion: MODERN, devSource: DEV_PIN }),
  );
  h.reconnect({ version: MODERN, forkDevSource: DEV_PIN, forkSourceTransition: true });
  h.setStatus({ requestId: "update-1", phase: "done", targetVersion: MODERN, devSource: DEV_PIN });
  await done;
  await h.run({ targetVersion: MODERN, devSource: DEV_PIN });
  expect(h.requestUpdate).toHaveBeenCalledTimes(1);
});

it("requires a current exact source receipt and signed source after reconnect; refuses old launcher", async () => {
  const old = createHarness();
  Object.assign(old.node, { version: MODERN, forkDevSource: null });
  await expect(old.run({ targetVersion: MODERN, devSource: DEV_PIN })).rejects.toThrow(
    /Refresh its native launcher/,
  );
  const h = createHarness();
  Object.assign(h.node, { version: MODERN, forkDevSource: DEV_PIN, forkSourceTransition: true });
  const done = expect(h.run({ targetVersion: MODERN, devSource: null })).rejects.toThrow(
    /without the requested qualified build source/,
  );
  await h.requestIssued;
  expect(h.requestUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ targetVersion: MODERN, devSource: null }),
  );
  h.reconnect({ version: MODERN, forkDevSource: DEV_PIN, forkSourceTransition: true });
  h.setStatus({ requestId: "update-1", phase: "done", targetVersion: MODERN, devSource: null });
  await done;
});
