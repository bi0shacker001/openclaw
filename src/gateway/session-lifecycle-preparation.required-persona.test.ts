import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import { ensureSessionWorkspaceForPlacement } from "./session-lifecycle-preparation.js";

const state = vi.hoisted(() => ({
  patch: vi.fn(),
  resolve: vi.fn(),
  prepare: vi.fn(),
  loadRuntime: vi.fn(),
}));
vi.mock("../config/sessions/session-accessor.js", async (original) => ({
  ...(await original<typeof import("../config/sessions/session-accessor.js")>()),
  patchSessionEntryCore: state.patch,
}));
vi.mock("../sessions/session-controller.lifecycle.js", async (original) => ({
  ...(await original<typeof import("../sessions/session-controller.lifecycle.js")>()),
  runSessionMutation: ({ run }: { run: () => Promise<SessionEntry> }) => run(),
}));
vi.mock("./server-worker-placement-session-target.js", () => ({
  loadWorkerPlacementSessionRuntimeModule: state.loadRuntime,
  resolveWorkerPlacementSessionTarget: state.resolve,
}));
vi.mock("./session-worktree-preparation.js", () => ({
  prepareSessionWorktree: state.prepare,
}));

const folder = { deviceId: "a".repeat(64), path: "/srv/agents/primary/workspace" };
const target = {
  agentId: "main",
  canonicalKey: "agent:main:cron:fixture:run:2026-12-25",
  storePath: "/test/sessions.json",
  storeKeys: ["agent:main:cron:fixture:run:2026-12-25"],
};
const entry: SessionEntry = { sessionId: "fixture", updatedAt: 1 };
const prepare = (saved = entry, assertCurrent = () => {}) =>
  ensureSessionWorkspaceForPlacement({
    cfg: {},
    target,
    entry: saved,
    assertCurrent,
    canPrepare: () => true,
    requiredDeviceFolder: folder,
  });

beforeEach(() => {
  vi.resetAllMocks();
  state.patch.mockImplementation(async (_scope, patch) => ({ ...entry, ...patch(entry) }));
  state.loadRuntime.mockResolvedValue({});
  state.resolve.mockResolvedValue({ [Symbol.dispose]: () => {} });
});

describe("required persona fresh scheduled row and resume", () => {
  it("binds the exact persona folder before worker creation, not an empty checkout", async () => {
    expect(await prepare()).toEqual({ ...entry, deviceFolder: folder });
    expect(state.patch).toHaveBeenCalledOnce();
    expect(state.patch.mock.calls[0]?.[0]).toEqual({
      agentId: target.agentId,
      sessionKey: target.canonicalKey,
      storePath: target.storePath,
    });
    expect(state.prepare).not.toHaveBeenCalled();
  });
  it("refuses a concurrent source change rather than rebinding", async () => {
    state.patch.mockImplementation(async (_scope, patch) =>
      patch({ ...entry, sessionId: "different-incarnation" }),
    );
    await expect(prepare()).rejects.toThrow("workspace changed");
    expect(state.prepare).not.toHaveBeenCalled();
  });
  it("retains a previously bound actual folder on resume", async () => {
    const saved = { ...entry, deviceFolder: folder };
    expect(await prepare(saved)).toEqual(saved);
    expect(state.resolve).toHaveBeenCalledOnce();
    expect(state.patch).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
  });
  it("retains an explicit existing managed repository workspace on resume", async () => {
    const saved = { ...entry, repositoryWorkspaceId: "existing-repository" };
    expect(await prepare(saved)).toEqual(saved);
    expect(state.resolve).toHaveBeenCalledOnce();
    expect(state.patch).not.toHaveBeenCalled();
  });
  it("never replaces a pre-existing incompatible workspace or stale source", async () => {
    await expect(prepare({ ...entry, spawnedCwd: "/old" })).rejects.toThrow(
      "session-owned workspace",
    );
    await expect(
      prepare(entry, () => {
        throw new Error("revoked");
      }),
    ).rejects.toThrow("revoked");
    expect(state.patch).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
  });
});
