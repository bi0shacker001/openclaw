import { describe, expect, it, vi } from "vitest";
import {
  ManagedGatewayAdminError,
  ManagedGatewayPluginConsentRequired,
  runManagedGatewayAdmin,
  type ManagedGatewayAdminRunner,
} from "./managed-gateway-admin.js";

const SECRET = "synthetic-secret-value-123";
const ENV_VALUE = "synthetic-env-value-456";
const NATIVE_ERROR = "synthetic native error body /home/x/.secret";

function runner(reply: unknown) {
  return vi.fn<ManagedGatewayAdminRunner>(async () => reply);
}

function request(operation: string, params: unknown = {}, agentId = "dev") {
  return { agentId, operation, params };
}

async function rejection(promise: Promise<unknown>): Promise<ManagedGatewayAdminError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ManagedGatewayAdminError);
  return error as ManagedGatewayAdminError;
}

describe("managed gateway admin request validation", () => {
  it.each([
    ["non-object", "x"],
    ["array", []],
    ["null", null],
    ["missing params", { agentId: "dev", operation: "plugins.list" }],
    ["extra key", { agentId: "dev", operation: "plugins.list", params: {}, profile: "p" }],
    ["uppercase agent", request("plugins.list", {}, "Dev")],
    ["padded agent", request("plugins.list", {}, " dev")],
    ["path-like agent", request("plugins.list", {}, "../dev")],
    ["non-string agent", request("plugins.list", {}, 7 as never)],
    ["unknown op", request("config.patch")],
    ["ordinary method", request("health")],
    ["secrets.resolve", request("secrets.resolve", { targetIds: [] })],
    ["secrets.store.import", request("secrets.store.import", { entries: [] })],
    ["secrets.reload", request("secrets.reload")],
    ["inherited op", request("toString")],
    ["list extra param", request("plugins.list", { projection: "names" })],
    ["setEnabled extra", request("plugins.setEnabled", { pluginId: "a", enabled: true, force: 1 })],
    ["setEnabled bad type", request("plugins.setEnabled", { pluginId: "a", enabled: "yes" })],
    [
      "set valueSource",
      request("secrets.store.set", { name: "A_B", value: "v", valueSource: "argv" }),
    ],
    ["set env kind", request("secrets.store.set", { name: "A_B", value: "v", kind: "env" })],
    [
      "set inherit kind",
      request("secrets.store.set", { name: "A_B", value: "v", inheritExistingKind: true }),
    ],
    ["set no value", request("secrets.store.set", { name: "A_B" })],
    ["delete extra", request("secrets.store.delete", { name: "A_B", value: "v" })],
    ["params array", request("secrets.store.delete", [])],
  ])("rejects %s without calling the runner or echoing input", async (_label, input) => {
    const run = runner({});
    const error = await rejection(runManagedGatewayAdmin(input, run));
    expect(error.code).toBe("invalid-request");
    expect(error.message).not.toContain('v"');
    expect(run).not.toHaveBeenCalled();
  });

  it("does not echo secret values in validation errors", async () => {
    const error = await rejection(
      runManagedGatewayAdmin(
        request("secrets.store.set", { name: "A_B", value: SECRET, valueSource: "argv" }),
        runner({}),
      ),
    );
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(error.message).not.toContain(SECRET);
  });
});

