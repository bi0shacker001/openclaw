import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { createBrowserLogin, nativeLoginSelector } from "./browser-login.js";

const mocks = vi.hoisted(() => ({
  bind: vi.fn(),
  grant: vi.fn(),
  authorize: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("ldapts", () => ({
  Client: class {
    bind = mocks.bind;
    async unbind() {}
  },
}));
vi.mock("openid-client", () => ({
  discovery: async () => ({}),
  enableNonRepudiationChecks: vi.fn(),
  randomPKCECodeVerifier: () => "fixture",
  calculatePKCECodeChallenge: async () => "challenge",
  buildAuthorizationUrl: mocks.authorize,
  authorizationCodeGrant: mocks.grant,
  refreshTokenGrant: mocks.refresh,
}));
const origin = "https://login.example.test";
const config = {
  origin,
  ldap: {
    url: "ldaps://directory.example.test",
    accounts: { alice: { dn: "uid=alice,dc=example", user: "staff" } },
  },
  oidc: {
    issuer: "https://id.example.test/",
    clientId: "client",
    clientSecret: "fixture",
    subjects: { subject: "staff" },
  },
};
let server: Server;
let url: string;
let login: ReturnType<typeof createBrowserLogin>;
const limit = { check: vi.fn(() => ({ allowed: true })), reset: vi.fn(), recordFailure: vi.fn() };
const headers = { "x-forwarded-proto": "https", origin };
async function start(
  extra: Record<string, unknown> = {},
  oidc: Record<string, unknown> = {},
  policy?: Parameters<typeof createBrowserLogin>[1],
) {
  server?.closeAllConnections();
  server?.close();
  login = createBrowserLogin({ ...config, ...extra, oidc: { ...config.oidc, ...oidc } }, policy);
  server = createServer(async (req, res) => {
    req.headers.host = "login.example.test";
    if (
      !(await login.handle(
        req,
        res,
        req.url!.split("?")[0],
        "192.0.2.5",
        limit as unknown as AuthRateLimiter,
      ))
    ) {
      res.end(login.user(req) ?? "anonymous");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.refresh.mockReset();
  await start();
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
});
function call(path: string, extra: Record<string, string> = {}, body?: string) {
  return fetch(url + path, {
    redirect: "manual",
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, ...extra, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}
const takeCookie = (r: Response) => r.headers.getSetCookie()[0].split(";")[0];
it("binds only the configured DN, refuses identity headers and revokes the session", async () => {
  expect((await call("/auth/ldap", {}, "login=alice&password=")).status).toBe(401);
  expect((await call("/auth/ldap", {}, "login=unknown&password=fake")).status).toBe(401);
  expect(
    (await call("/auth/ldap", { origin: "https://other.example" }, "login=alice&password=fake"))
      .status,
  ).toBe(403);
  expect(mocks.bind).not.toHaveBeenCalled();
  const r = await call("/auth/ldap", {}, "login=alice&password=fake");
  expect(mocks.bind).toHaveBeenCalledWith("uid=alice,dc=example", "fake");
  expect(r.status).toBe(303);
  expect(r.headers.get("set-cookie")).toContain("Secure; HttpOnly");
  const cookie = takeCookie(r);
  expect(await (await call("/", { cookie })).text()).toBe("staff");
  expect((await call("/", { cookie, [nativeLoginSelector]: "owner" })).status).toBe(403);
  expect((await call("/auth/logout", { cookie }, "")).status).toBe(303);
  expect(await (await call("/check", { cookie })).text()).toBe("anonymous");
});
it("fails closed for invalid binds and throttled logins", async () => {
  mocks.bind.mockRejectedValueOnce(new Error("sensitive detail"));
  const result = await call("/auth/ldap", {}, "login=alice&password=fake");
  expect(result.status).toBe(401);
  expect(await result.text()).not.toContain("sensitive");
  limit.check.mockReturnValueOnce({ allowed: false });
  expect((await call("/auth/ldap", {}, "login=alice&password=fake")).status).toBe(429);
  expect(mocks.bind).toHaveBeenCalledTimes(1);
});
it("passes state, nonce and PKCE to the OIDC verifier once and maps only admitted subjects", async () => {
  mocks.authorize.mockReturnValue(new URL("https://id.example.test/login"));
  const initial = await call("/auth/oidc");
  const state = takeCookie(initial);
  const params = mocks.authorize.mock.calls[0][1];
  expect(params.code_challenge_method).toBe("S256");
  expect((await call("/auth/callback?code=a")).status).toBe(403);
  mocks.grant.mockResolvedValueOnce({
    claims: () => ({ sub: "subject", exp: Date.now() / 1000 + 100 }),
  });
  const result = await call("/auth/callback?code=a&state=" + params.state, { cookie: state });
  expect(mocks.grant.mock.calls[0][2]).toMatchObject({
    pkceCodeVerifier: "fixture",
    expectedState: params.state,
    expectedNonce: params.nonce,
    idTokenExpected: true,
  });
  expect(await (await call("/check", { cookie: takeCookie(result) })).text()).toBe("staff");
  expect((await call("/auth/callback?code=a", { cookie: state })).status).toBe(403);
  const next = takeCookie(await call("/auth/oidc"));
  mocks.grant.mockResolvedValueOnce({
    claims: () => ({ sub: "stranger", exp: Date.now() / 1000 + 100 }),
  });
  expect((await call("/auth/callback?code=b", { cookie: next })).status).toBe(401);
});
it("refuses cleartext endpoints and spoofed session headers", () => {
  expect(() =>
    createBrowserLogin({ ...config, ldap: { ...config.ldap, url: "ldap://example.test" } }),
  ).toThrow();
  expect(() => createBrowserLogin({ ...config, origin: "http://example.test" })).toThrow();
  expect(
    createBrowserLogin(config).user({
      headers: { [nativeLoginSelector]: "admin" },
    } as IncomingMessage),
  ).toBeUndefined();
});

function socketFor(cookie: string) {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const req = {
    headers: {
      host: "login.example.test",
      "x-forwarded-proto": "https",
      origin,
      upgrade: "websocket",
      cookie,
    },
    method: "GET",
    socket,
  } as unknown as IncomingMessage;
  return { socket, user: login.user(req) };
}
const alive = async (cookie: string) =>
  (await (await call("/check", { cookie })).text()) === "staff";
async function ldapLogin() {
  const r = await call("/auth/ldap", {}, "login=alice&password=fake");
  expect(r.status).toBe(303);
  return r;
}
async function oidcLogin(grant: Record<string, unknown>) {
  mocks.authorize.mockReturnValue(new URL("https://id.example.test/login"));
  const state = takeCookie(await call("/auth/oidc"));
  const params = mocks.authorize.mock.calls.at(-1)![1];
  mocks.grant.mockResolvedValueOnce(grant);
  const r = await call("/auth/callback?code=a&state=" + params.state, { cookie: state });
  expect(r.status).toBe(303);
  return { cookie: takeCookie(r), scope: params.scope as string };
}
const idToken = (seconds: number, sub = "subject") => ({
  sub,
  iss: "https://id.example.test/",
  exp: Date.now() / 1000 + seconds,
});
const timers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const sec = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);

it("keeps the 900 second LDAP default and closes sockets at the limit", async () => {
  timers();
  const r = await ldapLogin();
  expect(r.headers.get("set-cookie")).toContain("Max-Age=900");
  const cookie = takeCookie(r);
  const { socket, user } = socketFor(cookie);
  expect(user).toBe("staff");
  await sec(899);
  expect(socket.destroy).not.toHaveBeenCalled();
  await sec(1);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
  expect(await alive(cookie)).toBe(false);
});

it("honors a configured LDAP session age beyond the single timer limit", async () => {
  await start({ sessionMaxAgeSeconds: 3_000_000 });
  timers();
  const r = await ldapLogin();
  expect(r.headers.get("set-cookie")).toContain("Max-Age=3000000");
  const { socket } = socketFor(takeCookie(r));
  await sec(2_999_999);
  expect(socket.destroy).not.toHaveBeenCalled();
  await sec(1);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
});

it("rejects a non-positive or fractional session age", () => {
  for (const sessionMaxAgeSeconds of [0, -1, 1.5]) {
    expect(() => createBrowserLogin({ ...config, sessionMaxAgeSeconds })).toThrow();
  }
});

it("extends an OIDC session only after a provider refresh with the same identity and rotated token", async () => {
  await start({ sessionMaxAgeSeconds: 600 }, { requestOfflineAccess: true });
  timers();
  const { cookie, scope } = await oidcLogin({
    claims: () => idToken(100),
    refresh_token: "r1",
  });
  expect(scope).toBe("openid offline_access");
  const { socket } = socketFor(cookie);
  mocks.refresh
    .mockResolvedValueOnce({
      claims: () => idToken(100),
      refresh_token: "r2",
      expiresIn: () => 100,
    })
    .mockResolvedValueOnce({
      claims: () => undefined,
      expiresIn: () => 100,
    });
  await sec(69);
  expect(mocks.refresh).not.toHaveBeenCalled();
  await sec(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.refresh.mock.calls[0][1]).toBe("r1");
  await sec(100);
  expect(await alive(cookie)).toBe(true);
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.refresh.mock.calls[1][1]).toBe("r2");
  mocks.refresh.mockRejectedValue(new Error("late"));
  await sec(430);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
  expect(await alive(cookie)).toBe(false);
});

it("keeps a configured OIDC session through temporary browser disconnection", async () => {
  await start({ sessionMaxAgeSeconds: 600 }, { requestOfflineAccess: true });
  timers();
  const { cookie } = await oidcLogin({ claims: () => idToken(100), refresh_token: "r1" });
  const first = socketFor(cookie);
  first.socket.emit("close");
  mocks.refresh.mockResolvedValue({ claims: () => idToken(100), expiresIn: () => 100 });
  await sec(101);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(await alive(cookie)).toBe(true);
  const second = socketFor(cookie);
  expect(second.user).toBe("staff");
  expect(await call("/auth/logout", { cookie }, "")).toHaveProperty("status", 303);
  expect(second.socket.destroy).toHaveBeenCalledTimes(1);
});

it("caps a non-refreshable browser cookie at the configured maximum", async () => {
  await start({ sessionMaxAgeSeconds: 300 });
  timers();
  mocks.authorize.mockReturnValue(new URL("https://id.example.test/login"));
  const state = takeCookie(await call("/auth/oidc"));
  const params = mocks.authorize.mock.calls.at(-1)![1];
  mocks.grant.mockResolvedValueOnce({ claims: () => idToken(1000) });
  const result = await call("/auth/callback?code=a&state=" + params.state, { cookie: state });
  expect(result.status).toBe(303);
  expect(result.headers.get("set-cookie")).toContain("Max-Age=300");
});

it("never outlives the original absolute maximum age", async () => {
  await start({ sessionMaxAgeSeconds: 150 }, { requestOfflineAccess: true });
  timers();
  const { cookie } = await oidcLogin({ claims: () => idToken(100), refresh_token: "r1" });
  const { socket } = socketFor(cookie);
  mocks.refresh.mockResolvedValue({ claims: () => idToken(1000), expiresIn: () => 1000 });
  await sec(149);
  expect(socket.destroy).not.toHaveBeenCalled();
  await sec(1);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
});

it("stays capped at the ID token expiry without a refresh token or without the setting", async () => {
  for (const [oidc, grant] of [
    [{ requestOfflineAccess: true }, { claims: () => idToken(100) }],
    [{}, { claims: () => idToken(100), refresh_token: "r1" }],
  ] as const) {
    await start({ sessionMaxAgeSeconds: 600 }, oidc);
    timers();
    const { cookie, scope } = await oidcLogin(grant);
    expect(scope).toBe(oidc.requestOfflineAccess ? "openid offline_access" : "openid");
    const { socket } = socketFor(cookie);
    await sec(99);
    expect(socket.destroy).not.toHaveBeenCalled();
    await sec(1);
    expect(socket.destroy).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
    vi.useRealTimers();
  }
});

it.each([
  ["a provider failure", () => Promise.reject(new Error("denied"))],
  ["a different subject", () => Promise.resolve({ claims: () => idToken(100, "stranger") })],
  [
    "a different issuer",
    () =>
      Promise.resolve({ claims: () => ({ ...idToken(100), iss: "https://evil.example.test/" }) }),
  ],
  [
    "no ID token or expires_in",
    () => Promise.resolve({ claims: () => undefined, expiresIn: () => undefined }),
  ],
])("closes sockets after %s during refresh", async (_name, result) => {
  await start({ sessionMaxAgeSeconds: 600 }, { requestOfflineAccess: true });
  timers();
  const { cookie } = await oidcLogin({ claims: () => idToken(100), refresh_token: "r1" });
  const { socket } = socketFor(cookie);
  mocks.refresh.mockImplementationOnce(result);
  await sec(70);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
  expect(await alive(cookie)).toBe(false);
});

it("does not resurrect a session logged out while a refresh is in flight", async () => {
  await start({ sessionMaxAgeSeconds: 600 }, { requestOfflineAccess: true });
  timers();
  const { cookie } = await oidcLogin({ claims: () => idToken(100), refresh_token: "r1" });
  const { socket } = socketFor(cookie);
  let finish!: (value: unknown) => void;
  mocks.refresh.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await sec(70);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect((await call("/auth/logout", { cookie }, "")).status).toBe(303);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
  finish({ claims: () => idToken(100), refresh_token: "r2", expiresIn: () => 100 });
  await sec(1);
  expect(await alive(cookie)).toBe(false);
  await sec(300);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
});

it("derives a secure phone endpoint from the configured origin", () => {
  expect(createBrowserLogin(config).mobileUrl).toBe("wss://login.example.test");
});

it("uses explicit native config session age and preserves file fallback", async () => {
  await start({ sessionMaxAgeSeconds: 600 }, {}, { sessionMaxAgeSeconds: 3600 });
  expect((await ldapLogin()).headers.get("set-cookie")).toContain("Max-Age=3600");
  await start({ sessionMaxAgeSeconds: 600 }, {}, {});
  expect((await ldapLogin()).headers.get("set-cookie")).toContain("Max-Age=600");
});

it("allows explicit false to override private file offline access and unset to inherit it", async () => {
  await start(
    { sessionMaxAgeSeconds: 600 },
    { requestOfflineAccess: true },
    { requestOfflineAccess: false },
  );
  expect((await oidcLogin({ claims: () => idToken(100), refresh_token: "r1" })).scope).toBe(
    "openid",
  );
  await start({ sessionMaxAgeSeconds: 600 }, { requestOfflineAccess: true }, {});
  expect((await oidcLogin({ claims: () => idToken(100), refresh_token: "r1" })).scope).toBe(
    "openid offline_access",
  );
});

it("keeps native login and logout forms same-origin while redirects withhold referrers", async () => {
  for (const path of ["/auth/login", "/auth/logout"]) {
    expect((await call(path)).headers.get("referrer-policy")).toBe("same-origin");
  }
  expect((await ldapLogin()).headers.get("referrer-policy")).toBe("no-referrer");
  expect((await call("/auth/logout", { origin: "null" }, "")).status).toBe(403);
});
