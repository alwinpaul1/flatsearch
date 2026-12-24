import { createMcpHandler } from "agents/mcp/server";
import { DurableObject } from "cloudflare:workers";

import manifest from "../package.json";
import { AccountService, type LoginRedeemed, type LoginResult } from "./accounts";
import { LABEL_PATTERN, labelActive, verify } from "./auth";
import { bodyProblem, boundedBody, SECURITY_HEADERS } from "./guard";
import { accessToken, authorize, AUTHORIZE_PATH, FINISH_PREFIX, isResourcePath, join, JOIN_PREFIX, MAX_OAUTH_BODY_BYTES, oauthRoute, resourceMetadataUrl, verifyAccess, type OAuthContext } from "./oauth";
import * as immoscout from "./immoscout";
import * as kaApi from "./kaApi";
import * as kleinanzeigen from "./kleinanzeigen";
import { BROKER_LABEL, BROKER_PREFIX, MAX_BROKER_BODY_BYTES, REDEEM_PATH, RESULT_PATH, ticketLabel, verifiedBrokerMessage, type AppCallback } from "./loginTicket";
import { buildServer, type Env, type Sessions } from "./server";
import { AUTH_FAILED_HEADER, DONE_PATH, donePage, hashToken, lookupLabel, TOKEN_PATTERN, type LoginSite } from "./setup";
import { clientKey, FailedAuthThrottle } from "./throttle";
import { d1LinkIndex } from "./linkIndex";
import * as wggesucht from "./wggesucht";

const ROUTE = "/mcp";
const ACCOUNT_PREFIX = "/account/";
const OWNER_HEADER = "X-Flatsearch-Owner";
const MCP_MAX_BODY_BYTES = 1536 * 1024;
const SETUP_MAX_BODY_BYTES = 384 * 1024;
const FORWARDED_HEADERS = ["Content-Type", "Accept", "Mcp-Session-Id", "Mcp-Protocol-Version", "Mcp-Method", "Mcp-Name", "Last-Event-ID"];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const throttle = new FailedAuthThrottle();
const KEEPALIVE_MS = 30 * 60 * 1000;
const OWNER_KEY = "keepalive-owner";

const csv = (value: string | undefined): string[] => (value ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);

function reply(status: number, message: string, extra: Record<string, string> = {}): Response {
  return Response.json({ error: message }, {
    status, headers: { ...SECURITY_HEADERS, ...extra },
  });
}

const failure = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error");

export class FlatsearchSession extends DurableObject<Env> {
  private readonly sessions: Sessions = {
    kleinanzeigen: kleinanzeigen.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    wggesucht: wggesucht.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    immoscout: immoscout.session(),
    kleinanzeigenApi: kaApi.session({}, this.env.KA_APP_VERSION),
  };

  private accounts(owner: string): AccountService {
    return new AccountService({
      storage: this.ctx.storage, label: owner, secret: this.env.ACCOUNT_ENC_KEY, baseUrl: this.env.PUBLIC_BASE_URL,
      loginBrowserUrl: this.env.LOGIN_BROKER_HMAC ? this.env.LOGIN_BROWSER_URL : undefined,
      kaVersion: this.env.KA_APP_VERSION,
      index: d1LinkIndex(this.env.DB),
    });
  }

  private async ownedBy(owner: string): Promise<boolean> {
    if (!LABEL_PATTERN.test(owner)) return false;
    const stored = await this.ctx.storage.get<string>(OWNER_KEY);
    if (stored === owner) return true;
    if (stored === undefined) {
      await this.ctx.storage.put(OWNER_KEY, owner);
      return true;
    }
    console.error("session refused a request for another key label");
    return false;
  }

