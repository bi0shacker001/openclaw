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

test("supports the current canonical entries roster and excludes npm worker profiles", () => {
  const canonical = { ...config, agents: { entries: { main: {}, alice: {} } } };
  assert.deepEqual(nodeRoleSelections(canonical, "one"), [{ agentId: "main", profileId: "a" }]);
  const npm = {
    ...canonical,
    cloudWorkers: {
      ...config.cloudWorkers,
      profiles: {
        ...config.cloudWorkers.profiles,
        a: { ...config.cloudWorkers.profiles.a, install: "npm" },
      },
    },
  };
  assert.deepEqual(nodeRoleSelections(npm, "one"), [
    { agentId: "main", profileId: "managed-main" },
  ]);
});

test("offers the exact new native profile when the ordinary device has no configured profile", () => {
  assert.deepEqual(nodeRoleSelections({ agents: { entries: { crabigail: {} } } }, "one"), [
    { agentId: "crabigail", profileId: "managed-crabigail" },
  ]);
});

test("offers the implicit main persona before any session exists", () => {
  assert.deepEqual(nodeRoleSelections({}, "one"), [{ agentId: "main", profileId: "managed-main" }]);
  assert.deepEqual(nodeRoleSelections({ agents: { defaults: {} } }, "one"), [
    { agentId: "main", profileId: "managed-main" },
  ]);
  assert.deepEqual(nodeRoleSelections({ agents: { entries: {} } }, "one"), []);
});
