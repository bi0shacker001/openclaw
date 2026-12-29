import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as runtimeConfig from "../../config/runtime-snapshot.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { DevicePlacementUnavailableError } from "./device-placement-eligibility.js";
import { ACTIVE_PLACEMENT } from "./placement-dispatch-coordinator.test-support.js";
import { createDispatchEnvironmentFixtures } from "./placement-dispatch-test-fixtures.js";
import type { WorkerEnvironmentPlacementFacts } from "./placement-read-projection.types.js";
import { withRequiredDeviceDispatchOwner } from "./required-device-dispatch-scope.js";
import { createWorkerPlacementRedispatch } from "./worker-placement-redispatch.js";

const placement = { ...ACTIVE_PLACEMENT, state: "reclaimed" as const };
const dispatchOptions = { assertCurrent: () => {} };
const { ready } = createDispatchEnvironmentFixtures();
const environmentBase = { ...ready, environmentId: placement.environmentId };

const reader = (
  environment: WorkerEnvironmentPlacementFacts | undefined,
  recorded: typeof placement = placement,
) => ({
  readProjection: async () => ({
    placements: new Map([[recorded.sessionId, recorded]]),
    environments: new Map(environment ? [[environment.environmentId, environment]] : []),
    moves: new Map(),
    pendingResults: new Map(),
    workspaceJournalOwnerSessionIds: new Set<string>(),
    workspaceResultReconcilingSessionIds: new Set<string>(),
    workspaceRecoveryPendingSessionIds: new Set<string>(),
  }),
});

beforeEach(() => runtimeConfig.setRuntimeConfigSnapshot({}));
afterEach(runtimeConfig.clearRuntimeConfigSnapshot);
it.each([null, "retired-node"])(
  "resolves only node-backed placement requirements (%s)",
  async (nodeDeviceId) => {
    const environment = {
      ...environmentBase,
      providerId: "crabbox",
      nodeDeviceId,
      profileSnapshot: {
        ...environmentBase.profileSnapshot,
        machineClass: "large",
        os: "linux",
        ...(nodeDeviceId ? { executionMode: "worker-turn" } : {}),
      },
    };
    const requirement = { requiredNodeCommands: [], consumesWorkerSlot: true };
    const resolveRequirement = vi.fn(async () => requirement);
    const dispatch = vi.fn<Parameters<typeof createWorkerPlacementRedispatch>[0]["dispatch"]>(
      async () => ACTIVE_PLACEMENT,
    );
    const redispatch = createWorkerPlacementRedispatch({
      placements: reader(environment),
      dispatch,
      resolveDevicePlacementRequirement: resolveRequirement,
    });
    await expect(
      redispatch({ ...placement, executionMode: "remote-exec" }, dispatchOptions),
    ).resolves.toBe(ACTIVE_PLACEMENT);
    const request = dispatch.mock.calls[0]?.[0];
    expect(request).not.toHaveProperty("deviceId");
    expect(request).toMatchObject({
      machineClass: "large",
      os: "linux",
      executionMode: "remote-exec",
      inheritedProfile: { profileSnapshot: { executionMode: "remote-exec" } },
    });
    if (nodeDeviceId) {
      expect(request?.devicePlacement).toEqual(requirement);
    } else {
      expect(request).not.toHaveProperty("devicePlacement");
      expect(resolveRequirement).not.toHaveBeenCalled();
    }
  },
);

it.each([
  [
    { ...environmentBase, providerId: "device", nodeDeviceId: "paired-node" },
    "authoritative runtime requirement",
  ],
  [undefined, "has no environment record"],
] as const)("rejects redispatch without %s: %s", async (environment, reason) => {
  const dispatch = vi.fn();
  const redispatch = createWorkerPlacementRedispatch({
    placements: reader(environment),
    dispatch,
  });
  await expect(redispatch(placement, dispatchOptions)).rejects.toThrow(reason);
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  { offline: true, failure: { code: "runner-offline", providerDispatchStarted: false } },
  { offline: false, failure: { message: "device refused" } },
])("reports why a device refused redispatch (offline: $offline)", async ({ offline, failure }) => {
  const redispatch = createWorkerPlacementRedispatch({
    placements: reader(environmentBase),
    dispatch: async () => {
      throw new DevicePlacementUnavailableError("paired-node", "device refused", offline);
    },
  });
  await expect(redispatch(placement, dispatchOptions)).rejects.toMatchObject(failure);
});

