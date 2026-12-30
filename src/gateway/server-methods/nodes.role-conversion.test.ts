import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { projectConvertedBinding } from "./nodes.role-conversion.js";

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
