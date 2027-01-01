import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProfileStateDir } from "../cli/profile-utils.js";
import { resolveConfigPath } from "../config/paths.js";
import {
  isAdminOnlyNodeInvokeCommand,
  NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
} from "../infra/node-commands.js";
import { ManagedGatewayPluginConsentRequired } from "./managed-gateway-admin.js";
import {
  buildManagedGatewaySessionsParams,
  callManagedGatewayLocalRpc,
  listManagedGatewaySessions,
  projectManagedGatewaySessions,
  resolveManagedGatewayExpectedUrl,
} from "./managed-gateway-sessions.js";

const launch = { profile: "managed" };

function row(key: string, extra: Record<string, unknown> = {}) {
  return { key, kind: "direct", updatedAt: 5, ...extra };
}

describe("managed Gateway session discovery", () => {
  it("is an admin-only node command", () => {
    expect(isAdminOnlyNodeInvokeCommand(NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND)).toBe(true);
  });

  it("selects only the exact agent with fixed compact params", () => {
    expect(JSON.parse(buildManagedGatewaySessionsParams("synthetic"))).toEqual({
      agentId: "synthetic",
      rowMode: "compact",
      limit: 100,
      offset: 0,
      includeGlobal: false,
      includeUnknown: false,
      includeDerivedTitles: false,
      includeLastMessage: false,
      includeActivitySummary: false,
      includePeople: false,
    });
  });

  it("projects discovery metadata only", () => {
    const result = projectManagedGatewaySessions(
      {
        hasMore: true,
        path: "/secret/sessions",
        sessions: [
          row("agent:synthetic:a", {
            sessionId: "sid-1",
            label: "Work",
            displayName: "Derived",
            lastMessagePreview: "hello",
            transcriptPath: "/secret",
          }),
          row("agent:synthetic:b", { label: "bad\nlabel", sessionId: "../x" }),
        ],
      },
      "synthetic",
    );
    expect(result).toEqual({
      agentId: "synthetic",
      count: 2,
      hasMore: true,
      sessions: [
        {
          key: "agent:synthetic:a",
          sessionId: "sid-1",
          kind: "direct",
          updatedAt: 5,
          label: "Work",
        },
        { key: "agent:synthetic:b", kind: "direct", updatedAt: 5 },
      ],
    });
  });

  it.each([
    ["other agent", [row("agent:other:a")]],
    ["global", [row("global", { kind: "global" })]],
    ["unknown kind", [row("agent:synthetic:a", { kind: "unknown" })]],
    ["too many", Array.from({ length: 101 }, (_, i) => row(`agent:synthetic:${i}`))],
  ])("fails closed on %s", (_name, sessions) => {
    expect(() => projectManagedGatewaySessions({ sessions }, "synthetic")).toThrow();
  });

  describe("expected local route", () => {
    let home: string;
    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), "managed-sessions-"));
    });
    afterEach(() => {
      fs.rmSync(home, { recursive: true, force: true });
    });
    const writeConfig = (config: unknown) => {
      const stateDir = resolveProfileStateDir("managed", {}, () => home);
      const file = resolveConfigPath({}, stateDir, () => home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(config));
    };

    it("derives loopback TLS and port from the child profile config", async () => {
      writeConfig({ gateway: { mode: "local", port: 19123, tls: { enabled: true } } });
      await expect(resolveManagedGatewayExpectedUrl(launch, {}, () => home)).resolves.toBe(
        "wss://127.0.0.1:19123",
      );
    });

    it("ignores parent gateway env overrides and rejects a remote route", async () => {
      writeConfig({ gateway: { mode: "local", port: 19124 } });
      await expect(
        resolveManagedGatewayExpectedUrl(
          launch,
          { OPENCLAW_GATEWAY_URL: "wss://evil.example", OPENCLAW_GATEWAY_PORT: "1" },
          () => home,
        ),
      ).resolves.toBe("ws://127.0.0.1:19124");
      writeConfig({ gateway: { mode: "remote", remote: { url: "wss://remote.example" } } });
      await expect(resolveManagedGatewayExpectedUrl(launch, {}, () => home)).rejects.toThrow(
        /local Gateway/,
      );
    });
  });

  describe("native call", () => {
    function fakeCommand(stdout: string, code = 0) {
      const runCommand = vi
        .fn<typeof import("../process/exec.js").runCommandWithTimeout>()
        .mockResolvedValue({
          stdout,
          stderr: "",
          code,
          signal: null,
          killed: false,
          termination: "exit",
        });
      return runCommand;
    }
    const base = {
      launch,
      token: "synthetic-launch-token",
      agentId: "synthetic",
      resolveExpectedUrl: async () => "ws://127.0.0.1:19123",
      resolveInvocation: (args: readonly string[]) => ({
        command: "openclaw",
        args: [...args],
        cwd: "/",
      }),
    };

    it("invokes native gateway call without shell, tokens or arbitrary route", async () => {
      const runCommand = fakeCommand(JSON.stringify({ sessions: [row("agent:synthetic:a")] }));
      const result = await listManagedGatewaySessions({
        ...base,
        signal: new AbortController().signal,
        env: { OPENCLAW_GATEWAY_TOKEN: "secret", OPENCLAW_GATEWAY_URL: "wss://evil", PATH: "/bin" },
        runCommand,
      });
      expect(result.count).toBe(1);
      const [argv, options] = runCommand.mock.calls[0]!;
      expect(argv).toEqual([
        "openclaw",
        "gateway",
        "call",
        "sessions.list",
        "--json",
        "--params",
        buildManagedGatewaySessionsParams("synthetic"),
        "--expect-url",
        "ws://127.0.0.1:19123",
        "--token-env",
        "OPENCLAW_MANAGED_GATEWAY_RPC_TOKEN",
        "--timeout",
        "10000",
      ]);
      expect(options).toMatchObject({ killProcessTree: true });
      if (typeof options === "number") throw new Error("expected options");
      expect(options.preparedEnv).toMatchObject({
        OPENCLAW_PROFILE: "managed",
        OPENCLAW_MANAGED_GATEWAY_RPC_TOKEN: "synthetic-launch-token",
      });
      expect(options.preparedEnv).not.toHaveProperty("OPENCLAW_GATEWAY_TOKEN");
      expect(options.preparedEnv).not.toHaveProperty("OPENCLAW_GATEWAY_URL");
      expect(argv.join(" ")).not.toContain("secret");
    });

    it("does not call a configured port different from the commanded owner", async () => {
      const runCommand = fakeCommand("{}");
      await expect(
        listManagedGatewaySessions({
          ...base,
          expectedServingPort: 19124,
          signal: new AbortController().signal,
          runCommand,
        }),
      ).rejects.toThrow(/port differs/);
      expect(runCommand).not.toHaveBeenCalled();
    });

    it("passes sensitive native admin parameters only on stdin", async () => {
      const runCommand = fakeCommand("{}");
      await callManagedGatewayLocalRpc({
        ...base,
        method: "secrets.store.set",
        rpcParams: { key: "fixture", value: "synthetic-secret" },
        signal: new AbortController().signal,
        useStdin: true,
        admin: true,
        runCommand,
      });
      const [argv, options] = runCommand.mock.calls[0]!;
      expect(argv).toContain("--params-stdin");
      expect(argv).toContain("--admin");
      expect(argv.join(" ")).not.toContain("synthetic-secret");
      expect(options).toMatchObject({
        input: JSON.stringify({ key: "fixture", value: "synthetic-secret" }),
      });
    });

    it("preserves only a validated native plugin install refusal, never arbitrary error text", async () => {
      const details = {
        capabilityConsentCode: "PLUGIN_CAPABILITY_CONSENT_REQUIRED",
        pluginId: "fixture",
        reviewToken: "a".repeat(64),
      };
      const failed = fakeCommand(
        JSON.stringify({
          ok: false,
          error: { code: "INVALID_REQUEST", message: "private synthetic error", details },
        }),
        1,
      );
      await expect(
        callManagedGatewayLocalRpc({
          ...base,
          method: "plugins.install",
          rpcParams: {},
          signal: new AbortController().signal,
          runCommand: failed,
        }),
      ).rejects.toMatchObject({
        name: "Error",
        details,
        message: "Native plugin update requires capability review.",
      });
      await expect(
        callManagedGatewayLocalRpc({
          ...base,
          method: "secrets.store.set",
          rpcParams: {},
          signal: new AbortController().signal,
          runCommand: failed,
        }),
      ).rejects.not.toBeInstanceOf(ManagedGatewayPluginConsentRequired);
    });

    it("fails on nonzero exit, bad rows and an already-aborted signal without spawning", async () => {
      await expect(
        listManagedGatewaySessions({
          ...base,
          signal: new AbortController().signal,
          runCommand: fakeCommand("{}", 1),
        }),
      ).rejects.toThrow(/failed/);
      await expect(
        listManagedGatewaySessions({
          ...base,
          signal: new AbortController().signal,
          runCommand: fakeCommand(JSON.stringify({ sessions: [row("agent:other:a")] })),
        }),
      ).rejects.toThrow(/outside/);
      const aborted = fakeCommand("{}");
      const controller = new AbortController();
      controller.abort();
      await expect(
        listManagedGatewaySessions({ ...base, signal: controller.signal, runCommand: aborted }),
      ).rejects.toThrow();
      expect(aborted).not.toHaveBeenCalled();
    });
  });
});
