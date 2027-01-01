import { describe, expect, it, vi } from "vitest";
import {
  ManagedGatewayAdminError,
  runManagedGatewayAdmin,
  type ManagedGatewayAdminRunner,
} from "./managed-gateway-admin.js";
import { readManagedAgentSettings } from "./managed-gateway-agent-settings.js";
const snapshot = (hash = "r1") => ({
  hash,
  raw: "private raw config",
  config: {
    gateway: { auth: { token: "private-token" } },
    agents: {
      entries: {
        dev: {
          workspace: "/private/workspace",
          model: { primary: "p/m", fallbacks: ["q/m"] },
          thinkingDefault: "high",
          tools: { allow: ["read"], exec: { host: "private" } },
          skills: ["test"],
        },
        other: { model: "private/other" },
      },
    },
  },
});
const request = (operation: string, params: unknown = {}) => ({
  agentId: "dev",
  operation,
  params,
});
describe("managed agent settings", () => {
  it("projects only allowed preferences for the bound agent", async () => {
    const run = vi.fn<ManagedGatewayAdminRunner>(async () => snapshot());
    const result = await runManagedGatewayAdmin(request("agent.settings.get"), run);
    expect(result).toEqual({
      agentId: "dev",
      operation: "agent.settings.get",
      revision: "r1",
      settings: {
        model: { primary: "p/m", fallbacks: ["q/m"] },
        thinkingDefault: "high",
        tools: { allow: ["read"] },
        skills: ["test"],
      },
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(() => readManagedAgentSettings(snapshot(), "missing")).toThrow();
  });
  it.each([
    { workspace: "/tmp" },
    { agentDir: "/tmp" },
    { gateway: { auth: { token: "x" } } },
    { tools: { exec: {} } },
    { model: { primary: "a", unexpected: true } },
    { thinkingDefault: "invalid" },
  ])("rejects settings outside the allowed boundary", async (settings) => {
    const run = vi.fn<ManagedGatewayAdminRunner>();
    await expect(
      runManagedGatewayAdmin(request("agent.settings.update", { revision: "r", settings }), run),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect(run).not.toHaveBeenCalled();
  });
  it("patches only the selected agent using the native revision and reads back", async () => {
    const run = vi
      .fn<ManagedGatewayAdminRunner>()
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(snapshot("r2"));
    const result = await runManagedGatewayAdmin(
      request("agent.settings.update", {
        revision: "r1",
        settings: { model: "p/new", thinkingDefault: null },
      }),
      run,
    );
    expect(run.mock.calls[1]).toEqual([
      "config.patch",
      {
        raw: JSON.stringify({
          agents: { entries: { dev: { model: "p/new", thinkingDefault: null } } },
        }),
        baseHash: "r1",
        response: "summary",
      },
      undefined,
    ]);
    expect(result).toMatchObject({ ok: true, agentId: "dev", revision: "r2" });
  });
  it("refuses a stale revision before any write", async () => {
    const run = vi.fn<ManagedGatewayAdminRunner>(async () => snapshot());
    await expect(
      runManagedGatewayAdmin(
        request("agent.settings.update", { revision: "stale", settings: { model: "p/m" } }),
        run,
      ),
    ).rejects.toBeInstanceOf(ManagedGatewayAdminError);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("reports unconfirmed writes without a native receipt", async () => {
    const run = vi
      .fn<ManagedGatewayAdminRunner>()
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce({});
    await expect(
      runManagedGatewayAdmin(
        request("agent.settings.update", { revision: "r1", settings: { skills: [] } }),
        run,
      ),
    ).rejects.toMatchObject({ code: "unconfirmed" });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