it("does not redispatch after authority is revoked during node requirement resolution", async () => {
  let current = true;
  const dispatch = vi.fn();
  const redispatch = createWorkerPlacementRedispatch({
    placements: reader({ ...environmentBase, nodeDeviceId: "paired-node" }),
    dispatch,
    resolveDevicePlacementRequirement: async () => {
      await Promise.resolve();
      current = false;
      return { requiredNodeCommands: [], consumesWorkerSlot: true };
    },
  });
  await expect(
    redispatch(placement, {
      assertCurrent: () => {
        if (!current) {
          throw new Error("recovery revoked");
        }
      },
    }),
  ).rejects.toThrow("recovery revoked");
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  { inference: undefined, outcome: "redispatches" },
  { inference: "worker" as const, outcome: "Ask an operator" },
])(
  "redispatches a required worker-inference placement once its profile is repaired ($outcome)",
  async ({ inference, outcome }) => {
    const environment = {
      ...environmentBase,
      providerId: "device",
      nodeDeviceId: "paired-node",
      profileSnapshot: { settings: { device: "paired-node", inference: "worker" } },
    };
    runtimeConfig.setRuntimeConfigSnapshot({
      cloudWorkers: {
        requiredProfile: environment.profileId,
        profiles: {
          [environment.profileId]: {
            provider: "device",
            settings: { device: " paired-node ", ...(inference ? { inference } : {}) },
          },
        },
      },
    });
    const dispatch = vi.fn<Parameters<typeof createWorkerPlacementRedispatch>[0]["dispatch"]>(
      async () => ACTIVE_PLACEMENT,
    );
    const redispatch = createWorkerPlacementRedispatch({
      placements: reader(environment),
      dispatch,
      resolveDevicePlacementRequirement: async () => ({
        requiredNodeCommands: [],
        consumesWorkerSlot: false,
        sandboxExec: true,
      }),
    });
    if (outcome === "redispatches") {
      await expect(redispatch(placement, dispatchOptions)).resolves.toBe(ACTIVE_PLACEMENT);
      const settings = dispatch.mock.calls[0]?.[0].inheritedProfile?.profileSnapshot.settings;
      expect(settings).toMatchObject({ device: expect.stringMatching(/^\s*paired-node\s*$/u) });
      expect(settings).not.toHaveProperty("inference");
    } else {
      await expect(redispatch(placement, dispatchOptions)).rejects.toThrow(outcome);
      expect(dispatch).not.toHaveBeenCalled();
    }
  },
);

it("blocks recovery if persona mapping becomes required during device resolution", async () => {
  const dispatch = vi.fn();
  const redispatch = createWorkerPlacementRedispatch({
    placements: reader({ ...environmentBase, nodeDeviceId: "paired-node" }),
    dispatch,
    resolveDevicePlacementRequirement: async () => {
      runtimeConfig.setRuntimeConfigSnapshot({
        cloudWorkers: {
          requiredAgentDevices: { main: { profileId: "first", deviceId: "a".repeat(64) } },
        },
      });
      return { requiredNodeCommands: [], consumesWorkerSlot: true };
    },
  });
  await expect(redispatch(placement, dispatchOptions)).rejects.toThrow("required persona mode");
  expect(dispatch).not.toHaveBeenCalled();
});

// --- Interactive managed-node retry under the per-agent required device map ---

