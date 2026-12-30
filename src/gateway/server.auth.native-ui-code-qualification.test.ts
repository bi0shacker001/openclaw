import assert from "node:assert/strict";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, test, vi } from "vitest";
import type { DevicePairSetupCodeResult } from "../../packages/gateway-protocol/src/index.js";
import { replaceConfigFile } from "../config/config.js";
import { loadDeviceBootstrapTokenRecords } from "../infra/device-pairing-store.js";
import { getPairedDevice, listDevicePairing } from "../infra/device-pairing.js";
import { decodePairingSetupCode } from "../pairing/setup-code.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import {
  issueOperatorToken,
  loadDeviceIdentity,
  openTrackedWs,
} from "./device-authz.test-helpers.js";
import { browserProxyAuth } from "./server.auth.test-helpers.js";
import {
  connectOk,
  connectReq,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  testState,
} from "./test-helpers.js";

// Stub only the already-verified browser SSO session boundary. The Gateway
// still performs the real trusted-proxy authorization, QR creation and native
// signed device bootstrap/handoff/reconnect on its actual socket.
const nativeLogin = vi.hoisted(() => ({ active: false }));
vi.mock("./browser-login.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browser-login.js")>();
  return {
    ...actual,
    browserLogin: () =>
      nativeLogin.active
        ? {
            mobileUrl: "wss://gateway.example.test",
            user: (req: { headers: { cookie?: string } }) =>
              req.headers.cookie === "__Host-openclaw-session=fixture-browser"
                ? "operator@example.test"
                : undefined,
            handle: async () => false,
          }
        : actual.browserLogin(),
  };
});

installGatewayTestHooks({ scope: "suite" });

const PROXY_HEADERS = {
  origin: "https://gateway.example.test",
  "x-forwarded-for": "203.0.113.50",
  "x-forwarded-proto": "https",
  "x-forwarded-user": "operator@example.test",
};
const CONTROL_UI_CLIENT = {
  id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
  version: "1.0.0",
  platform: "web",
  mode: GATEWAY_CLIENT_MODES.WEBCHAT,
};
const HANDOFF_SCOPES = [
  "operator.approvals",
  "operator.questions",
  "operator.read",
  "operator.talk.secrets",
  "operator.write",
];

