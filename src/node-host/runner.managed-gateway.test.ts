import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NODE_MANAGED_GATEWAY_CONTROL_COMMAND } from "../infra/node-commands.js";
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
vi.mock("./managed-gateway-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./managed-gateway-process.js")>()),
  startManagedGatewayProcess: gateway.start,
}));
vi.mock("./persona-worker.js", () => ({ readPersonaWorker: gateway.readPersona }));
function stubManagedProfile() {
  gateway.readPersona.mockReturnValue({
    workerType: "managed",
    agentId: "synthetic",
    workspacePath: "/synthetic",
  });
  vi.stubEnv("OPENCLAW_PROFILE", "");
  vi.stubEnv("OPENCLAW_STATE_DIR", "");
  vi.stubEnv(MANAGED_GATEWAY_PROFILE_ENV, "managed");
  mocks.nodeHostCommands = [NODE_MANAGED_GATEWAY_CONTROL_COMMAND];
}
function invoke(
  options: Parameters<typeof receiveHello>[0],
  action: string,
  agentId = "synthetic",
) {
  options?.onEvent?.({
    event: "node.invoke.request",
    payload: {
      id: `control-${action}`,
      nodeId: "node-test",
      command: NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
      paramsJSON: JSON.stringify({ agentId, action }),
    },
  } as never);
}
describe("native node runner parent-controlled managed Gateway", () => {
  beforeEach(() => {
    resetRunnerTestState();
    mocks.useFakeRuntime = true;
    gateway.readPersona.mockReset().mockReturnValue(undefined);
    gateway.stop.mockReset().mockResolvedValue(undefined);
    gateway.start.mockReset().mockResolvedValue({ stop: gateway.stop });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it("never starts an ordinary node", async () => {
    await withReadyNodeHost(async ({ options }) => {
      receiveHello(options);
      invoke(options, "start");
      expect(gateway.start).not.toHaveBeenCalled();
    });
  });
  it("rejects an ordinary node attempting the managed profile", async () => {
    vi.stubEnv(MANAGED_GATEWAY_PROFILE_ENV, "managed");
    await expect(runNodeHost({ gatewayHost: "127.0.0.1", gatewayPort: 18789 })).rejects.toThrow(
      MANAGED_GATEWAY_PROFILE_ENV,
    );
    expect(gateway.start).not.toHaveBeenCalled();
  });
  it("does not start from profile, offline command, hello or wrong persona; starts only on exact explicit authenticated command", async () => {
    stubManagedProfile();
    await withReadyNodeHost(async ({ options, client }) => {
      expect(gateway.start).not.toHaveBeenCalled();
      invoke(options, "start");
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({ ok: false }),
        ),
      );
      receiveHello(options);
      expect(gateway.start).not.toHaveBeenCalled();
      invoke(options, "start", "wrong");
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ code: "INVALID_REQUEST" }),
          }),
        ),
      );
      expect(gateway.start).not.toHaveBeenCalled();
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({ ok: true, payloadJSON: JSON.stringify({ state: "started" }) }),
        ),
      );
      invoke(options, "start");
      expect(gateway.start).toHaveBeenCalledTimes(1);
      invoke(options, "stop");
      await vi.waitFor(() => expect(gateway.stop).toHaveBeenCalledTimes(1));
    });
  });
  it("stops on parent disconnect, reconnect does not resume, fresh command starts and node shutdown stops", async () => {
    stubManagedProfile();
    await withReadyNodeHost(async ({ options }) => {
      receiveHello(options);
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      options.onClose?.(1001, "synthetic loss");
      await vi.waitFor(() => expect(gateway.stop).toHaveBeenCalledTimes(1));
      receiveHello(options);
      expect(gateway.start).toHaveBeenCalledTimes(1);
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(2));
    });
    expect(gateway.stop).toHaveBeenCalledTimes(2);
  });
  it("reports failed child without independently restarting or exiting node", async () => {
    stubManagedProfile();
    await withReadyNodeHost(async ({ options, client }) => {
      receiveHello(options);
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      const { onUnexpectedExit } = gateway.start.mock.calls[0]![0];
      onUnexpectedExit(new Error("synthetic exit"));
      invoke(options, "status");
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({ ok: true, payloadJSON: JSON.stringify({ state: "failed" }) }),
        ),
      );
      expect(gateway.start).toHaveBeenCalledTimes(1);
    });
  });
});
