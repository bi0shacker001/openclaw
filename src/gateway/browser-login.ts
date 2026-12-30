import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { z } from "zod";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import { readRequestBodyWithLimit } from "../infra/http-body.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";

// The reserved selector never accepts a user supplied in a header.
export const nativeLoginSelector = "x-openclaw-native-session";
const sessionCookie = "__Host-openclaw-session";
const stateCookie = "__Host-openclaw-state";
const identity = z.string().trim().min(1);
const settings = z
  .strictObject({
    origin: z.url().refine((s) => new URL(s).origin === s && s.startsWith("https://")),
    sessionMaxAgeSeconds: z.number().int().positive().optional(),
    oidc: z
      .strictObject({
        issuer: z.url().startsWith("https://"),
        clientId: identity,
        clientSecret: identity,
        subjects: z.record(identity, identity),
        requestOfflineAccess: z.boolean().optional(),
      })
      .optional(),
    ldap: z
      .strictObject({
        url: z.url().startsWith("ldaps://"),
        accounts: z.record(identity, z.strictObject({ dn: identity, user: identity })),
      })
      .optional(),
  })
  .refine((s) => s.ldap || s.oidc);

function cookie(req: IncomingMessage, name: string) {
  const values = req.headers.cookie
    ?.split(";")
    .map((v) => v.trim())
    .filter((v) => v.startsWith(name + "="));
  return values?.length === 1 ? (values[0]?.slice(name.length + 1) ?? "") : "";
}

function setCookie(name: string, value: string, seconds: number) {
  return name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds;
}

const token = () => randomBytes(32).toString("base64url");
const maxTimer = 2 ** 31 - 1;

function after(ms: number, run: () => void) {
  let handle: NodeJS.Timeout;
  let stopped = false;
  const step = (left: number) => {
    const wait = Math.min(left, maxTimer);
    handle = setTimeout(() => {
      if (stopped) {
        return;
      }
      if (left > wait) {
        step(left - wait);
      } else {
        run();
      }
    }, wait);
    handle.unref();
  };
  step(Math.max(0, ms));
  return () => {
    stopped = true;
    clearTimeout(handle);
  };
}

type Session = {
  user: string;
  until: number;
  deadline: number;
  sockets: Set<Socket>;
  cancel: Array<() => void>;
  refresh?: { token: string; sub: string; iss: string };
  refreshing?: boolean;
};