test.each([false, true])("trusted-proxy mobile pairing (native login=%s)", async (native) => {
  const profile = "mobile" as "mobile" | "node";
  nativeLogin.active = native;
  const mobileOrigin = "https://phone.fixture.ts.net";
  const auth = native
    ? browserProxyAuth({
        trustedProxy: {
          userHeader: "x-openclaw-native-session",
          allowLoopback: true,
          allowUsers: ["operator@example.test"],
        },
      })
    : browserProxyAuth();
  const adminHeaders: Record<string, string> = native
    ? { ...PROXY_HEADERS, cookie: "__Host-openclaw-session=fixture-browser" }
    : PROXY_HEADERS;
  if (native) delete adminHeaders["x-forwarded-user"];
  testState.gatewayAuth = auth;
  await replaceConfigFile({
    nextConfig: {
      ...(!native
        ? {
            plugins: {
              entries: {
                "device-pair": { config: { publicUrl: "wss://fixture.example.invalid:8443" } },
              },
            },
          }
        : {}),
      gateway: {
        ...(native ? { publicOrigin: mobileOrigin } : {}),
        auth,
        trustedProxies: ["127.0.0.1"],
        controlUi: { allowedOrigins: [PROXY_HEADERS.origin] },
      },
    },
    afterWrite: { mode: "auto" },
  });
  const started = await startServerWithClient(undefined, { auth, wsHeaders: adminHeaders });
  const sockets = [started.ws];
  try {
    const mintSetup = async (scopes: string[]) => {
      const operator = await issueOperatorToken({
        name: `setup-${scopes[0]}`,
        approvedScopes: scopes,
        clientId: CONTROL_UI_CLIENT.id,
        clientMode: CONTROL_UI_CLIENT.mode,
      });
      const ws = await openTrackedWs(started.port, adminHeaders);
      sockets.push(ws);
      await connectOk(ws, {
        skipDefaultAuth: true,
        client: CONTROL_UI_CLIENT,
        deviceIdentityPath: operator.identityPath,
        scopes,
      });
      return rpcReq<DevicePairSetupCodeResult>(ws, "device.pair.setupCode", {
        includeQr: false,
        bootstrapProfile: "limited",
        ...(profile === "node" ? { bootstrapProfile: "node" } : {}),
      });
    };
    const denied = await mintSetup(["operator.pairing"]);
    expect(denied).toMatchObject({
      ok: false,
      error: { message: "missing scope: operator.admin" },
    });
    expect(Object.keys(loadDeviceBootstrapTokenRecords())).toEqual([]);
    const result = await mintSetup(["operator.admin"]);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.payload).toMatchObject({
      auth: "trusted-proxy",
      access: "limited",
      gatewayUrl: native ? "wss://phone.fixture.ts.net" : "wss://fixture.example.invalid:8443",
    });
    const setup = expectDefined(result.payload, "setup result");
    const payload = decodePairingSetupCode(setup.setupCode);
    expect(payload).not.toHaveProperty("token");
    expect(payload).not.toHaveProperty("password");
    expect(payload.expiresAtMs).toBeGreaterThan(Date.now());
    expect(payload.expiresAtMs).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    const phone = loadDeviceIdentity("trusted-proxy-setup-phone");
    const nodeClient = {
      id: profile === "node" ? GATEWAY_CLIENT_NAMES.NODE_HOST : "openclaw-ios",
      version: "2026.9.1",
      platform: profile === "node" ? "linux" : "iOS 26.6.1",
      ...(profile === "mobile" ? { deviceFamily: "iPhone" } : {}),
      mode: "node" as const,
    };
    const anonymousHeaders: Record<string, string> = { ...adminHeaders };
    delete anonymousHeaders["x-forwarded-user"];
    delete anonymousHeaders.cookie;
    if (native) {
      // A native companion connects to the alternate TLS alias, not the
      // browser origin or its cookie. The loopback fixture supplies the real
      // Gateway transport without opening a public port.
      delete anonymousHeaders.origin;
      anonymousHeaders.host = "phone.fixture.ts.net";
    }
    const nodeHeaders = anonymousHeaders;
    const connectDevice = async (
      overrides: Parameters<typeof connectReq>[1],
      headers = nodeHeaders,
    ) => {
      const deviceWs = await openTrackedWs(started.port, headers);
      sockets.push(deviceWs);
      const response = await connectReq(deviceWs, {
        skipDefaultAuth: true,
        role: "node",
        scopes: [],
        client: nodeClient,
        deviceIdentityPath: phone.identityPath,
        ...overrides,
      });
      return { ws: deviceWs, response };
    };
    const { ws: node, response: connected } = await connectDevice({
      bootstrapToken: payload.bootstrapToken,
    });
    expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
    const handoff = connected.payload?.auth;
    assert(isRecord(handoff), "missing bootstrap handoff");
    expect(handoff).toMatchObject({
      role: "node",
      scopes: [],
      deviceToken: expect.any(String),
    });
    if (profile === "mobile") {
      expect(handoff.deviceTokens).toContainEqual(
        expect.objectContaining({
          role: "operator",
          scopes: HANDOFF_SCOPES,
          deviceToken: expect.any(String),
        }),
      );
      expect((await getPairedDevice(phone.identity.deviceId))?.tokens?.operator?.scopes).toEqual(
        HANDOFF_SCOPES,
      );
      assert(Array.isArray(handoff.deviceTokens));
      const op = handoff.deviceTokens.find((x) => isRecord(x) && x.role === "operator");
      assert(isRecord(op));
      const operator = await connectDevice({
        role: "operator",
        scopes: HANDOFF_SCOPES,
        deviceToken: String(op.deviceToken),
        client: { ...nodeClient, mode: "ui" },
      });
      expect(operator.response.ok, JSON.stringify(operator.response.error)).toBe(true);
      expect(await rpcReq(operator.ws, "health", {})).toMatchObject({ ok: true });
      expect(await rpcReq(operator.ws, "exec.approvals.get", {})).toMatchObject({ ok: false });
      const noCredential = await connectDevice({
        role: "operator",
        scopes: HANDOFF_SCOPES,
        client: { ...nodeClient, mode: "ui" },
      });
      expect(noCredential.response.ok).toBe(false);
      const wrong = loadDeviceIdentity("native-ui-code-wrong-phone");
      const wrongKey = await connectDevice({
        role: "operator",
        scopes: HANDOFF_SCOPES,
        deviceToken: String(op.deviceToken),
        deviceIdentityPath: wrong.identityPath,
        client: { ...nodeClient, mode: "ui" },
      });
      expect(wrongKey.response.ok).toBe(false);
      const again = await connectDevice({ deviceToken: String(handoff.deviceToken) });
      expect(again.response.ok).toBe(true);
      console.log(
        "AUTHENTICATED_UI_QR_NATIVE_SIGNED_ONLY_CHAT_HEALTH_ADMIN_DENY_WRONG_KEY_DENY_NO_CREDENTIAL_DENY_OK",
      );
    } else {
      expect((await getPairedDevice(phone.identity.deviceId))?.tokens?.operator).toBeUndefined();
      expect(await rpcReq(node, "config.get", {})).toMatchObject({ ok: false });
      for (const role of ["node", "operator"] as const) {
        const { response: reconnected } = await connectDevice({
          deviceToken: String(handoff.deviceToken),
          role,
          scopes: role === "node" ? [] : ["operator.admin"],
        });
        expect(reconnected.ok, JSON.stringify(reconnected.error)).toBe(role === "node");
      }
    }
    expect((await listDevicePairing()).pending).toEqual([]);
    expect(Object.keys(loadDeviceBootstrapTokenRecords())).toEqual([]);

    for (const authenticatedProxy of [true, false]) {
      const { response: reconnected } = await connectDevice(
        { bootstrapToken: payload.bootstrapToken },
        authenticatedProxy ? adminHeaders : anonymousHeaders,
      );
      expect(reconnected.ok).toBe(authenticatedProxy);
      if (!authenticatedProxy) {
        expect(reconnected.error?.details).toMatchObject({
          authReason: "bootstrap_token_invalid",
        });
      }
    }
  } finally {
    for (const socket of sockets) {
      socket.close();
    }
    await started.server.close();
    started.envSnapshot.restore();
    nativeLogin.active = false;
  }
});
