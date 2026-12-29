import { betterAuth } from "better-auth";
import { APP_CSS, APP_JS, appPage } from "../../control-plane/src/page";
import {
  NATIVE_CLIENT_ID as client, NATIVE_REDIRECT_URI as callback, randomOpaque,
  validPkceChallenge, validPkceVerifier, validState,
} from "../../control-plane/src/security";
import { plugins } from "./plugins";
import { body, bounded, digest, fail, identify, json, type Env } from "./common";
import { panel, panelCSS, panelJS, workspaces } from "./workspaces";
export { Account } from "./account";

function auth(env: Env) {
  return betterAuth({
    appName: "zmux", baseURL: env.ZMUX_CLOUD_ORIGIN, secret: env.BETTER_AUTH_SECRET,
    database: env.DB, plugins: plugins(), telemetry: { enabled: false },
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128 },
    rateLimit: { enabled: true, storage: "database", window: 60, max: 120 },
    advanced: { useSecureCookies: env.ZMUX_CLOUD_ORIGIN.startsWith("https:"),
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
  });
}

function redirect(url: URL) {
  return new Response(null, { status: 302, headers: { location: url.href, "cache-control": "no-store",
    "referrer-policy": "no-referrer" } });
}

async function authorize(req: Request, env: Env, url: URL) {
  const q = url.searchParams;
  const state = q.get("state") ?? "";
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("client_id") !== client || q.get("redirect_uri") !== callback ||
      q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" ||
      !validState(state) || !validPkceChallenge(challenge)) fail(400, "invalid_authorization_request");
  const session = await auth(env).api.getSession({ headers: req.headers });
  if (!session) {
    const login = new URL("/", url);
    login.searchParams.set("return_to", url.pathname + url.search);
    return redirect(login);
  }
  const code = randomOpaque();
  await env.DB.prepare("INSERT INTO native_grant(id,owner,sid,code,challenge,expires) VALUES(?,?,?,?,?,unixepoch()+120)")
    .bind(crypto.randomUUID(), session.user.id, session.session.id, digest(code), challenge).run();
  const target = new URL(callback);
  target.searchParams.set("state", state);
  target.searchParams.set("code", code);
  return redirect(target);
}

async function exchange(req: Request, db: D1Database) {
  const b = await body(req);
  if (b.client_id !== client || b.redirect_uri !== callback || b.grant_type !== "authorization_code" ||
      typeof b.code !== "string" || typeof b.code_verifier !== "string" || !validPkceVerifier(b.code_verifier))
    fail(400, "invalid_grant");
  const token = randomOpaque();
  const ttl = 2592000;
  const row = await db.prepare(`UPDATE native_grant SET token=?,code=NULL,challenge=NULL,expires=unixepoch()+?
    WHERE code=? AND challenge=? AND expires>unixepoch()
    AND EXISTS(SELECT 1 FROM session WHERE id=native_grant.sid AND userId=native_grant.owner
      AND unixepoch(expiresAt)>unixepoch()) RETURNING id`)
    .bind(digest(token), ttl, digest(b.code), digest(b.code_verifier)).first();
  if (!row) fail(400, "invalid_grant");
  return json({ access_token: token, token_type: "Bearer", expires_in: ttl });
}

async function route(req: Request, env: Env) {
  const url = new URL(req.url);
  const path = url.pathname;
  const get = req.method === "GET";
  const post = req.method === "POST";
  if (get && path === "/health") return json({ status: "ok" });
  if (url.origin !== env.ZMUX_CLOUD_ORIGIN || (url.protocol !== "https:" && url.hostname !== "127.0.0.1") ||
      !env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) fail(503, "unconfigured");
  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin) fail(403, "origin_denied");
  if (get && ["/", "/app.js", "/app.css"].includes(path)) {
    const [type, content] = path === "/" ? ["text/html", appPage().replace('<section class="security"', panel + '<section class="security"')] :
      path === "/app.js" ? ["text/javascript", APP_JS + "\n" + panelJS] : ["text/css", APP_CSS + panelCSS];
    return new Response(content, { headers: {
      "Content-Type": type + "; charset=utf-8", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    } });
  }
  if (path.startsWith("/api/auth/")) {
    if (!get && !post) fail(405, "method_not_allowed");
    return auth(env).handler(post ? new Request(req, { body: await bounded(req, 16384) }) : req);
  }
  if (get && ["/ready", "/v1/config"].includes(path)) {
    await env.DB.prepare(`SELECT g.id,s.expiresAt,u.twoFactorEnabled,m.role,w.machine,t.verified,r.key
      FROM native_grant g,session s,user u,member m,workspace w,twoFactor t,rateLimit r LIMIT 0`).all();
    if (path === "/ready") {
      const probe = await env.ACCOUNTS.getByName("system:readiness").fetch("https://account.internal/ready");
      if (!probe.ok) fail(503, "relay_unavailable");
    }
    const capabilities = { identity: true, organizations: true, devices: true, stable_device_identity: true,
      terminal_relay: true, vm: false, email: false };
    if (path === "/ready") return json({ status: "ready", capabilities: Object.fromEntries(
      Object.entries(capabilities).map(([key, on]) => [key, on ? "ready" : "unavailable"])) });
    return json({ name: "zmux", cloud_origin: url.origin, capabilities, native_oauth: {
      client_id: client, redirect_uri: callback, authorization_endpoint: url.origin + "/v1/native/authorize",
      token_endpoint: url.origin + "/v1/native/token", code_challenge_methods_supported: ["S256"],
    } });
  }
  if (get && path === "/v1/native/authorize") return authorize(req, env, url);
  if (post && path === "/v1/native/token") return exchange(req, env.DB);
  if (!path.startsWith("/v1/")) fail(404, "not_found");
  if (path === "/v1/workspaces" || path.startsWith("/v1/workspaces/")) {
    if (req.headers.has("authorization"))
      return workspaces(req, env.DB, (await identify(env.DB, req)).owner, path);
    if (!get && origin !== url.origin) fail(403, "origin_denied");
    const session = await auth(env).api.getSession({ headers: req.headers });
    if (!session) fail(401, "sign_in_required");
    return workspaces(req, env.DB, session.user.id, path);
  }
  const { id, owner, name, email } = await identify(env.DB, req);
  if (get && path === "/v1/me") {
    const { results } = await env.DB.prepare(`SELECT o.id,o.name,o.slug,m.role FROM member m
      JOIN organization o ON o.id=m.organizationId WHERE m.userId=?`).bind(owner).all();
    return json({ user: { id: owner, name, email }, organizations: results });
  }
  if (post && path === "/v1/native/revoke") {
    await env.DB.prepare("DELETE FROM native_grant WHERE id=? AND owner=?").bind(id, owner).run();
  }
  const headers = new Headers(req.headers);
  headers.set("x-owner", owner);
  headers.set("x-grant", id);
  headers.delete("authorization");
  headers.delete("cookie");
  return env.ACCOUNTS.getByName(owner).fetch(new Request(req, { headers }));
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); }
    catch (e) { return e instanceof Response ? e : json({ status: "unavailable" }, 503); }
  },
  async scheduled(_event, env) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM native_grant WHERE id IN (SELECT id FROM native_grant WHERE expires<=unixepoch() LIMIT 1000)"),
      env.DB.prepare("DELETE FROM rateLimit WHERE lastRequest < (unixepoch()-86400)*1000"),
    ]);
  },
} satisfies ExportedHandler<Env>;
