import { exchange, kaHeaders, mergeCookies, pageUserAgent, withoutBotTokens, IS24_HOST, IS24_SSO_HOST, KA_BASE, KA_GATEWAY, KA_HOST, WG_API, WG_APP_USER_AGENT, WG_APP_VERSION, WG_BASE, WG_PAGE_USER_AGENT, WG_WEB_CLIENT_ID, type Fetcher, type Is24State, type WgState } from "./accountSites";
export interface ProbeResult {
  probe: string;
  status: number | null;
  contentType: string;
  server: string;
  jsonOrHtml: "json" | "html" | "challenge" | "empty" | "other" | "network_error";
}

export const BOGUS = "bogus-diagnostic-token";
const IS24_API = "https://api.mobile.immobilienscout24.de";
const IS24_WEB = "https://www.immobilienscout24.de";
const IS24_HEADERS ={ Accept: "application/json", "User-Agent": "ImmoScout_28.9_27.2_._" };

export function allowed(list: string | undefined, label: string): boolean {
  return (list ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean).includes(label.toLowerCase());
}

function shape(text: string, json: unknown): ProbeResult["jsonOrHtml"] {
  if (json !== undefined) return "json";
  if (!text.trim()) return "empty";
  if (/awswaf|captcha|challenge\.js|kein roboter|incapsula|_Incapsula_Resource/i.test(text)) return "challenge";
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
    ["is24 geo autocomplete", "GET", `${IS24_API}/geo/autocomplete?nextgen=true&i=Berlin`, IS24_HEADERS],
    ["is24 search list", "POST", `${IS24_API}/search/list?searchType=region&realestatetype=apartmentrent&geocodes=%2Fde%2Fberlin%2Fberlin&pagesize=1`,
      IS24_HEADERS, { supportedResultListTypes: [], userData: {} }],
    ["is24 web messages api", "GET", `${IS24_WEB}/nachrichten-manager/api/mobile/v1/seeker/conversations?limit=1`,
      { ...IS24_HEADERS, Authorization: `Bearer ${BOGUS}` }],
    ["is24 web page", "GET", `${IS24_WEB}/nachrichten-manager/`, { Accept: "text/html", "User-Agent": WG_PAGE_USER_AGENT }],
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
  if (text.length < 6000 && /captcha|access denied|akamai|just a moment|attention required/i.test(text)) return "block";
  if (/<html|<!doctype/i.test(text.slice(0, 2000))) return "html";
  if (!text.trim()) return "empty";
  return "other";
}

function sniff(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 120).replace(/\d{5,}/g, "#");
}

export async function runWgSessionProbes(fetcher: Fetcher, state: WgState): Promise<WgRow[]> {
  const api = {
    Accept: "application/json", "User-Agent": pageUserAgent(state), "X-Client-Id": WG_WEB_CLIENT_ID, "X-Smp-Client": "WG-Gesucht",
    "X-User-Id": state.user_id, "X-Authorization": `Bearer ${state.access_token}`, "X-Dev-Ref-No": state.dev_ref_no,
    "X-Requested-With": "XMLHttpRequest", Cookie: state.cookies ?? "",
  };
  const { ["X-Authorization"]: _drop, ...apiNoBearer } = api;
  const page = { Accept: "text/html", "User-Agent": pageUserAgent(state), Cookie: state.cookies ?? "" };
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

export interface StructureRow {
  label: string;
  status: number | null;
  contentType: string;
  length: number;
  jsonShape: unknown;
  markers: Record<string, number>;
  classes: string[];
  dataAttributes: string[];
  skeleton: string;
  anchors?: Record<string, string>;
}

const MARKERS: Record<string, RegExp> = {
  "data-conversation_id": /data-conversation_id=/g, "data-conversation-id": /data-conversation-id=/g, "nachrichten-id=": /nachrichten-id=/g,
  "data-csrf_token": /data-csrf_token=/g, "input csrf_token": /name=["']csrf_token["']/g, "data-ad_id": /data-ad_id=/g,
  "data-ad_type": /data-ad_type=/g, "data-user_id": /data-user_id=/g, "data-message_id": /data-message_id=/g,
};
const INTEREST = /conversation|message|nachricht|unread|latest|sender|receiver/i;

export function jsonShape(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return depth > 5 ? "array" : { array: value.length, of: value.length ? jsonShape(value[0], depth + 1) : null };
  if (value !== null && typeof value === "object") {
    if (depth > 5) return "object";
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).slice(0, 60)) out[key.replace(/\d{5,}/g, "#").slice(0, 60)] = jsonShape((value as Record<string, unknown>)[key], depth + 1);
    return out;
  }
  return value === null ? "null" : typeof value;
}

