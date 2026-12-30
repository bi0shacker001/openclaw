import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_MANAGED_GATEWAY_TERMINAL_COMMAND } from "../../infra/node-commands.js";
import { gatewayHandlerRequest } from "../request-frame.test-support.js";
import { createTerminalLaunchPolicy } from "../terminal/launch.js";
import { terminalHandlers } from "./terminal.js";
import { makeTerminalSessionMocks } from "./terminal.test-helpers.js";

const mocks = vi.hoisted(() => ({
  captureManagedGatewayControlAuthority: vi.fn(),
  resolveNodeCommandAllowlist: vi.fn(() => new Set<string>()),
  isNodeCommandAllowed: vi.fn<() => { ok: true } | { ok: false; reason: string }>(() => ({
    ok: true,
  })),
}));

vi.mock("./managed-gateway-control-admission.js", () => ({
  captureManagedGatewayControlAuthority: mocks.captureManagedGatewayControlAuthority,
}));
vi.mock("../node-registry-private.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node-registry-private.js")>()),
  getNodeWorkerSupervisorTransport: () => ({ transport: true }),
}));
vi.mock("../node-command-policy.js", () => ({
  resolveNodeCommandAllowlist: mocks.resolveNodeCommandAllowlist,
  isNodeCommandAllowed: mocks.isNodeCommandAllowed,
}));
vi.mock("../node-invoke-plugin-policy.js", () => ({
  applyPluginNodeInvokePolicy: async () => null,
}));

const target = { nodeId: "node-1", agentId: "persona", cols: 100, rows: 30 };
const bindings = { persona: { workerType: "managed", deviceId: "node-1" } };

function node(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "node-1",
    connId: "conn-node",
    pairingGeneration: "generation-node",
    commands: [NODE_MANAGED_GATEWAY_TERMINAL_COMMAND],
    ...overrides,
  };
}

function fixture(
  params: Record<string, unknown> = target,
  options: { node?: unknown; scopes?: string[] } = {},
) {
  const sessions = makeTerminalSessionMocks();
  const runtimeConfig = {
    agents: { entries: { main: {}, persona: {} } },
    gateway: { terminal: { enabled: true } },
    cloudWorkers: { requiredAgentDevices: bindings },
  } as unknown as OpenClawConfig;
  const policy = createTerminalLaunchPolicy(runtimeConfig);
  const invoke = vi.fn((rawParams: unknown) => {
    (rawParams as { onDispatchReady?: (id: string) => void }).onDispatchReady?.("invoke-1");
    return new Promise(() => undefined);
  });
  const respond = vi.fn();
  const context = {
    getRuntimeConfig: () => runtimeConfig,
    resolveTerminalLaunchPolicy: (agentId?: string) => policy.resolve(agentId),
    isTerminalEnabled: () => policy.isEnabled(),
    terminalSessions: sessions,
    nodeRegistry: {
      get: () => ("node" in options ? options.node : node()),
      invoke,
      sendInvokeInput: vi.fn(),
    },
    isConnectionActive: () => true,
    logGateway: { info: vi.fn() },
  } as unknown as Parameters<(typeof terminalHandlers)["terminal.input"]>[0]["context"];
  const opts = {
    params,
    respond,
    context,
    client: { connId: "conn-1", connect: { scopes: options.scopes ?? ["operator.admin"] } },
  } as unknown as Parameters<(typeof terminalHandlers)["terminal.input"]>[0];
  return { opts, sessions, respond, invoke };
}

function open(opts: ReturnType<typeof fixture>["opts"]) {
  const handler = expectDefined(terminalHandlers["terminal.open"], "terminal.open");
  return handler({ ...opts, ...gatewayHandlerRequest("terminal.open", opts.params) });
}

async function expectRefused(fx: ReturnType<typeof fixture>, message?: string) {
  await open(fx.opts);
  expect(fx.sessions.open).not.toHaveBeenCalled();
  expect(fx.invoke).not.toHaveBeenCalled();
  expect(fx.respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining(message ? { message } : {}),
  );
}

afterEach(() => {
  mocks.captureManagedGatewayControlAuthority.mockReset();
  mocks.isNodeCommandAllowed.mockReset().mockReturnValue({ ok: true });
});