  private async armKeepAlive(owner: string): Promise<void> {
    if ((await this.ctx.storage.get(OWNER_KEY)) !== owner) await this.ctx.storage.put(OWNER_KEY, owner);
    const stored = await this.ctx.storage.list({ prefix: "vault:", limit: 1 });
    if (stored.size && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  override async alarm(): Promise<void> {
    const owner = await this.ctx.storage.get<string>(OWNER_KEY);
    if (!owner || !LABEL_PATTERN.test(owner)) return;
    if (!(await labelActive(this.env.DB, owner))) {
      console.log(`keepalive key=${owner} stopped: no active key`);
      return;
    }
    const results = await this.accounts(owner).keepAlive();
    console.log(`keepalive key=${owner} ${Object.entries(results).map(([site, result]) => `${site}=${result}`).join(" ") || "no sessions"}`);
    if (Object.values(results).some((result) => result !== "ended")) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  async onboarding(owner: string): Promise<string | null> {
    if (!(await this.ownedBy(owner))) return null;
    return this.accounts(owner).onboarding();
  }

  async loginRedeem(owner: string, ticketHash: string): Promise<LoginRedeemed | null> {
    if (!(await this.ownedBy(owner))) return null;
    return this.accounts(owner).redeemLogin(ticketHash);
  }

  async loginResult(owner: string, ticketHash: string, site: LoginSite, cookies: unknown[], userAgent: unknown, app?: AppCallback): Promise<LoginResult | null> {
    if (!(await this.ownedBy(owner))) return null;
    const result = await this.accounts(owner).completeLogin(ticketHash, site, cookies, userAgent, app);
    if (result?.ok) await this.armKeepAlive(owner);
    return result;
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const owner = request.headers.get(OWNER_HEADER) ?? "";
      if (!(await this.ownedBy(owner))) return reply(500, "internal error");
      const path = new URL(request.url).pathname;
      if (path.startsWith(ACCOUNT_PREFIX)) {
        const page = await this.accounts(owner).setupPage(request, path.slice(ACCOUNT_PREFIX.length));
        await this.armKeepAlive(owner);
        return page;
      }
      this.ctx.waitUntil(this.armKeepAlive(owner).catch(() => undefined));
      const handler = createMcpHandler(() => buildServer(this.env, owner, manifest.version, this.sessions, this.accounts(owner)), {
        route: ROUTE, corsOptions: false, allowedOriginHostnames: "*",
        onerror: (error) => console.error(`mcp error: ${failure(error)}`),
      });
      return await handler(request, this.env, this.ctx as unknown as ExecutionContext);
    } catch (error) {
      console.error(`session failed: ${failure(error)}`);
      return reply(500, "internal error");
    }
  }
}

async function setupRoute(request: Request, env: Env, url: URL, guard: FailedAuthThrottle): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return reply(405, "method not allowed", { Allow: "GET, POST" });
  const client = clientKey(request.headers.get("CF-Connecting-IP"));
  const wait = request.method === "POST" ? guard.retryAfter(client) : 0;
  if (wait) return reply(429, "too many failed attempts", { "Retry-After": String(wait) });
  if (url.pathname === DONE_PATH) return request.method === "GET" ? donePage() : reply(405, "method not allowed", { Allow: "GET" });
  const token = url.pathname.slice(ACCOUNT_PREFIX.length);
  const label = TOKEN_PATTERN.test(token) ? await lookupLabel(d1LinkIndex(env.DB), token) : null;
  if (label === null || !LABEL_PATTERN.test(label) || !(await labelActive(env.DB, label))) return reply(404, "not found");
  const headers = new Headers({ [OWNER_HEADER]: label });
  const type = request.headers.get("Content-Type");
  if (type) headers.set("Content-Type", type);
  const origin = request.headers.get("Origin");
  if (origin) headers.set("Origin", origin);
  const body = request.method === "POST" ? await boundedBody(request, SETUP_MAX_BODY_BYTES) : undefined;
  if (body === null) return reply(413, "request body too large");
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  const response = await session.fetch(new Request(request.url, { method: request.method, headers, body, redirect: "manual" }));
  if (!response.headers.has(AUTH_FAILED_HEADER)) return response;
  if (await guard.fail(client, env.AUTH_FAILURES)) console.warn(`blocked ${client} after repeated failed sign-ins`);
  const answer = new Headers(response.headers);
  answer.delete(AUTH_FAILED_HEADER);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: answer });
}

type LoginSession = Pick<FlatsearchSession, "loginRedeem" | "loginResult">;

async function brokerRoute(request: Request, env: Env, url: URL, guard: FailedAuthThrottle): Promise<Response> {
  if (url.pathname !== REDEEM_PATH && url.pathname !== RESULT_PATH) return reply(404, "not found");
  if (request.method !== "POST") return reply(405, "method not allowed", { Allow: "POST" });
  const client = clientKey(request.headers.get("CF-Connecting-IP"));
  const wait = guard.retryAfter(client);
  if (wait) return reply(429, "too many failed attempts", { "Retry-After": String(wait) });
  const refuse = async (status: number, message: string): Promise<Response> => {
    if (await guard.fail(client, env.AUTH_FAILURES)) console.warn(`blocked ${client} after repeated failed broker calls`);
    return reply(status, message);
  };
  if ((await verify(env.DB, request.headers.get("Authorization"))) !== BROKER_LABEL) return refuse(401, "unauthorized");
  const body = await boundedBody(request, MAX_BROKER_BODY_BYTES);
  if (body === null) return reply(413, "request body too large");
  const message = await verifiedBrokerMessage(env.LOGIN_BROKER_HMAC, request.headers, body, Date.now());
  if (!message) return refuse(401, "unauthorized");
  const hash = await hashToken(message.ticket);
  const label = await ticketLabel(d1LinkIndex(env.DB), hash);
  if (label === null || !LABEL_PATTERN.test(label) || label === BROKER_LABEL || !(await labelActive(env.DB, label))) return reply(404, "unknown ticket");
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label)) as unknown as LoginSession;
  if (url.pathname === REDEEM_PATH) {
    if (message.site !== null) return reply(400, "unexpected site");
    const redeemed = await session.loginRedeem(label, hash);
    if (!redeemed) return reply(404, "unknown ticket");
    return Response.json({ ok: true, ...redeemed }, { headers: SECURITY_HEADERS });
  }
  if (!message.cookies || message.site === null) return reply(400, "site or cookies missing");
  const result = await (message.app
    ? session.loginResult(label, hash, message.site, message.cookies, message.user_agent, message.app)
    : session.loginResult(label, hash, message.site, message.cookies, message.user_agent));
  if (!result) return reply(404, "unknown ticket");
  const firstContact = result.first_contact === undefined ? "" : ` first_contact=${result.first_contact ? "yes" : "no"}`;
  console.log(`key=${label} browser sign-in site=${message.site} ${result.ok ? "stored" : `rejected reason=${result.message ?? "none"}`}${firstContact}`);
  return Response.json(result, { status: result.ok ? 200 : 422, headers: SECURITY_HEADERS });
}

