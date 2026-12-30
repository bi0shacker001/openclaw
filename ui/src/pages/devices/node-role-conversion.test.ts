import assert from "node:assert/strict";
import test from "node:test";
import { nodeRoleSelections } from "./node-role-conversion.ts";
const config = {
  agents: { list: [{ id: "main" }, { id: "alice" }] },
  cloudWorkers: {
    profiles: {
      a: { provider: "device", settings: { device: "one", inference: "gateway" } },
      b: { provider: "device", settings: { device: "two" } },
      c: { provider: "other", settings: { device: "one" } },
    },
    requiredAgentDevices: { alice: { deviceId: "two", profileId: "b" } },
  },
};
test("offers only exact configured device profile and unbound persona", () =>
  assert.deepEqual(nodeRoleSelections(config, "one"), [{ agentId: "main", profileId: "a" }]));
test("reuses existing binding; never guesses a conflicting persona", () => {
  const existing = {
    ...config,
    cloudWorkers: {
      ...config.cloudWorkers,
      requiredAgentDevices: {
        ...config.cloudWorkers.requiredAgentDevices,
        main: { deviceId: "one", profileId: "a", workerType: "managed" },
      },
    },
  };
  assert.deepEqual(nodeRoleSelections(existing, "one", "main"), [
    { agentId: "main", profileId: "a" },
  ]);
  assert.deepEqual(nodeRoleSelections(existing, "one", "alice"), []);
});
