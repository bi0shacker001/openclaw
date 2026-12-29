import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGED_GATEWAY_PROFILE_ENV } from "./managed-gateway-process.js";
import {
  mocks,
  receiveHello,
  resetRunnerTestState,
  runNodeHost,
  withReadyNodeHost,
} from "./runner.test-support.js";

const gateway = vi.hoisted(() => ({
  readPersona: vi.fn(),
  stop: vi.fn(async () => {}),
  start: vi.fn(),
}));

// mock-isolation: lifecycle ownership is under test here; the real child has its own suite.
vi.mock("./managed-gateway-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./managed-gateway-process.js")>()),
  startManagedGatewayProcess: gateway.start,
}));

vi.mock("./persona-worker.js", () => ({ readPersonaWorker: gateway.readPersona }));

function stubNodeService(profile = "managed") {
  gateway.readPersona.mockReturnValue({
    workerType: "managed",
    agentId: "synthetic",
    workspacePath: "/synthetic",
  });
  vi.stubEnv("OPENCLAW_SERVICE_MARKER", "openclaw");
  vi.stubEnv("OPENCLAW_SERVICE_KIND", "node");
  vi.stubEnv("OPENCLAW_PROFILE", "");
  vi.stubEnv("OPENCLAW_STATE_DIR", "");
  vi.stubEnv(MANAGED_GATEWAY_PROFILE_ENV, profile);
}

describe("node runner managed Gateway process", () => {
  beforeEach(() => {
    resetRunnerTestState();
    gateway.readPersona.mockReset().mockReturnValue(undefined);
    mocks.useFakeRuntime = true;
    gateway.stop.mockReset().mockResolvedValue(undefined);
    gateway.start.mockReset().mockResolvedValue({ stop: gateway.stop });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("does not start a Gateway process for an ordinary node", async () => {
    await withReadyNodeHost(async () => {
      await vi.waitFor(() => expect(mocks.capturedGatewayClients).toHaveLength(1));
    });
    expect(gateway.start).not.toHaveBeenCalled();
  });

  it("rejects an ordinary node that attempts a managed profile before touching state", async () => {
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
    vi.stubEnv("OPENCLAW_SERVICE_KIND", "");
    vi.stubEnv(MANAGED_GATEWAY_PROFILE_ENV, "managed");
    await expect(runNodeHost({ gatewayHost: "127.0.0.1", gatewayPort: 18789 })).rejects.toThrow(
      MANAGED_GATEWAY_PROFILE_ENV,
    );
    expect(gateway.start).not.toHaveBeenCalled();
    expect(mocks.configureNodeHost).not.toHaveBeenCalled();
  });

  it("starts the process once after signal handlers and stops it once on shutdown", async () => {
    stubNodeService();
    const on = vi.spyOn(process, "on");
    gateway.start.mockImplementation(async () => {
      expect(on).toHaveBeenCalledWith("SIGTERM", expect.any(Function));
      return { stop: gateway.stop };
    });
    await withReadyNodeHost(async () => {
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      expect(gateway.stop).not.toHaveBeenCalled();
    });
    expect(gateway.start).toHaveBeenCalledTimes(1);
    expect(gateway.stop).toHaveBeenCalledTimes(1);
  });

  it("does not respawn the child during a parent reconnect", async () => {
    stubNodeService();
    await withReadyNodeHost(async ({ options }) => {
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      receiveHello(options);
      options.onClose?.(1001, "synthetic reconnect");
      receiveHello(options);
      expect(gateway.start).toHaveBeenCalledTimes(1);
      expect(gateway.stop).not.toHaveBeenCalled();
    });
    expect(gateway.stop).toHaveBeenCalledTimes(1);
  });

  it("finishes the node with failure when the process exits unexpectedly", async () => {
    stubNodeService();
    await withReadyNodeHost(async ({ running }) => {
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      const { onUnexpectedExit } = gateway.start.mock.calls[0]![0] as {
        onUnexpectedExit: (error: Error) => void;
      };
      onUnexpectedExit(new Error("synthetic exit"));
      await running;
      expect(process.exitCode).toBe(1);
    });
    expect(gateway.stop).toHaveBeenCalledTimes(1);
  });

  it("fails startup and cleans up when the process cannot start", async () => {
    stubNodeService();
    gateway.start.mockRejectedValue(new Error("spawn failed"));
    const on = vi.spyOn(process, "on");
    await expect(runNodeHost({ gatewayHost: "127.0.0.1", gatewayPort: 18789 })).rejects.toThrow(
      "spawn failed",
    );
    expect(mocks.startGatewayClientWhenEventLoopReady).not.toHaveBeenCalled();
    expect(mocks.activeRuntime.close).toHaveBeenCalledTimes(1);
    for (const [event, listener] of on.mock.calls) {
      if (event === "SIGINT" || event === "SIGTERM") {
        expect(process.listeners(event)).not.toContain(listener);
      }
    }
  });
});
