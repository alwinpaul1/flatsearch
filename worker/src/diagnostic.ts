import { exchange, kaHeaders, KA_GATEWAY, WG_API, WG_APP_USER_AGENT, WG_APP_VERSION, WG_WEB_CLIENT_ID, type Fetcher } from "./accountSites";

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
