import { describe, expect, it, vi } from "vitest";
import type { RequiredAgentDeviceBindings } from "../../config/required-agent-device-placement.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import {
  captureManagedGatewayControlAuthority,
  parseManagedGatewayControlParams,
} from "./managed-gateway-control-admission.js";
const request = { agentId: "synthetic", action: "start" as const };
function fixture() {
  let bindings: RequiredAgentDeviceBindings | undefined = {
    synthetic: {
      workerType: "managed",
      profileId: "profile",
      deviceId: "node",
      workspacePath: "/synthetic",
    },
  };
  const proof = {
    nodeId: "node",
    connId: "conn",
    pairingIdentity: "signed",
    pairingGeneration: "generation",
    workerHost: {
      persona: { workerType: "managed", agentId: "synthetic", workspacePath: "/synthetic" },
    },
  };
  let auth = true;
  const getCurrentNode = vi.fn(async () => proof);
  const isCurrent = vi.fn(() => true);
  const params = {
    nodeId: "node",
    connId: "conn",
    request,
    getBindings: () => bindings,
    transport: { getCurrentNode, isCurrent } as unknown as NodeWorkerSupervisorTransport,
    hasCurrentAuthority: () => auth,
  };
  return {
    params,
    proof,
    getCurrentNode,
    isCurrent,
    changeBindings: (value: typeof bindings) => {
      bindings = value;
    },
    revoke: () => {
      auth = false;
    },
  };
}
describe("native managed Gateway parent binding", () => {
  it("accepts only exact bounded lifecycle params", () => {
    expect(parseManagedGatewayControlParams(request)).toEqual(request);
    const set = { agentId: request.agentId, action: "setSharedRoot", sharedRoot: "/srv/shared" };
    expect(parseManagedGatewayControlParams(set)).toEqual(set);
    expect(parseManagedGatewayControlParams({ ...set, sharedRoot: null })).toEqual({
      ...set,
      sharedRoot: null,
    });
    expect(parseManagedGatewayControlParams({ ...set, sharedRoot: "" })).toBeUndefined();
    expect(parseManagedGatewayControlParams({ ...set, other: true })).toBeUndefined();
    for (const invalid of [
      { ...request, url: "other" },
      { ...request, action: "restart" },
      { ...request, agentId: "../foo" },
      null,
    ]) {
      expect(parseManagedGatewayControlParams(invalid)).toBeUndefined();
    }
  });
  it("admits exact signed managed proof and revokes on binding or connection change", async () => {
    const f = fixture();
    const current = await captureManagedGatewayControlAuthority(f.params);
    expect(current()).toBe(true);
    f.isCurrent.mockReturnValue(false);
    expect(current()).toBe(false);
  });
  it("revokes if bound profile disappears before completion", async () => {
    const f = fixture();
    const current = await captureManagedGatewayControlAuthority(f.params);
    f.changeBindings(undefined);
    expect(current()).toBe(false);
  });
  it("revokes if parent administrative authority changes", async () => {
    const f = fixture();
    const current = await captureManagedGatewayControlAuthority(f.params);
    f.revoke();
    expect(current()).toBe(false);
  });
  it.each([
    "ordinary",
    "wrong agent",
    "wrong workspace",
    "wrong connection",
    "missing binding",
    "duplicate binding",
  ])("rejects %s", async (reason) => {
    const f = fixture();
    if (reason === "ordinary") {
      f.proof.workerHost.persona.workerType = "persona";
    }
    if (reason === "wrong agent") {
      f.proof.workerHost.persona.agentId = "other";
    }
    if (reason === "wrong workspace") {
      f.proof.workerHost.persona.workspacePath = "/other";
    }
    if (reason === "wrong connection") {
      f.proof.connId = "replacement";
    }
    if (reason === "missing binding") {
      f.changeBindings(undefined);
    }
    if (reason === "duplicate binding") {
      f.changeBindings({
        synthetic: {
          workerType: "managed",
          profileId: "profile",
          deviceId: "node",
          workspacePath: "/synthetic",
        },
        other: {
          workerType: "managed",
          profileId: "other",
          deviceId: "node",
          workspacePath: "/other",
        },
      });
    }
    await expect(captureManagedGatewayControlAuthority(f.params)).rejects.toThrow();
  });
});