export async function handle(request: Request, env: Env, guard: FailedAuthThrottle = throttle): Promise<Response> {
  const url = new URL(request.url);
  const allowedHosts = csv(env.ALLOWED_HOSTS);
  if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return reply(421, "invalid host");
  if (url.protocol !== "https:" && !LOCAL_HOSTS.includes(url.hostname)) return reply(400, "https required");
  if (url.pathname.startsWith(ACCOUNT_PREFIX)) return setupRoute(request, env, url, guard);
  if (url.pathname.startsWith(BROKER_PREFIX)) return brokerRoute(request, env, url, guard);
  const client = clientKey(request.headers.get("CF-Connecting-IP"));
  const oauth: OAuthContext = {
    env, origin: url.origin, client, guard, now: Date.now,
    readBody: async (incoming) => {
      const bytes = await boundedBody(incoming, MAX_OAUTH_BODY_BYTES);
      return bytes === null ? null : new TextDecoder().decode(bytes);
    },
    onboard: async (label) => {
      try {
        const session = env.SESSIONS.get(env.SESSIONS.idFromName(label)) as unknown as Pick<FlatsearchSession, "onboarding">;
        const first = await session.onboarding(label);
        return first !== null && first.startsWith(ACCOUNT_PREFIX) ? first : null;
      } catch (error) {
        console.error(`onboarding failed: ${failure(error)}`);
        return null;
      }
    },
  };
  if (url.pathname === AUTHORIZE_PATH || url.pathname.startsWith(FINISH_PREFIX)) return authorize(request, url, oauth);
  if (url.pathname.startsWith(JOIN_PREFIX)) return join(request, url, oauth);
  const origin = request.headers.get("Origin");
  if (origin !== null && !csv(env.ALLOWED_ORIGINS).includes(origin.toLowerCase())) return reply(403, "invalid origin");
  const answered = await oauthRoute(request, url, oauth);
  if (answered) return answered;
  if (!isResourcePath(url.pathname)) return reply(404, "not found");
  if (Number(request.headers.get("Content-Length") ?? 0) > MCP_MAX_BODY_BYTES) return reply(413, "request body too large");
  const wait = guard.retryAfter(client);
  if (wait) return reply(429, "too many failed attempts", { "Retry-After": String(wait) });
  const authorization = request.headers.get("Authorization");
  const label = await verify(env.DB, authorization) ?? await verifyAccess(env, authorization);
  if (label === null) {
    if (await guard.fail(client, env.AUTH_FAILURES)) console.warn(`blocked ${client} after repeated failed authentication`);
    const challenge = `Bearer realm="flatsearch"${accessToken(authorization) ? ', error="invalid_token"' : ""}, resource_metadata="${resourceMetadataUrl(url.origin, url.pathname)}"`;
    return reply(401, "unauthorized", { "WWW-Authenticate": challenge });
  }
  if (label === BROKER_LABEL) return reply(403, "this key cannot call tools");
  if (request.method !== "POST") return reply(405, "method not allowed", { Allow: "POST" });
  const body = await boundedBody(request, MCP_MAX_BODY_BYTES);
  if (body === null) return reply(413, "request body too large");
  const problem = bodyProblem(body);
  if (problem) return reply(400, problem);
  console.log(`key=${label} ${request.method} ${ROUTE}`);
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set(OWNER_HEADER, label);
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  const response = await session.fetch(new Request(`${url.origin}${ROUTE}`, { method: "POST", headers, body }));
  const answer = new Headers(response.headers);
  for (const name of [...answer.keys()]) if (name.toLowerCase().startsWith("access-control-")) answer.delete(name);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) answer.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: answer });
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error(`request failed: ${failure(error)}`);
      return reply(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;