export function createBrowserLogin(input: unknown, policy?: GatewayAuthConfig["browserLogin"]) {
  const file = settings.parse(input);
  const config = {
    ...file,
    sessionMaxAgeSeconds: policy?.sessionMaxAgeSeconds ?? file.sessionMaxAgeSeconds,
    oidc: file.oidc && {
      ...file.oidc,
      requestOfflineAccess: policy?.requestOfflineAccess ?? file.oidc.requestOfflineAccess,
    },
  };
  const origin = new URL(config.origin);
  const callback = new URL("/auth/callback", origin);
  const pending = new Map<
    string,
    { state: string; nonce: string; verifier: string; until: number }
  >();
  const maxAgeMs = (config.sessionMaxAgeSeconds ?? 900) * 1000;
  const sessions = new Map<string, Session>();
  function revoke(id: string) {
    const session = sessions.get(id);
    sessions.delete(id);
    if (!session) {
      return;
    }
    for (const stop of session.cancel) {
      stop();
    }
    session.refresh = undefined;
    for (const socket of session.sockets) {
      socket.destroy();
    }
  }
  async function discover(oidc: NonNullable<typeof config.oidc>) {
    const client = await import("openid-client");
    const provider = await client.discovery(
      new URL(oidc.issuer),
      oidc.clientId,
      oidc.clientSecret,
      undefined,
      { timeout: 8 },
    );
    client.enableNonRepudiationChecks(provider);
    return { client, provider };
  }
  function arm(id: string, session: Session) {
    for (const stop of session.cancel) {
      stop();
    }
    const now = Date.now();
    session.cancel = [after(session.until - now, () => revoke(id))];
    if (session.refresh && session.until < session.deadline) {
      const left = session.until - now;
      const refreshAt = session.until - Math.min(30000, left / 2);
      session.cancel.push(after(refreshAt - now, () => void refresh(id)));
    }
  }
  async function refresh(id: string) {
    const session = sessions.get(id);
    const current = session?.refresh;
    if (!session || !current || !config.oidc || session.refreshing) {
      return;
    }
    if (Date.now() >= session.until) {
      revoke(id);
      return;
    }
    session.refreshing = true;
    try {
      const { client, provider } = await discover(config.oidc);
      const grant = await client.refreshTokenGrant(provider, current.token);
      if (sessions.get(id) !== session) {
        return;
      }
      if (Date.now() >= session.until) {
        revoke(id);
        return;
      }
      const claims = grant.claims();
      let seconds: number | undefined;
      if (claims) {
        if (claims.sub !== current.sub || claims.iss !== current.iss) {
          throw new Error("mismatch");
        }
        seconds = Math.floor(claims.exp - Date.now() / 1000);
      } else {
        seconds = grant.expiresIn();
      }
      if (seconds === undefined || !Number.isFinite(seconds) || seconds < 1) {
        throw new Error("Refresh refused");
      }
      if (typeof grant.refresh_token === "string" && grant.refresh_token) {
        current.token = grant.refresh_token;
      }
      session.until = Math.min(session.deadline, Date.now() + seconds * 1000);
      arm(id, session);
    } catch {
      if (sessions.get(id) === session) {
        revoke(id);
      }
    } finally {
      session.refreshing = false;
    }
  }
  function validHost(req: IncomingMessage) {
    return req.headers.host === origin.host && req.headers["x-forwarded-proto"] === "https";
  }
  function user(req: IncomingMessage) {
    if (!validHost(req) || req.headers[nativeLoginSelector] !== undefined) {
      return;
    }
    const ws = req.headers.upgrade?.toLowerCase() === "websocket";
    if (req.headers.origin !== undefined && req.headers.origin !== origin.origin) {
      return;
    }
    if (
      (ws || !["GET", "HEAD"].includes(req.method ?? "")) &&
      req.headers.origin !== origin.origin
    ) {
      return;
    }
    if (
      (ws || req.headers["sec-fetch-mode"] !== "navigate") &&
      req.headers["sec-fetch-site"] &&
      !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"]))
    ) {
      return;
    }
    const id = cookie(req, sessionCookie);
    const session = sessions.get(id);
    if (!session || session.until <= Date.now()) {
      return;
    }
    if (ws && !session.sockets.has(req.socket)) {
      session.sockets.add(req.socket);
      req.socket.once("close", () => session.sockets.delete(req.socket));
    }
    return session.user;
  }
  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    ip: string,
    limiter?: AuthRateLimiter,
  ) {
    if (
      path !== "/" &&
      !["/auth/login", "/auth/oidc", "/auth/callback", "/auth/ldap", "/auth/logout"].includes(path)
    ) {
      return false;
    }
    if (path === "/" && (req.method !== "GET" || user(req))) {
      return false;
    }
    const end = (code: number, text = "") => {
      res.writeHead(code);
      res.end(text);
      return true;
    };
    const redirect = (url: string) => {
      res.setHeader("Location", url);
      return end(303);
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!validHost(req) || req.headers[nativeLoginSelector] !== undefined) {
      return end(403);
    }
    if (
      req.method === "GET" &&
      (path === "/" || path === "/auth/login" || path === "/auth/logout")
    ) {
      // Browsers send Origin: null for form POSTs initiated by no-referrer documents.
      // Same-origin preserves the POST origin and still withholds referrers from other sites.
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      const oidc = config.oidc ? '<a href="/auth/oidc">Sign in with OpenID Connect</a>' : "";
      const ldap = config.ldap
        ? '<form action="/auth/ldap" method="post"><p><label>Directory username <input autocomplete="username" name="login" required></label></p><p><label>Password <input autocomplete="current-password" type="password" name="password" required></label></p><button>Sign in with LDAP</button></form>'
        : "";
      const body =
        path === "/auth/logout"
          ? '<form method="post" action="/auth/logout"><button>Sign out</button></form>'
          : oidc + ldap;
      return end(
        200,
        '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenClaw</title><h1>OpenClaw</h1>' +
          body +
          "</html>",
      );
    }
    if (req.method === "POST" && req.headers.origin !== origin.origin) {
      return end(403);
    }
    if (path === "/auth/logout" && req.method === "POST") {
      revoke(cookie(req, sessionCookie));
      res.setHeader("Set-Cookie", setCookie(sessionCookie, "", 0));
      return redirect("/");
    }
    if (!limiter?.check(ip, "native-login").allowed) {
      return end(429);
    }
    const finish = (
      principal: string | undefined,
      seconds = maxAgeMs / 1000,
      refreshCredential?: Session["refresh"],
    ) => {
      if (!principal || !Number.isFinite(seconds) || seconds < 1 || sessions.size >= 1024) {
        throw new Error("Login refused");
      }
      revoke(cookie(req, sessionCookie));
      const id = token();
      const now = Date.now();
      const session: Session = {
        user: principal,
        until: now + Math.min(seconds * 1000, maxAgeMs),
        deadline: now + maxAgeMs,
        sockets: new Set(),
        cancel: [],
        refresh: refreshCredential,
      };
      sessions.set(id, session);
      arm(id, session);
      res.setHeader("Set-Cookie", [
        setCookie(
          sessionCookie,
          id,
          Math.floor((refreshCredential ? maxAgeMs : session.until - now) / 1000),
        ),
        setCookie(stateCookie, "", 0),
      ]);
      limiter.reset(ip, "native-login");
      return redirect("/");
    };
    try {
      if (config.ldap && path === "/auth/ldap" && req.method === "POST") {
        if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
          return end(415);
        }
        const form = new URLSearchParams(
          await readRequestBodyWithLimit(req, { maxBytes: 4096, timeoutMs: 5000 }),
        );
        const name = form.get("login") ?? "";
        const password = form.get("password");
        const accounts = config.ldap.accounts;
        const account = Object.hasOwn(accounts, name) ? accounts[name] : undefined;
        if (!account || !password || password.includes("\0")) {
          throw new Error("Login refused");
        }
        const { Client } = await import("ldapts");
        const client = new Client({
          url: config.ldap.url,
          timeout: 5000,
          connectTimeout: 5000,
          tlsOptions: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
        });
        try {
          await client.bind(account.dn, password);
        } finally {
          await client.unbind();
        }
        return finish(account.user);
      }
      if (
        !config.oidc ||
        req.method !== "GET" ||
        !["/auth/oidc", "/auth/callback"].includes(path)
      ) {
        return end(404);
      }
      const oidc = config.oidc;
      const id = cookie(req, stateCookie);
      const flow = pending.get(id);
      pending.delete(id);
      if (path === "/auth/callback" && (!flow || flow.until <= Date.now())) {
        return end(403);
      }
      const { client, provider } = await discover(oidc);
      if (path === "/auth/oidc") {
        if (pending.size >= 256) {
          return end(503);
        }
        const state = token(),
          nonce = token(),
          verifier = client.randomPKCECodeVerifier(),
          key = token();
        const url = client.buildAuthorizationUrl(provider, {
          redirect_uri: callback.href,
          scope: oidc.requestOfflineAccess ? "openid offline_access" : "openid",
          state,
          nonce,
          code_challenge: await client.calculatePKCECodeChallenge(verifier),
          code_challenge_method: "S256",
        });
        pending.set(key, { state, nonce, verifier, until: Date.now() + 300000 });
        setTimeout(() => pending.delete(key), 300000).unref();
        res.setHeader("Set-Cookie", setCookie(stateCookie, key, 300));
        return redirect(url.href);
      }
      if (!flow) {
        return end(403);
      }
      const url = new URL(req.url ?? "", origin);
      if (url.origin !== origin.origin || url.pathname !== callback.pathname) {
        return end(403);
      }
      const result = await client.authorizationCodeGrant(provider, url, {
        pkceCodeVerifier: flow.verifier,
        expectedNonce: flow.nonce,
        expectedState: flow.state,
        idTokenExpected: true,
      });
      const claims = result.claims();
      if (!claims || !claims.sub || !Object.hasOwn(oidc.subjects, claims.sub)) {
        throw new Error("Login refused");
      }
      const refreshToken = result.refresh_token;
      return finish(
        oidc.subjects[claims.sub],
        Math.floor(claims.exp - Date.now() / 1000),
        oidc.requestOfflineAccess && typeof refreshToken === "string" && refreshToken && claims.iss
          ? { token: refreshToken, sub: claims.sub, iss: claims.iss }
          : undefined,
      );
    } catch {
      limiter.recordFailure(ip, "native-login");
      return end(401, "Sign-in failed. Return to /auth/login to retry.");
    }
  }
  return { handle, user, mobileUrl: "wss://" + origin.host };
}

let instance: ReturnType<typeof createBrowserLogin> | undefined;
export function browserLogin() {
  const file = process.env.OPENCLAW_BROWSER_LOGIN_FILE;
  if (!file) {
    return;
  }
  try {
    if (instance) {
      return instance;
    }
    const st = statSync(file);
    if (!st.isFile() || (process.platform !== "win32" && (st.mode & 0o077) !== 0)) {
      return;
    }
    return (instance ??= createBrowserLogin(
      JSON.parse(readFileSync(file, "utf8")),
      getRuntimeConfigSnapshot()?.gateway?.auth?.browserLogin,
    ));
  } catch {
    return undefined;
  }
}
