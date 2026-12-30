import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NODE_MANAGED_GATEWAY_ADMIN_COMMAND,
  NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
  NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
} from "../infra/node-commands.js";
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
  list: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("./managed-gateway-sessions.js", () => ({
  listManagedGatewaySessions: gateway.list,
  callManagedGatewayLocalRpc: gateway.rpc,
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
function invokeSessions(options: Parameters<typeof receiveHello>[0], agentId = "synthetic") {
  options?.onEvent?.({
    event: "node.invoke.request",
    payload: {
      id: `sessions-${agentId}`,
      nodeId: "node-test",
      command: NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
      paramsJSON: JSON.stringify({ agentId }),
    },
  } as never);
}
function invokeAdmin(options: Parameters<typeof receiveHello>[0], agentId = "synthetic") {
  options?.onEvent?.({
    event: "node.invoke.request",
    payload: {
      id: `admin-${agentId}`,
      nodeId: "node-test",
      command: NODE_MANAGED_GATEWAY_ADMIN_COMMAND,
      paramsJSON: JSON.stringify({ agentId, operation: "plugins.list", params: {} }),
    },
  } as never);
}
describe("native node runner parent-controlled managed Gateway", () => {
  beforeEach(() => {
    resetRunnerTestState();
    mocks.useFakeRuntime = true;
    gateway.readPersona.mockReset().mockReturnValue(undefined);
    gateway.stop.mockReset().mockResolvedValue(undefined);
    gateway.start.mockReset().mockResolvedValue({
      stop: gateway.stop,
      verifyServing: async () => ({ pid: 123, createdAt: "fixture-time", port: 19123 }),
    });
    gateway.list.mockReset();
    gateway.rpc.mockReset();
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
  it("lists sessions only from a child already started by the current parent, never starting it", async () => {
    stubManagedProfile();
    mocks.nodeHostCommands = [
      NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
      NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
    ];
    gateway.list.mockResolvedValue({
      agentId: "synthetic",
      count: 0,
      hasMore: false,
      sessions: [],
    });
    await withReadyNodeHost(async ({ options, client }) => {
      receiveHello(options);
      invokeSessions(options, "wrong");
      invokeSessions(options);
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ code: "UNAVAILABLE" }),
          }),
        ),
      );
      expect(gateway.start).not.toHaveBeenCalled();
      expect(gateway.list).not.toHaveBeenCalled();
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      invokeSessions(options);
      await vi.waitFor(() => expect(gateway.list).toHaveBeenCalledTimes(1));
      expect(gateway.list.mock.calls[0]![0]).toMatchObject({
        agentId: "synthetic",
        launch: { profile: "managed" },
      });
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({ ok: true }),
        ),
      );
      expect(gateway.start).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects session discovery for another persona or extra params on an ordinary node", async () => {
    stubManagedProfile();
    mocks.nodeHostCommands = [
      NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
      NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
    ];
    await withReadyNodeHost(async ({ options, client }) => {
      receiveHello(options);
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledTimes(1));
      invokeSessions(options, "wrong");
      options?.onEvent?.({
        event: "node.invoke.request",
        payload: {
          id: "sessions-extra",
          nodeId: "node-test",
          command: NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
          paramsJSON: JSON.stringify({ agentId: "synthetic", limit: 1 }),
        },
      } as never);
      await vi.waitFor(() =>
        expect(
          client.request.mock.calls.filter(
            (call: unknown[]) =>
              call[0] === "node.invoke.result" && (call[1] as { ok?: boolean }).ok === false,
          ),
        ).toHaveLength(2),
      );
      expect(gateway.list).not.toHaveBeenCalled();
    });
  });

  it("uses exact native admin route only on a parent-started bound managed child", async () => {
    stubManagedProfile();
    mocks.nodeHostCommands = [
      NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
      NODE_MANAGED_GATEWAY_ADMIN_COMMAND,
    ];
    gateway.rpc.mockResolvedValue({ mutationAllowed: true, diagnostics: [], plugins: [] });
    await withReadyNodeHost(async ({ options, client }) => {
      receiveHello(options);
      invokeAdmin(options);
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({ ok: false }),
        ),
      );
      expect(gateway.rpc).not.toHaveBeenCalled();
      expect(gateway.start).not.toHaveBeenCalled();
      invoke(options, "start");
      await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledOnce());
      invokeAdmin(options, "wrong");
      invokeAdmin(options);
      await vi.waitFor(() => expect(gateway.rpc).toHaveBeenCalledOnce());
      expect(gateway.rpc.mock.calls[0]![0]).toMatchObject({
        method: "plugins.list",
        rpcParams: { runtimeVersion: true, updateActions: true },
        launch: { profile: "managed" },
        expectedServingPort: 19123,
        useStdin: true,
        admin: true,
      });
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith(
          "node.invoke.result",
          expect.objectContaining({
            ok: true,
            payloadJSON: JSON.stringify({
              agentId: "synthetic",
              operation: "plugins.list",
              mutationAllowed: true,
              plugins: [],
            }),
          }),
        ),
      );
    });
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
