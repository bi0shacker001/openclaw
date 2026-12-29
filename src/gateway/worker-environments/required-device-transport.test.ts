import { describe, expect, it } from "vitest";
import { captureRequiredDeviceTransportProof } from "./required-device-transport.js";

const first = {
  nodeId: "a".repeat(64),
  connId: "first",
  pairingIdentity: "key-a",
  pairingGeneration: "1",
};
const second = {
  nodeId: "b".repeat(64),
  connId: "second",
  pairingIdentity: "key-b",
  pairingGeneration: "1",
};

describe("required persona live signed transport", () => {
  it("independently retains two exact paired node connections", async () => {
    const current = new Map([
      [first.nodeId, first],
      [second.nodeId, second],
    ]);
    const capture = (requiredDeviceId: string) =>
      captureRequiredDeviceTransportProof({
        requiredDeviceId,
        getCurrentNode: async (id) => current.get(id),
        isCurrent: (proof) => JSON.stringify(current.get(proof.nodeId)) === JSON.stringify(proof),
      });
    const a = await capture(first.nodeId),
      b = await capture(second.nodeId);
    expect(a).not.toThrow();
    expect(b).not.toThrow();
    current.set(first.nodeId, { ...first, connId: "replacement" });
    expect(a).toThrow(/replaced/);
    expect(b).not.toThrow();
    current.set(second.nodeId, { ...second, pairingGeneration: "2" });
    expect(b).toThrow(/replaced/);
  });
  it("denies an alternate device, unavailable device or stale proof", async () => {
    for (const proof of [second, undefined, { ...first, pairingIdentity: "" }]) {
      await expect(
        captureRequiredDeviceTransportProof({
          requiredDeviceId: first.nodeId,
          getCurrentNode: async () => proof,
          isCurrent: () => true,
        }),
      ).rejects.toThrow(/signed transport/);
    }
    await expect(
      captureRequiredDeviceTransportProof({
        requiredDeviceId: first.nodeId,
        getCurrentNode: async () => first,
        isCurrent: () => false,
      }),
    ).rejects.toThrow(/replaced/);
  });
});

import {
  captureRequiredDeviceDispatchOwner,
  withRequiredDeviceDispatchOwner,
} from "./required-device-dispatch-scope.js";

describe("required persona dispatch authority across independent transport callbacks", () => {
  it("captures only the exact active source and rechecks it from an unrelated async resource", async () => {
    const identity = { sessionId: "session-a", sessionKey: "agent:main:main", agentId: "main" };
    const owner = { agentId: "main", sessionKey: identity.sessionKey, storageOwnerAgentId: "main" };
    let sourceCurrent = true;
    let assertion: ReturnType<typeof captureRequiredDeviceDispatchOwner> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = withRequiredDeviceDispatchOwner(
      identity,
      owner,
      () => {
        if (!sourceCurrent) {
          throw new Error("source changed");
        }
      },
      async () => {
        assertion = captureRequiredDeviceDispatchOwner(identity);
        expect(
          captureRequiredDeviceDispatchOwner({ ...identity, sessionId: "session-b" })(),
        ).toBeUndefined();
        await gate;
      },
    );
    try {
      expect(captureRequiredDeviceDispatchOwner(identity)()).toBeUndefined();
      expect(assertion?.()).toEqual(owner);
      sourceCurrent = false;
      expect(() => assertion?.()).toThrow(/source changed/);
      sourceCurrent = true;
      expect(assertion?.()).toEqual(owner);
    } finally {
      release();
      await running;
    }
    expect(() => assertion?.()).toThrow(/scope was released/);
  });
});

it("requires the dedicated worker and the bound owner and workspace", async () => {
  const persona = { agentId: "example", workspacePath: "/data/example" };
  const capture = (actual?: typeof persona) =>
    captureRequiredDeviceTransportProof({
      requiredDeviceId: first.nodeId,
      persona,
      getCurrentNode: async () => ({
        ...first,
        workerHost: { persona: actual && { ...actual, workerType: "persona" as const } },
      }),
      isCurrent: () => true,
    });
  await expect(capture()).rejects.toThrow(/mismatch/);
  await expect(capture({ ...persona, agentId: "other" })).rejects.toThrow(/mismatch/);
  await expect(capture({ ...persona, workspacePath: "/other" })).rejects.toThrow(/mismatch/);
  expect(await capture(persona)).toBeTypeOf("function");
});

it("admits only the exact managed worker type and rejects an ordinary or legacy worker", async () => {
  const persona = {
    workerType: "managed" as const,
    agentId: "example",
    workspacePath: "/data/example",
  };
  const capture = (workerType?: "managed" | "persona") =>
    captureRequiredDeviceTransportProof({
      requiredDeviceId: first.nodeId,
      persona,
      getCurrentNode: async () => ({
        ...first,
        workerHost: { persona: workerType && { ...persona, workerType } },
      }),
      isCurrent: () => true,
    });
  await expect(capture()).rejects.toThrow(/mismatch/);
  await expect(capture("persona")).rejects.toThrow(/mismatch/);
  expect(await capture("managed")).toBeTypeOf("function");
});