const deviceId = "a".repeat(64);
const workspacePath = "/home/managed/workspace";
const managedProfileId = "managed-profile";
const managedProfile = { provider: "device", settings: { device: deviceId } };
const managedCloudWorkers = (workerType: "managed" | "persona" = "managed") => ({
  requiredAgentDevices: {
    main: { workerType, profileId: managedProfileId, deviceId, workspacePath },
  },
  profiles: { [managedProfileId]: managedProfile },
});
const managedEnvironment: WorkerEnvironmentPlacementFacts = {
  ...environmentBase,
  profileId: managedProfileId,
  providerId: "device",
  nodeDeviceId: deviceId,
  profileSnapshot: { settings: { device: deviceId } },
};
const managedPlacement: typeof placement = {
  ...placement,
  executionMode: "remote-exec" as const,
  workspaceBaseManifestRef: DEVICE_FOLDER_MANIFEST_REF,
  remoteWorkspaceDir: workspacePath,
};
const owner = {
  agentId: placement.agentId,
  sessionKey: placement.sessionKey,
  storageOwnerAgentId: placement.agentId,
};
const scopeIdentity = {
  sessionId: placement.sessionId,
  sessionKey: placement.sessionKey,
  agentId: placement.agentId,
};
const requirement = async () => ({ requiredNodeCommands: [], consumesWorkerSlot: true });
const scoped = <T>(run: () => Promise<T>, assertCurrent = () => {}) =>
  withRequiredDeviceDispatchOwner(scopeIdentity, owner, assertCurrent, run);

function managedRedispatch(
  overrides: {
    environment?: Partial<typeof managedEnvironment>;
    recorded?: typeof placement;
    resolve?: () => ReturnType<typeof requirement>;
  } = {},
) {
  runtimeConfig.setRuntimeConfigSnapshot({ cloudWorkers: managedCloudWorkers() });
  const dispatch = vi.fn<Parameters<typeof createWorkerPlacementRedispatch>[0]["dispatch"]>(
    async () => ACTIVE_PLACEMENT,
  );
  const redispatch = createWorkerPlacementRedispatch({
    placements: reader(
      { ...managedEnvironment, ...overrides.environment },
      overrides.recorded ?? managedPlacement,
    ),
    dispatch,
    resolveDevicePlacementRequirement: overrides.resolve ?? requirement,
  });
  return { dispatch, redispatch };
}