function skeletonOf(html: string): string {
  const at = html.search(/<[a-z0-9]+[^>]*(?:data-conversation_id|data-conversation-id|nachrichten-id=|class=["'][^"']*(?:conversation|message)[^"']*["'])/i);
  if (at < 0) return "";
  const out: string[] = [];
  for (const tag of html.slice(at, at + 6000).matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*)>/g)) {
    if (/^(script|style|svg|path)$/i.test(tag[2])) continue;
    if (tag[1]) {
      out.push(`</${tag[2].toLowerCase()}>`);
      continue;
    }
    const cls = /class=["']([^"']*)["']/.exec(tag[3]);
    const names = [...tag[3].matchAll(/\s([a-zA-Z_:][-a-zA-Z0-9_:.]*)=/g)].map((m) => m[1]).filter((name) => name !== "class");
    out.push(`<${tag[2].toLowerCase()}${cls ? ` .${cls[1].trim().split(/\s+/).join(".")}` : ""}${names.length ? ` [${names.join(",")}]` : ""}>`);
  }
  return out.join("").replace(/\d{5,}/g, "#").slice(0, 1800);
}

const ANCHORS: Record<string, RegExp> = {
  list_item: /<[a-z0-9]+[^>]*class=["'][^"']*\bconversation_list_item\b/i,
  ad_card: /<[a-z0-9]+[^>]*class=["'][^"']*\bconversation_ad_card\b/i,
  first_message: /<[a-z0-9]+[^>]*class=["'][^"']*\bmessage_content\b/i,
  my_message: /<[a-z0-9]+[^>]*class=["'][^"']*\bmy_message\b/i,
  message_id: /<[a-z0-9]+[^>]*data-message_id=/i,
};

function valueShape(value: string): string {
  return value.replace(/\d+/g, "#").replace(/[A-Za-zÄÖÜäöüß]+/g, "a").slice(0, 60);
}

export function anchoredSkeleton(html: string, anchor: RegExp, span = 5000): string {
  const at = html.search(anchor);
  if (at < 0) return "";
  const out: string[] = [];
  const chunk = html.slice(at, at + span).replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, "");
  for (const part of chunk.matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g)) {
    if (part[4] !== undefined) {
      const text = part[4].replace(/\s+/g, " ").trim();
      if (text) out.push(`{t${text.length}}`);
      continue;
    }
    if (part[1]) {
      out.push(`</${part[2].toLowerCase()}>`);
      continue;
    }
    const cls = /class=["']([^"']*)["']/.exec(part[3]);
    const attrs = [...part[3].matchAll(/\s([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:=["']([^"']*)["'])?/g)]
      .filter((m) => m[1] !== "class").map((m) => (m[2] !== undefined && /^(href|data-|id$|src$)/.test(m[1]) ? `${m[1]}=${valueShape(m[2])}` : m[1]));
    out.push(`<${part[2].toLowerCase()}${cls ? ` .${cls[1].trim().split(/\s+/).join(".")}` : ""}${attrs.length ? ` [${attrs.join(",")}]` : ""}>`);
  }
  return out.join("").replace(/\d{5,}/g, "#").slice(0, 3500);
}

export function htmlAnchors(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, pattern] of Object.entries(ANCHORS)) out[name] = anchoredSkeleton(html, pattern);
  return out;
}

export function htmlStructure(html: string): Pick<StructureRow, "markers" | "classes" | "dataAttributes" | "skeleton"> {
  const markers: Record<string, number> = {};
  for (const [name, pattern] of Object.entries(MARKERS)) markers[name] = (html.match(pattern) ?? []).length;
  const classes = new Set<string>();
  for (const m of html.matchAll(/class=["']([^"']{1,300})["']/g)) {
    for (const token of m[1].split(/\s+/)) if (INTEREST.test(token) && classes.size < 60) classes.add(token.replace(/\d{5,}/g, "#").slice(0, 60));
  }
  const attributes = new Set<string>();
  for (const m of html.matchAll(/\s(data-[a-zA-Z0-9_-]{1,40})=/g)) if (attributes.size < 80) attributes.add(m[1]);
  return { markers, classes: [...classes].sort(), dataAttributes: [...attributes].sort(), skeleton: skeletonOf(html) };
}

export async function runWgStructureProbes(fetcher: Fetcher, state: WgState): Promise<StructureRow[]> {
  const page = { Accept: "text/html", "User-Agent": pageUserAgent(state), Cookie: state.cookies ?? "" };
  const api = {
    Accept: "application/json", "User-Agent": pageUserAgent(state), "X-Client-Id": WG_WEB_CLIENT_ID, "X-Smp-Client": "WG-Gesucht",
    "X-User-Id": state.user_id, "X-Authorization": `Bearer ${state.access_token}`, "X-Dev-Ref-No": state.dev_ref_no,
    "X-Requested-With": "XMLHttpRequest", Cookie: state.cookies ?? "",
  };
  const rows: StructureRow[] = [];
  let threadId = "";
  const probe = async (label: string, url: string, headers: Record<string, string>): Promise<void> => {
    try {
      const reply = await exchange(fetcher, "GET", url, headers);
      threadId ||= (/nachrichten-id=(\d{1,12})/.exec(reply.text) ?? /data-conversation_id=["'](\d{1,12})["']/.exec(reply.text) ?? [])[1] ?? "";
      const empty = { markers: {}, classes: [], dataAttributes: [], skeleton: "" };
      const html = reply.json === undefined ? reply.text : typeof reply.json === "string" ? reply.json : "";
      rows.push({
        label, status: reply.status, contentType: reply.contentType, length: reply.text.length,
        jsonShape: reply.json === undefined ? null : jsonShape(reply.json), ...(html ? htmlStructure(html) : empty), anchors: html ? htmlAnchors(html) : {},
      });
    } catch {
      rows.push({ label, status: null, contentType: "", length: 0, jsonShape: null, markers: {}, classes: [], dataAttributes: [], skeleton: "" });
    }
  };
  await probe("nachrichten.html", `${WG_BASE}/nachrichten.html`, page);
  await probe("conversations_list.php", `${WG_BASE}/conversations_list.php?conversations_list=1`, api);
  if (threadId) await probe("nachricht.html thread", `${WG_BASE}/nachricht.html?nachrichten-id=${threadId}`, page);
  return rows;
}

export interface KaSessionRow {
  label: string;
  status: number | null;
  location: string;
  setCookieNames: string[];
  authorization: boolean;
  expiresInMinutes: number | null;
  refusal?: string;
}

const refusalText = (html: string): string =>
  html.slice(0, 20000).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ").replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]").replace(/\s+/g, " ").trim().slice(0, 300);

const cookieNames = (header: string): string[] =>
  header.split(";").map((part) => part.split("=")[0].trim()).filter(Boolean);

const setCookieName = (line: string): string => line.split("=")[0].trim();

function safeLocation(value: string | null, base: string): string {
  if (!value) return "";
  try {
    const url = new URL(value, base);
    return `${url.host}${url.pathname}${url.search ? " ?" + [...url.searchParams.keys()].join(",") : ""}`;
  } catch {
    return "unparseable";
  }
}

export async function runKaSessionProbes(fetcher: Fetcher, cookies: string, now: number, userAgent: string = WG_PAGE_USER_AGENT): Promise<{ storedCookieNames: string[]; rows: KaSessionRow[] }> {
  let jar = cookies;
  const rows: KaSessionRow[] = [];
  const step = async (label: string, url: string, accept: string): Promise<string> => {
    try {
      const reply = await exchange(fetcher, "GET", url, { Accept: accept, "User-Agent": userAgent, Cookie: url.includes(KA_HOST) ? jar : "" });
      if (url.includes(KA_HOST)) jar = mergeCookies(jar, reply.setCookies);
      const expiration = isRecord(reply.json) && typeof reply.json.expiration === "number" ? reply.json.expiration : null;
      const location = reply.headers.get("location");
      rows.push({
        label, status: reply.status, location: safeLocation(location, url), setCookieNames: reply.setCookies.map(setCookieName),
        authorization: Boolean(reply.headers.get("authorization")), expiresInMinutes: expiration === null ? null : Math.round((expiration - now) / 60000),
        ...(reply.status >= 400 ? { refusal: refusalText(reply.text) } : {}),
      });
      return location ? new URL(location, url).toString() : "";
    } catch {
      rows.push({ label, status: null, location: "", setCookieNames: [], authorization: false, expiresInMinutes: null });
      return "";
    }
  };
  const follow = async (label: string, start: string): Promise<void> => {
    let next = start;
    for (let hop = 0; next && hop < 6; hop++) {
      const host = new URL(next).host;
      if (!host.endsWith("kleinanzeigen.de")) break;
      next = await step(hop === 0 ? label : `${label} hop ${hop}`, next, "text/html");
    }
  };
  await step("token before", `${KA_BASE}/m-access-token.json`, "application/json");
  await follow("home page", `${KA_BASE}/`);
  await step("token after home", `${KA_BASE}/m-access-token.json`, "application/json");
  await follow("meine-anzeigen page", `${KA_BASE}/m-meine-anzeigen.html`);
  await step("token after meine-anzeigen", `${KA_BASE}/m-access-token.json`, "application/json");
  return { storedCookieNames: cookieNames(cookies), rows };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export interface Is24Row {
  label: string;
  status: number | null;
  location: string;
  kind: WgRow["kind"] | "challenge";
  jsonKeys: string[];
  setCookieNames: string[];
  loggedInMarker: boolean | null;
}

const IS24_APP_CLIENT = "is24-android-de";
const IS24_APP_REDIRECT = "immobilienscout24.de:/loginCallback";

const base64url = (bytes: Uint8Array): string => {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function runIs24SessionProbes(fetcher: Fetcher, state: Is24State): Promise<{ storedCookieNames: string[]; storedSsoCookieNames: string[]; rows: Is24Row[] }> {
  const rows: Is24Row[] = [];
  const session = withoutBotTokens(state.cookies);
  const ssoSession = withoutBotTokens(state.sso_cookies);
  const web = `https://${IS24_HOST}`;
  const sso = `https://${IS24_SSO_HOST}`;
  const step = async (label: string, url: string, accept: string, cookies: string): Promise<unknown> => {
    try {
      const reply = await exchange(fetcher, "GET", url, { Accept: accept, "User-Agent": pageUserAgent(state), Cookie: cookies });
      const kind = /awswaf|captcha|challenge\.js|kein roboter|incapsula/i.test(reply.text) ? "challenge" : classify(reply.text, reply.json);
      rows.push({
        label, status: reply.status, location: safeLocation(reply.headers.get("location"), url), kind,
        jsonKeys: isRecord(reply.json) ? Object.keys(reply.json).slice(0, 20) : Array.isArray(reply.json) ? ["<array>"] : [],
        setCookieNames: reply.setCookies.map(setCookieName),
        loggedInMarker: kind === "html" ? /abmelden|ausloggen|logout|mein konto|meinkonto/i.test(reply.text) : null,
      });
      return reply.json;
    } catch {
      rows.push({ label, status: null, location: "", kind: "network_error", jsonKeys: [], setCookieNames: [], loggedInMarker: null });
      return undefined;
    }
  };
  await step("messages mobile api with cookies", `${web}/nachrichten-manager/api/mobile/v1/seeker/conversations?limit=1`, "application/json", session);
  await step("messages web api guess", `${web}/nachrichten-manager/api/seeker/conversations?limit=1`, "application/json", session);
  await step("nachrichten-manager page", `${web}/nachrichten-manager/`, "text/html", session);
  await step("meinkonto page", `${web}/meinkonto/`, "text/html", session);
  const discovery = await step("sso discovery", `${sso}/.well-known/openid-configuration`, "application/json", "");
  const endpoint = isRecord(discovery) && typeof discovery.authorization_endpoint === "string" ? discovery.authorization_endpoint : "";
  if (endpoint.startsWith(`${sso}/`)) {
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const query = new URLSearchParams({
      client_id: IS24_APP_CLIENT, response_type: "code", redirect_uri: IS24_APP_REDIRECT, scope: "openid profile offline_access",
      code_challenge: challenge, code_challenge_method: "S256", state: base64url(crypto.getRandomValues(new Uint8Array(12))), prompt: "none",
    });
    await step("silent app sign-in with sso cookies", `${endpoint}?${query}`, "text/html", ssoSession);
  }
  return { storedCookieNames: cookieNames(state.cookies), storedSsoCookieNames: cookieNames(state.sso_cookies), rows };
}
