import { createMcpHandler } from "agents/mcp/server";
import { DurableObject } from "cloudflare:workers";

import manifest from "../package.json";
import { LABEL_PATTERN, verify } from "./auth";
import * as kleinanzeigen from "./kleinanzeigen";
import { buildServer, type Env, type Sessions } from "./server";
import * as wggesucht from "./wggesucht";

const ROUTE = "/mcp";
const OWNER_HEADER = "X-Flatsearch-Owner";
const MAX_BODY_BYTES = 256 * 1024;

const csv = (value: string | undefined): string[] => (value ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);

function reply(status: number, message: string, extra: Record<string, string> = {}): Response {
  return Response.json({ error: message }, {
    status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra },
  });
}

const failure = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error");

async function boundedBody(request: Request): Promise<ArrayBuffer | null> {
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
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
  return body.buffer;
}

export class FlatsearchSession extends DurableObject<Env> {
  private readonly sessions: Sessions = {
    kleinanzeigen: kleinanzeigen.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    wggesucht: wggesucht.session({ userAgent: this.env.BROWSER_USER_AGENT }),
  };

  override async fetch(request: Request): Promise<Response> {
    try {
      const owner = request.headers.get(OWNER_HEADER) ?? "";
      if (!LABEL_PATTERN.test(owner)) return reply(500, "internal error");
      const handler = createMcpHandler(() => buildServer(this.env, owner, manifest.version, this.sessions), {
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

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const allowedHosts = csv(env.ALLOWED_HOSTS);
  if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return reply(421, "invalid host");
  const origin = request.headers.get("Origin");
  if (origin !== null && !csv(env.ALLOWED_ORIGINS).includes(origin.toLowerCase())) return reply(403, "invalid origin");
  if (url.pathname !== ROUTE) return reply(404, "not found");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return reply(413, "request body too large");
  const client = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const label = await verify(env.DB, request.headers.get("Authorization"));
  if (label === null) {
    console.warn(`401 ${request.method} ${url.pathname} from ${client}`);
    return reply(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="flatsearch"' });
  }
  if (request.method !== "POST") return reply(405, "method not allowed", { Allow: "POST" });
  const body = await boundedBody(request);
  if (body === null) return reply(413, "request body too large");
  console.log(`key=${label} ${request.method} ${url.pathname}`);
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.delete("Cookie");
  headers.set(OWNER_HEADER, label);
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  const response = await session.fetch(new Request(request.url, { method: "POST", headers, body }));
  const answer = new Headers(response.headers);
  answer.set("Cache-Control", "no-store");
  answer.set("X-Content-Type-Options", "nosniff");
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
