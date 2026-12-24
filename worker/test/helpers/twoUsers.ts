import { createHash, randomBytes } from "node:crypto";

import { fakeD1 } from "./d1";
import { memoryStorage } from "./memory";

export const HOST = "flats.example";
export const ORIGIN = `https://${HOST}`;
export const SECRET = "s".repeat(48);
export const BROWSER_ORIGIN = "https://login.flats.example";
export const BROKER_HMAC = "h".repeat(48);

export interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type Portal = (call: Seen) => Response | Promise<Response>;

export function newKey(): string {
  return `fsk_${randomBytes(32).toString("base64url")}`;
}

export function addKey(raw: ReturnType<typeof fakeD1>["raw"], label: string, key: string, revoked: string | null = null): void {
  const salt = randomBytes(16).toString("hex");
  const sha256 = createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex");
  raw.prepare("INSERT INTO api_keys (label, salt, sha256, created, revoked) VALUES (?, ?, ?, ?, ?)").run(label, salt, sha256, "2026-01-01T00:00:00Z", revoked);
}

function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    async get(key: string, type?: string) {
      const value = data.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
  };
}

export function fakeObjectContext() {
  const storage = memoryStorage();
  let alarm: number | null = null;
  const pending: Promise<unknown>[] = [];
  const ctx = {
    storage: Object.assign(storage, {
      async getAlarm() { return alarm; },
      async setAlarm(at: number) { alarm = at; },
    }),
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    alarmAt: () => alarm,
    pending,
  };
  return ctx;
}

export function world<T extends { fetch(request: Request): Promise<Response> }>(
  SessionClass: new (ctx: any, env: any) => T, extra: Record<string, unknown> = {},
) {
  const store = fakeD1();
  const cache = memoryKv();
  const objects = new Map<string, { instance: T; ctx: ReturnType<typeof fakeObjectContext> }>();
  const env: any = {
    DB: store.db, CACHE: cache, ALLOWED_HOSTS: HOST, ACCOUNT_ENC_KEY: SECRET, PUBLIC_BASE_URL: ORIGIN, ...extra,
    SESSIONS: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        let entry = objects.get(id);
        if (!entry) {
          const ctx = fakeObjectContext();
          entry = { instance: new SessionClass(ctx, env), ctx };
          objects.set(id, entry);
        }
        return entry.instance;
      },
    },
  };
  return { env, store, cache, objects };
}

export function rpc(key: string, name: string, args: Record<string, unknown> = {}, id = 1): Request {
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "Mcp-Protocol-Version": "2025-06-18", "CF-Connecting-IP": "203.0.113.20",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
}

export async function rpcResult(response: Response): Promise<{ isError: boolean; text: string; data: any }> {
  const raw = await response.text();
  const line = raw.split("\n").find((row) => row.startsWith("data: "));
  const message = JSON.parse(line ? line.slice(6) : raw);
  if (message.error) throw new Error(`rpc error ${JSON.stringify(message.error)}`);
  const result = message.result;
  const text = (result.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { isError: Boolean(result.isError), text, data: result.structuredContent ?? parsed };
}

export function portalFetch(portal: Portal) {
  const seen: Seen[] = [];
  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? request?.headers ?? {}).forEach((value, name) => { headers[name.toLowerCase()] = value; });
    const body = typeof init.body === "string" ? init.body : init.body ? "[binary]" : "";
    const call = { method: (init.method ?? request?.method ?? "GET").toUpperCase(), url: String(request ? request.url : input), headers, body };
    seen.push(call);
    return portal(call);
  };
  return { fetcher, seen };
}

export const json = (value: unknown, init: ResponseInit = {}) => Response.json(value, init);
export const html = (text: string, init: ResponseInit = {}) => new Response(text, { ...init, headers: { "content-type": "text/html", ...(init.headers ?? {}) } });