describe("managed gateway admin plugins", () => {
  it("uses only the child's exact tracked native update action, not a parent spec", async () => {
    const update = {
      mode: "update",
      source: "npm",
      spec: "fixture@latest",
      expectedPluginId: "fixture",
      enable: false,
    };
    const plugin = {
      id: "fixture",
      name: "Fixture",
      installed: true,
      enabled: false,
      state: "disabled",
      update,
    };
    const run = runner({});
    run
      .mockResolvedValueOnce({ mutationAllowed: true, diagnostics: [], plugins: [plugin] })
      .mockResolvedValueOnce({ ok: true, plugin, restartRequired: true });
    const result = await runManagedGatewayAdmin(
      request("plugins.update", { pluginId: "fixture" }),
      run,
    );
    expect(run.mock.calls).toEqual([
      ["plugins.list", { runtimeVersion: true, updateActions: true }, undefined],
      ["plugins.install", update, undefined],
    ]);
    expect(result).toEqual({
      agentId: "dev",
      operation: "plugins.update",
      ok: true,
      pluginId: "fixture",
      enabled: false,
      restartRequired: true,
    });
    const forbidden = runner({});
    await expect(
      runManagedGatewayAdmin(
        request("plugins.update", { pluginId: "fixture", spec: "elsewhere" }),
        forbidden,
      ),
    ).rejects.toThrow(/invalid/);
    expect(forbidden).not.toHaveBeenCalled();
    const unavailable = runner({ mutationAllowed: true, diagnostics: [], plugins: [] });
    await expect(
      runManagedGatewayAdmin(request("plugins.update", { pluginId: "fixture" }), unavailable),
    ).rejects.toThrow(/before mutation; no state was changed/);
    expect(unavailable).toHaveBeenCalledOnce();
  });

  it("forces runtime metadata and projects only the allowed fields", async () => {
    const run = runner({
      generation: 4,
      mutationAllowed: true,
      diagnostics: [{ message: NATIVE_ERROR }],
      plugins: [
        {
          id: "alpha",
          name: "Alpha",
          installed: true,
          enabled: true,
          state: "enabled",
          version: "1.2.3",
          error: SECRET,
          packageName: "@x/alpha",
          runtime: { state: "active", version: "1.2.4", error: NATIVE_ERROR },
        },
        {
          id: "beta",
          name: "Beta",
          installed: true,
          enabled: false,
          state: "disabled",
          runtime: { state: "disabled" },
        },
      ],
    });
    const result = await runManagedGatewayAdmin(request("plugins.list"), run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      "plugins.list",
      { runtimeVersion: true, updateActions: true },
      undefined,
    );
    expect(result).toEqual({
      agentId: "dev",
      operation: "plugins.list",
      mutationAllowed: true,
      plugins: [
        {
          id: "alpha",
          name: "Alpha",
          installed: true,
          enabled: true,
          state: "enabled",
          version: "1.2.3",
          canUpdate: false,
          runtime: { state: "active", version: "1.2.4" },
        },
        {
          id: "beta",
          name: "Beta",
          installed: true,
          enabled: false,
          state: "disabled",
          canUpdate: false,
          runtime: { state: "disabled" },
        },
      ],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(NATIVE_ERROR);
  });

  it("refuses malformed plugin lists", async () => {
    for (const reply of [
      null,
      { plugins: "x" },
      { plugins: [{ id: "a" }] },
      { plugins: [{ id: "a", name: "A", installed: true, enabled: true, state: "enabled" }] },
    ]) {
      const error = await rejection(runManagedGatewayAdmin(request("plugins.list"), runner(reply)));
      expect(error.code).toBe("unconfirmed");
    }
  });

  it("sends native setEnabled params and reports restartRequired truthfully", async () => {
    for (const restartRequired of [true, false]) {
      const run = runner({
        ok: true,
        restartRequired,
        plugin: {
          id: "alpha",
          name: "Alpha",
          installed: true,
          enabled: false,
          state: "disabled",
          error: SECRET,
        },
        warnings: [NATIVE_ERROR],
      });
      const result = await runManagedGatewayAdmin(
        request("plugins.setEnabled", { pluginId: "alpha", enabled: false }),
        run,
      );
      expect(run).toHaveBeenCalledWith(
        "plugins.setEnabled",
        { pluginId: "alpha", enabled: false },
        undefined,
      );
      expect(result).toEqual({
        agentId: "dev",
        operation: "plugins.setEnabled",
        ok: true,
        pluginId: "alpha",
        enabled: false,
        restartRequired,
      });
    }
  });

  it("refuses malformed or non-ok setEnabled receipts", async () => {
    for (const reply of [
      { ok: true },
      { ok: false, restartRequired: false },
      { ok: true, restartRequired: false, plugin: { id: "wrong", enabled: true } },
      "ok",
      null,
    ]) {
      const error = await rejection(
        runManagedGatewayAdmin(
          request("plugins.setEnabled", { pluginId: "alpha", enabled: true }),
          runner(reply),
        ),
      );
      expect(error.code).toBe("unconfirmed");
    }
  });
});

describe("managed gateway admin secret store", () => {
  it("lists metadata only and drops env values", async () => {
    const run = runner({
      ownerId: "owner-1",
      entries: [
        {
          name: "API_KEY",
          scopeKind: "team",
          scopeId: "",
          kind: "secret",
          createdAtMs: 1,
          updatedAtMs: 2,
          updatedBy: "someone",
          allowedHosts: ["api.example.com"],
        },
        {
          name: "MODE",
          scopeKind: "team",
          scopeId: "",
          kind: "env",
          createdAtMs: 3,
          updatedAtMs: 4,
          value: ENV_VALUE,
        },
      ],
    });
    const result = await runManagedGatewayAdmin(request("secrets.store.list"), run);
    expect(run).toHaveBeenCalledWith("secrets.store.list", {}, undefined);
    expect(result).toEqual({
      agentId: "dev",
      operation: "secrets.store.list",
      ownerId: "owner-1",
      entries: [
        {
          name: "API_KEY",
          kind: "secret",
          createdAtMs: 1,
          updatedAtMs: 2,
          allowedHosts: ["api.example.com"],
        },
        { name: "MODE", kind: "env", createdAtMs: 3, updatedAtMs: 4 },
      ],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(ENV_VALUE);
  });

  it("refuses a malformed list", async () => {
    const error = await rejection(
      runManagedGatewayAdmin(request("secrets.store.list"), runner({ entries: [{ name: "X" }] })),
    );
    expect(error.code).toBe("unconfirmed");
  });

  it("sets exactly the native params with kind secret and returns a minimal receipt", async () => {
    const run = runner({ ok: true, reloaded: true, warningCount: 1, kind: "secret" });
    const result = await runManagedGatewayAdmin(
      request("secrets.store.set", {
        name: "API_KEY",
        value: SECRET,
        allowedHosts: ["api.example.com"],
        expectedOwnerId: "owner-1",
      }),
      run,
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      "secrets.store.set",
      {
        name: "API_KEY",
        value: SECRET,
        allowedHosts: ["api.example.com"],
        expectedOwnerId: "owner-1",
        kind: "secret",
      },
      undefined,
    );
    expect(result).toEqual({
      agentId: "dev",
      operation: "secrets.store.set",
      ok: true,
      reloaded: true,
      warningCount: 1,
      kind: "secret",
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("deletes with native params and returns a minimal receipt", async () => {
    const run = runner({ ok: true, reloaded: false });
    const result = await runManagedGatewayAdmin(
      request("secrets.store.delete", { name: "API_KEY", expectedOwnerId: "owner-1" }),
      run,
    );
    expect(run).toHaveBeenCalledWith(
      "secrets.store.delete",
      { name: "API_KEY", expectedOwnerId: "owner-1" },
      undefined,
    );
    expect(result).toEqual({
      agentId: "dev",
      operation: "secrets.store.delete",
      ok: true,
      reloaded: false,
    });
  });

  it("refuses malformed mutation receipts", async () => {
    for (const reply of [
      null,
      { ok: false, reloaded: true },
      { ok: true },
      { ok: true, reloaded: "y" },
      { ok: true, reloaded: true, kind: "env" },
      { ok: true, reloaded: true, extra: SECRET },
    ]) {
      const error = await rejection(
        runManagedGatewayAdmin(
          request("secrets.store.set", { name: "API_KEY", value: SECRET }),
          runner(reply),
        ),
      );
      expect(error.code).toBe("unconfirmed");
      expect(error.message).toContain("unconfirmed");
      expect(error.message).not.toContain(SECRET);
    }
  });

  it("reports a generic unconfirmed outcome for transport errors without the cause", async () => {
    const run = vi.fn<ManagedGatewayAdminRunner>(async () => {
      throw Object.assign(new Error(`${NATIVE_ERROR} ${SECRET}`), { cause: SECRET });
    });
    const error = await rejection(
      runManagedGatewayAdmin(request("secrets.store.set", { name: "API_KEY", value: SECRET }), run),
    );
    expect(error.code).toBe("unconfirmed");
    expect(error.message).toMatch(/unconfirmed.*re-read/);
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(error.message).not.toContain(NATIVE_ERROR);
    expect(error.message).not.toContain(SECRET);
  });

  it("does not call the runner when already aborted and forwards the signal otherwise", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const run = runner({ ok: true, reloaded: false });
    await rejection(
      runManagedGatewayAdmin(request("secrets.store.delete", { name: "A_B" }), run, {
        signal: aborted.signal,
      }),
    );
    expect(run).not.toHaveBeenCalled();

    const live = new AbortController();
    await runManagedGatewayAdmin(request("secrets.store.delete", { name: "A_B" }), run, {
      signal: live.signal,
    });
    expect(run).toHaveBeenCalledWith("secrets.store.delete", { name: "A_B" }, live.signal);
  });
});

describe("managed plugin update native capability review", () => {
  const reviewToken = "a".repeat(64);
  const details = {
    capabilityConsentCode: "PLUGIN_CAPABILITY_CONSENT_REQUIRED" as const,
    pluginId: "fixture",
    reviewToken,
    widened: { tools: ["fixture-new-tool"] },
  };
  const update = {
    mode: "update" as const,
    source: "npm" as const,
    spec: "fixture",
    expectedPluginId: "fixture",
    enable: false,
  };
  const plugin = {
    id: "fixture",
    name: "Fixture",
    installed: true,
    enabled: false,
    state: "disabled",
    update,
  };
  const catalog = { mutationAllowed: true, diagnostics: [], plugins: [plugin] };
  const inspection = {
    ok: true,
    plugin: { id: "fixture", name: "Fixture", version: "2.0.0", installed: true, enabled: false },
    reviewToken,
    declared: {
      channels: [],
      providers: [],
      tools: ["fixture-new-tool"],
      contracts: [],
      hooks: [],
      mcpServers: [],
      cliCommands: [],
      cliBackends: [],
      skills: [],
      dangerousConfigFlags: [],
    },
    components: {
      mapped: [],
      skills: [],
      mcpServers: [],
      commands: [],
      hooks: [],
      lspServers: [],
      unavailable: { capabilities: [], mcpServers: [], lspServers: [] },
    },
    grants: {
      hooks: {
        allowPromptInjection: { effective: false },
        allowConversationAccess: { effective: false },
      },
    },
    source: { kind: "npm", spec: SECRET, packageName: "fixture" },
    trust: { disposition: "review-required", reasons: [NATIVE_ERROR] },
  };
  it("returns only the exact native review and never retries without explicit acknowledgment", async () => {
    const run = runner({});
    run
      .mockResolvedValueOnce(catalog)
      .mockRejectedValueOnce(new ManagedGatewayPluginConsentRequired(details))
      .mockResolvedValueOnce(inspection);
    const result = await runManagedGatewayAdmin(
      request("plugins.update", { pluginId: "fixture" }),
      run,
    );
    expect(run.mock.calls).toEqual([
      ["plugins.list", { runtimeVersion: true, updateActions: true }, undefined],
      ["plugins.install", update, undefined],
      ["plugins.inspect", { pluginId: "fixture" }, undefined],
    ]);
    expect(result).toMatchObject({
      ok: false,
      agentId: "dev",
      operation: "plugins.update",
      review: {
        details,
        inspection: {
          plugin: { id: "fixture", version: "2.0.0" },
          reviewToken,
          declared: { tools: ["fixture-new-tool"] },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(NATIVE_ERROR);
    const confirmed = runner({});
    confirmed
      .mockResolvedValueOnce(catalog)
      .mockResolvedValueOnce({ ok: true, plugin, restartRequired: false });
    expect(
      await runManagedGatewayAdmin(
        request("plugins.update", {
          pluginId: "fixture",
          acknowledgeCapabilities: { reviewToken },
        }),
        confirmed,
      ),
    ).toMatchObject({ ok: true, pluginId: "fixture", enabled: false });
    expect(confirmed.mock.calls).toEqual([
      ["plugins.list", { runtimeVersion: true, updateActions: true }, undefined],
      ["plugins.install", { ...update, acknowledgeCapabilities: { reviewToken } }, undefined],
    ]);
  });
  it("reports definite refusal if the native review token changed or cannot be read", async () => {
    for (const reply of [{ ...inspection, reviewToken: "b".repeat(64) }, null]) {
      const run = runner({});
      run
        .mockResolvedValueOnce(catalog)
        .mockRejectedValueOnce(new ManagedGatewayPluginConsentRequired(details))
        .mockResolvedValueOnce(reply);
      expect(
        await runManagedGatewayAdmin(request("plugins.update", { pluginId: "fixture" }), run),
      ).toEqual({
        agentId: "dev",
        operation: "plugins.update",
        ok: false,
        reviewUnavailable: true,
      });
      expect(run).toHaveBeenCalledTimes(3);
    }
  });
  it("refuses unrelated plugin consent and malformed acknowledgments", async () => {
    const run = runner({});
    run
      .mockResolvedValueOnce(catalog)
      .mockRejectedValueOnce(
        new ManagedGatewayPluginConsentRequired({ ...details, pluginId: "other" }),
      );
    await expect(
      runManagedGatewayAdmin(request("plugins.update", { pluginId: "fixture" }), run),
    ).rejects.toThrow(/unconfirmed/);
    expect(run).toHaveBeenCalledTimes(2);
    for (const acknowledgeCapabilities of [
      { reviewToken: "invalid" },
      { reviewToken, other: true },
      null,
    ]) {
      const never = runner({});
      await expect(
        runManagedGatewayAdmin(
          request("plugins.update", { pluginId: "fixture", acknowledgeCapabilities }),
          never,
        ),
      ).rejects.toThrow(/invalid/);
      expect(never).not.toHaveBeenCalled();
    }
  });
});