describe("terminal.open managed persona target", () => {
  it("relays only the exact native command to the selected node and persona", async () => {
    let current = true;
    mocks.captureManagedGatewayControlAuthority.mockImplementation(async () => () => current);
    const fx = fixture();

    await open(fx.opts);

    expect(mocks.captureManagedGatewayControlAuthority).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-1",
        connId: "conn-node",
        request: { agentId: "persona" },
      }),
    );
    const request = fx.sessions.open.mock.calls.at(0)?.at(0) as unknown as {
      executionHost: string;
      createBackend: () => Promise<{ kill: () => void }>;
    };
    expect(request.executionHost).toBe("node");
    const backend = await request.createBackend();

    expect(fx.invoke).toHaveBeenCalledOnce();
    const invoked = fx.invoke.mock.calls.at(0)?.at(0) as {
      nodeId: string;
      expectedConnId: string;
      expectedPairingGeneration: string;
      command: string;
      params: unknown;
      signal: AbortSignal;
      isDispatchAuthorized: () => boolean;
    };
    expect(invoked).toMatchObject({
      nodeId: "node-1",
      expectedConnId: "conn-node",
      expectedPairingGeneration: "generation-node",
      command: NODE_MANAGED_GATEWAY_TERMINAL_COMMAND,
      params: { agentId: "persona", cols: 100, rows: 30 },
    });
    expect(Object.keys(invoked.params as object).toSorted()).toEqual(["agentId", "cols", "rows"]);

    expect(invoked.isDispatchAuthorized()).toBe(true);
    current = false;
    expect(invoked.isDispatchAuthorized()).toBe(false);

    expect(invoked.signal.aborted).toBe(false);
    backend.kill();
    expect(invoked.signal.aborted).toBe(true);
  });

  it("refuses when the binding is no longer current before relay dispatch", async () => {
    mocks.captureManagedGatewayControlAuthority.mockImplementation(async () => () => false);
    await expectRefused(fixture(), "terminal requires the exact current managed persona binding");
  });

  it("requires current admin authority for the binding capture", async () => {
    mocks.captureManagedGatewayControlAuthority.mockImplementation(
      async (captured: { hasCurrentAuthority: () => boolean }) => {
        if (!captured.hasCurrentAuthority()) {
          throw new Error("no authority");
        }
        return () => true;
      },
    );
    await expectRefused(fixture(target, { scopes: ["operator.read"] }));
  });

  it.each([
    ["an unbound or mismatched persona", "binding"],
    ["a disconnected node", "disconnected"],
    ["an ordinary node without the managed command", "ordinary"],
  ])("refuses %s without falling back to a primary-local terminal", async (_label, kind) => {
    mocks.captureManagedGatewayControlAuthority.mockRejectedValue(new Error("unbound"));
    const fx = fixture(
      target,
      kind === "disconnected"
        ? { node: undefined }
        : kind === "ordinary"
          ? { node: node({ commands: ["system.run"] }) }
          : {},
    );
    await expectRefused(fx);
    expect(mocks.captureManagedGatewayControlAuthority).toHaveBeenCalledTimes(
      kind === "binding" ? 1 : 0,
    );
  });

  it.each([
    ["sessionKey", { ...target, sessionKey: "agent:persona:main" }],
    [
      "catalog",
      { ...target, catalog: { catalogId: "codex", hostId: "gateway:local", threadId: "t" } },
    ],
    ["a missing agentId", { nodeId: "node-1", cols: 100, rows: 30 }],
  ])("rejects a managed target combined with %s", async (_label, params) => {
    const fx = fixture(params);
    await expectRefused(fx, "managed terminal requires exactly nodeId and agentId");
    expect(mocks.captureManagedGatewayControlAuthority).not.toHaveBeenCalled();
  });

  it("leaves ordinary Gateway terminals untouched", async () => {
    const fx = fixture({ agentId: "main", cols: 80, rows: 24 });

    await open(fx.opts);

    expect(mocks.captureManagedGatewayControlAuthority).not.toHaveBeenCalled();
    expect(fx.sessions.open).toHaveBeenCalledOnce();
    expect(fx.sessions.open.mock.calls.at(0)?.at(0)).not.toHaveProperty("executionHost");
  });
});