it("denies a managed retry with no active scoped owner even for the exact mapping", async () => {
  const { dispatch, redispatch } = managedRedispatch();
  await expect(redispatch(managedPlacement, dispatchOptions)).rejects.toThrow(
    "required persona mode",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it("redispatches the exact managed device placement for an authorized interactive scope", async () => {
  const { dispatch, redispatch } = managedRedispatch();
  await expect(scoped(() => redispatch(managedPlacement, dispatchOptions))).resolves.toBe(
    ACTIVE_PLACEMENT,
  );
  const request = dispatch.mock.calls[0]?.[0];
  expect(request).toMatchObject({
    profileId: managedProfileId,
    requiredProfile: managedProfileId,
    deviceId,
    executionMode: "remote-exec",
    machineClass: undefined,
    os: undefined,
    inheritedProfile: { providerId: "device" },
  });
});

it("keeps the offline device conversion for a managed retry", async () => {
  const { dispatch, redispatch } = managedRedispatch();
  dispatch.mockRejectedValueOnce(new DevicePlacementUnavailableError(deviceId, "offline", true));
  await expect(scoped(() => redispatch(managedPlacement, dispatchOptions))).rejects.toMatchObject({
    code: "runner-offline",
    providerDispatchStarted: false,
  });
});

it.each([
  { name: "wrong device", environment: { nodeDeviceId: "b".repeat(64) } },
  { name: "wrong profile", environment: { profileId: "other-profile" } },
  { name: "wrong provider", environment: { providerId: "crabbox" } },
  {
    name: "wrong workspace",
    recorded: { ...managedPlacement, remoteWorkspaceDir: "/home/other/workspace" },
  },
  {
    name: "missing folder marker",
    recorded: { ...managedPlacement, workspaceBaseManifestRef: "manifest" },
  },
  {
    name: "wrong execution mode",
    recorded: { ...managedPlacement, executionMode: "worker-turn" as const },
  },
])("denies a managed retry with $name", async ({ environment, recorded }) => {
  const { dispatch, redispatch } = managedRedispatch({ environment, recorded });
  await expect(
    scoped(() => redispatch(recorded ?? managedPlacement, dispatchOptions)),
  ).rejects.toThrow("Managed retry does not match");
  expect(dispatch).not.toHaveBeenCalled();
});

it("rejects a stale caller workspace even with the correct managed binding", async () => {
  const { dispatch, redispatch } = managedRedispatch({
    recorded: { ...managedPlacement, remoteWorkspaceDir: "/home/other/workspace" },
  });
  await expect(scoped(() => redispatch(managedPlacement, dispatchOptions))).rejects.toThrow(
    "Managed retry does not match",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it("does not silently drop inherited managed machine or OS overrides", async () => {
  const { dispatch, redispatch } = managedRedispatch({
    environment: {
      profileSnapshot: { ...managedEnvironment.profileSnapshot, machineClass: "large" },
    },
  });
  await expect(scoped(() => redispatch(managedPlacement, dispatchOptions))).rejects.toThrow(
    "Gateway policy requires worker profile",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it("rechecks the scoped owner when a supplied credential resolves after revocation", async () => {
  let current = true;
  const assertCurrent = () => {
    if (!current) {
      throw new Error("caller revoked");
    }
  };
  const { dispatch, redispatch } = managedRedispatch();
  dispatch.mockImplementation(async (request) => {
    await request.readNativeCredential!({});
    return ACTIVE_PLACEMENT;
  });
  await expect(
    scoped(
      () =>
        redispatch(managedPlacement, {
          assertCurrent,
          readNativeCredential: async () => {
            current = false;
            return "synthetic credential";
          },
        }),
      assertCurrent,
    ),
  ).rejects.toThrow("caller revoked");
});

it("denies a non-managed persona mapping", async () => {
  const { dispatch, redispatch } = managedRedispatch();
  runtimeConfig.setRuntimeConfigSnapshot({ cloudWorkers: managedCloudWorkers("persona") });
  await expect(scoped(() => redispatch(managedPlacement, dispatchOptions))).rejects.toThrow(
    "Managed retry does not match",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  ["the mapping is removed", () => ({})],
  [
    "the device profile changes",
    () => ({
      ...managedCloudWorkers(),
      profiles: {
        [managedProfileId]: {
          ...managedProfile,
          settings: { ...managedProfile.settings, inference: "gateway" },
        },
      },
    }),
  ],
])("denies a managed retry when %s during device resolution", async (_name, changed) => {
  const { dispatch, redispatch } = managedRedispatch({
    resolve: async () => {
      runtimeConfig.setRuntimeConfigSnapshot({ cloudWorkers: changed() });
      return requirement();
    },
  });
  await expect(scoped(() => redispatch(managedPlacement, dispatchOptions))).rejects.toThrow(
    "Required worker policy changed",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it("denies a managed retry whose caller authority is revoked during device resolution", async () => {
  let current = true;
  const { dispatch, redispatch } = managedRedispatch({
    resolve: async () => {
      current = false;
      return requirement();
    },
  });
  const assertCurrent = () => {
    if (!current) {
      throw new Error("caller revoked");
    }
  };
  await expect(
    scoped(() => redispatch(managedPlacement, { assertCurrent }), assertCurrent),
  ).rejects.toThrow("caller revoked");
  expect(dispatch).not.toHaveBeenCalled();
});

it("denies a managed retry once its scope has expired", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const resolverEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { dispatch, redispatch } = managedRedispatch({
    resolve: async () => {
      entered();
      await gate;
      return requirement();
    },
  });
  let pending!: Promise<unknown>;
  await scoped(async () => {
    pending = redispatch(managedPlacement, dispatchOptions);
    pending.catch(() => {});
    await resolverEntered;
  });
  release();
  await expect(pending).rejects.toThrow("owner scope was released");
  expect(dispatch).not.toHaveBeenCalled();
});

it("leaves the legacy scalar policy unaffected when it appears mid-flight", async () => {
  const dispatch = vi.fn<Parameters<typeof createWorkerPlacementRedispatch>[0]["dispatch"]>(
    async () => ACTIVE_PLACEMENT,
  );
  const redispatch = createWorkerPlacementRedispatch({
    placements: reader({
      ...environmentBase,
      providerId: "device",
      nodeDeviceId: "paired-node",
      profileSnapshot: { settings: { device: "paired-node" } },
    }),
    dispatch,
    resolveDevicePlacementRequirement: async () => {
      runtimeConfig.setRuntimeConfigSnapshot({ cloudWorkers: { requiredProfile: "legacy" } });
      return requirement();
    },
  });
  await expect(redispatch(placement, dispatchOptions)).resolves.toBe(ACTIVE_PLACEMENT);
  expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ requiredProfile: "legacy" });
});
