import { createMcpHandler } from "agents/mcp/server";
import { DurableObject } from "cloudflare:workers";

import manifest from "../package.json";
import { AccountService } from "./accounts";
import { LABEL_PATTERN, verify } from "./auth";
import { bodyProblem } from "./guard";
import * as kaApi from "./kaApi";
import * as kleinanzeigen from "./kleinanzeigen";
import { buildServer, type Env, type Sessions } from "./server";
import { lookupLabel, TOKEN_PATTERN } from "./setup";
import { clientKey, FailedAuthThrottle } from "./throttle";
import * as wggesucht from "./wggesucht";

const ROUTE = "/mcp";
const ACCOUNT_PREFIX = "/account/";
const OWNER_HEADER = "X-Flatsearch-Owner";
const MAX_BODY_BYTES = 256 * 1024;
const SETUP_MAX_BODY_BYTES = 384 * 1024;
const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Strict-Transport-Security": "max-age=31536000",
  "Cross-Origin-Resource-Policy": "same-origin",
};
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

async function boundedBody(request: Request, limit = MAX_BODY_BYTES): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

export class FlatsearchSession extends DurableObject<Env> {
  private readonly sessions: Sessions = {
    kleinanzeigen: kleinanzeigen.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    wggesucht: wggesucht.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    kleinanzeigenApi: kaApi.session({}, this.env.KA_APP_VERSION),
  };

  private accounts(owner: string): AccountService {
    return new AccountService({
      storage: this.ctx.storage, label: owner, secret: this.env.ACCOUNT_ENC_KEY, baseUrl: this.env.PUBLIC_BASE_URL,
      kaVersion: this.env.KA_APP_VERSION,
      index: {
        get: (key) => this.env.CACHE.get(key),
        put: (key, value, options) => this.env.CACHE.put(key, value, options),
        delete: (key) => this.env.CACHE.delete(key),
      },
    });
  }

  private async armKeepAlive(owner: string): Promise<void> {
    if ((await this.ctx.storage.get(OWNER_KEY)) !== owner) await this.ctx.storage.put(OWNER_KEY, owner);
    const stored = await this.ctx.storage.list({ prefix: "vault:", limit: 1 });
    if (stored.size && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  override async alarm(): Promise<void> {
    const owner = await this.ctx.storage.get<string>(OWNER_KEY);
    if (!owner || !LABEL_PATTERN.test(owner)) return;
    const results = await this.accounts(owner).keepAlive();
    console.log(`keepalive key=${owner} ${Object.entries(results).map(([site, result]) => `${site}=${result}`).join(" ") || "no sessions"}`);
    if (Object.values(results).some((result) => result !== "ended")) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const owner = request.headers.get(OWNER_HEADER) ?? "";
      if (!LABEL_PATTERN.test(owner)) return reply(500, "internal error");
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

async function setupRoute(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return reply(405, "method not allowed", { Allow: "GET, POST" });
  const token = url.pathname.slice(ACCOUNT_PREFIX.length);
  const label = TOKEN_PATTERN.test(token) ? await lookupLabel({
    get: (key) => env.CACHE.get(key), put: async () => undefined, delete: async () => undefined,
  }, token) : null;
  if (label === null || !LABEL_PATTERN.test(label)) return reply(404, "not found");
  const headers = new Headers({ [OWNER_HEADER]: label });
  const type = request.headers.get("Content-Type");
  if (type) headers.set("Content-Type", type);
  const origin = request.headers.get("Origin");
  if (origin) headers.set("Origin", origin);
  const body = request.method === "POST" ? await boundedBody(request, SETUP_MAX_BODY_BYTES) : undefined;
  if (body === null) return reply(413, "request body too large");
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  return session.fetch(new Request(request.url, { method: request.method, headers, body }));
}

export async function handle(request: Request, env: Env, guard: FailedAuthThrottle = throttle): Promise<Response> {
  const url = new URL(request.url);
  const allowedHosts = csv(env.ALLOWED_HOSTS);
  if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return reply(421, "invalid host");
  if (url.protocol !== "https:" && !LOCAL_HOSTS.includes(url.hostname)) return reply(400, "https required");
  if (url.pathname.startsWith(ACCOUNT_PREFIX)) return setupRoute(request, env, url);
  const origin = request.headers.get("Origin");
  if (origin !== null && !csv(env.ALLOWED_ORIGINS).includes(origin.toLowerCase())) return reply(403, "invalid origin");
  if (url.pathname !== ROUTE) return reply(404, "not found");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return reply(413, "request body too large");
  const client = clientKey(request.headers.get("CF-Connecting-IP"));
  const wait = guard.retryAfter(client);
  if (wait) return reply(429, "too many failed attempts", { "Retry-After": String(wait) });
  const label = await verify(env.DB, request.headers.get("Authorization"));
  if (label === null) {
    if (await guard.fail(client, env.AUTH_FAILURES)) console.warn(`blocked ${client} after repeated failed authentication`);
    return reply(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="flatsearch"' });
  }
  if (request.method !== "POST") return reply(405, "method not allowed", { Allow: "POST" });
  const body = await boundedBody(request);
  if (body === null) return reply(413, "request body too large");
  const problem = bodyProblem(body);
  if (problem) return reply(400, problem);
  console.log(`key=${label} ${request.method} ${url.pathname}`);
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set(OWNER_HEADER, label);
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  const response = await session.fetch(new Request(request.url, { method: "POST", headers, body }));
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
