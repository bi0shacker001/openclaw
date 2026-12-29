import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { createBrowserLogin, nativeLoginSelector } from "./browser-login.js";

const mocks = vi.hoisted(() => ({ bind: vi.fn(), grant: vi.fn(), authorize: vi.fn() }));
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
const limit = { check: vi.fn(() => ({ allowed: true })), reset: vi.fn(), recordFailure: vi.fn() };
const headers = { "x-forwarded-proto": "https", origin };
beforeEach(async () => {
  vi.clearAllMocks();
  const login = createBrowserLogin(config);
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
    )
      res.end(login.user(req) ?? "anonymous");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterEach(() => {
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
  const start = await call("/auth/oidc");
  const state = takeCookie(start);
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

it("derives a secure phone endpoint from the configured origin", () => {
  expect(createBrowserLogin(config).mobileUrl).toBe("wss://login.example.test");
});
