import { exchange, kaHeaders, KA_GATEWAY, WG_API, WG_APP_USER_AGENT, WG_APP_VERSION, WG_BASE, WG_PAGE_USER_AGENT, WG_WEB_CLIENT_ID, type Fetcher, type WgState } from "./accountSites";

export interface ProbeResult {
  probe: string;
  status: number | null;
  contentType: string;
  server: string;
  jsonOrHtml: "json" | "html" | "empty" | "other" | "network_error";
}

export const BOGUS = "bogus-diagnostic-token";

export function allowed(list: string | undefined, label: string): boolean {
  return (list ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean).includes(label.toLowerCase());
}

function shape(text: string, json: unknown): ProbeResult["jsonOrHtml"] {
  if (json !== undefined) return "json";
  if (!text.trim()) return "empty";
  return /<html|<!doctype/i.test(text.slice(0, 2000)) ? "html" : "other";
}

export async function runProbes(fetcher: Fetcher, kaVersion?: string): Promise<ProbeResult[]> {
  const wgHeaders = {
    Accept: "application/json", "User-Agent": WG_APP_USER_AGENT, "X-Client-Id": WG_WEB_CLIENT_ID, "X-App-Version": WG_APP_VERSION,
    "X-App-OS": "android_native", "X-Authorization": `Bearer ${BOGUS}`, "X-Dev-Ref-No": BOGUS,
  };
  const kaBearer = { ...kaHeaders(kaVersion), Authorization: `Bearer ${BOGUS}` };
  const plan: [string, string, string, Record<string, string>, unknown?][] = [
    ["wg conversations", "GET", `${WG_API}/conversations/user/1?page=1&limit=1`, wgHeaders],
    ["ka inbox", "GET", `${KA_GATEWAY}/messagebox/api/users/1/conversations?page=0&size=1`, kaBearer],
    ["ka auth refresh", "POST", `${KA_GATEWAY}/auth/refresh`, kaHeaders(kaVersion), { refreshToken: "bogus" }],
  ];
  const results: ProbeResult[] = [];
  for (const [probe, method, url, headers, payload] of plan) {
    try {
      const reply = await exchange(fetcher, method, url, headers, payload);
      results.push({ probe, status: reply.status, contentType: reply.contentType, server: reply.server, jsonOrHtml: shape(reply.text, reply.json) });
    } catch {
      results.push({ probe, status: null, contentType: "", server: "", jsonOrHtml: "network_error" });
    }
  }
  return results;
}

export interface WgRow {
  label: string;
  status: number | null;
  contentType: string;
  kind: "json" | "html" | "block" | "empty" | "other" | "network_error";
  bodySniff: string;
}

function classify(text: string, json: unknown): WgRow["kind"] {
  if (json !== undefined) return "json";
  const head = text.slice(0, 20000);
  if (/captcha|access denied|akamai|cloudflare|just a moment|attention required/i.test(head)) return "block";
  if (/<html|<!doctype/i.test(text.slice(0, 2000))) return "html";
  if (!text.trim()) return "empty";
  return "other";
}

function sniff(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 120).replace(/\d{5,}/g, "#");
}

export async function runWgSessionProbes(fetcher: Fetcher, state: WgState): Promise<WgRow[]> {
  const api = {
    Accept: "application/json", "User-Agent": WG_PAGE_USER_AGENT, "X-Client-Id": WG_WEB_CLIENT_ID, "X-Smp-Client": "WG-Gesucht",
    "X-User-Id": state.user_id, "X-Authorization": `Bearer ${state.access_token}`, "X-Dev-Ref-No": state.dev_ref_no,
    "X-Requested-With": "XMLHttpRequest", Cookie: state.cookies ?? "",
  };
  const { ["X-Authorization"]: _drop, ...apiNoBearer } = api;
  const page = { Accept: "text/html", "User-Agent": WG_PAGE_USER_AGENT, Cookie: state.cookies ?? "" };
  const inbox = `${WG_API}/conversations/user/${state.user_id}?page=0&limit=1`;
  const plan: [string, string, Record<string, string>][] = [
    ["api conversations (cookies+bearer)", inbox, api],
    ["nachrichten.html page", `${WG_BASE}/nachrichten.html`, page],
    ["ajax all-conversations", `${WG_BASE}/ajax/conversations.php?action=all-conversations-notifications`, api],
    ["api conversations (cookies, no bearer)", inbox, apiNoBearer],
    ["mein-wg-gesucht.html page", `${WG_BASE}/mein-wg-gesucht.html`, page],
  ];
  const rows: WgRow[] = [];
  for (const [label, url, headers] of plan) {
    try {
      const reply = await exchange(fetcher, "GET", url, headers);
      rows.push({ label, status: reply.status, contentType: reply.contentType, kind: classify(reply.text, reply.json), bodySniff: sniff(reply.text) });
    } catch {
      rows.push({ label, status: null, contentType: "", kind: "network_error", bodySniff: "" });
    }
  }
  return rows;
}
