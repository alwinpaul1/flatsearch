import { DEFAULT_APP_VERSION } from "./kaApi";
import { visible } from "./textutil";
import { SiteBlocked, SiteError } from "./web";

export type Fetcher = typeof fetch;
export type Json = Record<string, unknown>;

export const WG_HOST = "www.wg-gesucht.de";
export const WG_BASE = `https://${WG_HOST}`;
export const WG_API = `${WG_BASE}/api`;
export const WG_APP_VERSION = "2.0.41";
export const WG_APP_USER_AGENT = `WG-Gesucht-Android/${WG_APP_VERSION} (build 5084; okhttp/4.12.0)`;
export const WG_APP_CLIENT_ID = "wg_mobile_app";
export const WG_WEB_CLIENT_ID = "wg_desktop_website";
export const WG_CLIENT_IDS = [WG_WEB_CLIENT_ID, WG_APP_CLIENT_ID] as const;
export const KA_HOST = "www.kleinanzeigen.de";
export const KA_BASE = `https://${KA_HOST}`;
export const KA_GATEWAY = "https://gateway.kleinanzeigen.de";
export const KA_LOGIN_HOST = "login.kleinanzeigen.de";
export const KA_CLIENT_ID = "uV5j90myVPc2XzEOFuWUD2At17OACEGQ";
export const KA_SCOPE = "openid email profile offline_access";
export const KA_REDIRECT_URI = "ka-login://login.kleinanzeigen.de/android/com.ebay.kleinanzeigen/callback";
export const KA_APP_BASIC = `Basic ${btoa("android:TaR60pEttY")}`;
export const MAX_MESSAGE_CHARS = 5000;
export const MAX_TOKEN_CHARS = 8192;
const MAX_ITEMS = 200;
const MAX_BODY_CHARS = 3 * 1024 * 1024;
const MAX_CONTACT_FIELDS = 40;
const TIMEOUT_MS = 30_000;
const EXPIRY_MARGIN_SECONDS = 60;
const KA_ID = /^[A-Za-z0-9:_.-]{1,120}$/;
const WG_ID = /^\d{1,20}$/;
const AD_ID = /^\d{6,12}$/;

export const LOGIN_HINT = "Call account_login for this site and open the returned link yourself.";

export class TransportFailure extends SiteError {}
export class Unauthorized extends SiteError {}
export class NotLoggedIn extends SiteError {}
export class ServerFailure extends SiteError {}

export interface Reply {
  status: number;
  contentType: string;
  server: string;
  text: string;
  json: unknown;
}

export async function exchange(fetcher: Fetcher, method: string, url: string, headers: Record<string, string>, payload?: unknown): Promise<Reply> {
  const init: RequestInit = { method, headers: { ...headers }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (payload !== undefined) {
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  let response: Response;
  let text: string;
  try {
    response = await fetcher(url, init);
    text = await response.text();
  } catch {
    throw new TransportFailure("Network failure while talking to the site.");
  }
  if (text.length > MAX_BODY_CHARS) throw new SiteError("The answer is larger than this server reads.");
  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, contentType: response.headers.get("content-type") ?? "", server: response.headers.get("server") ?? "", text, json };
}

const BLOCK_WORDS = /captcha|access denied|akamai|cloudflare|bot/i;

export function interpret(reply: Reply, label: string): unknown {
  if (reply.status >= 300 && reply.status < 400) {
    throw new SiteBlocked(`${label} answered with a redirect, which means a bot check or a changed endpoint. Do not retry.`);
  }
  if (reply.status === 401) throw new Unauthorized(`${label} rejected the session.`);
  if (reply.json === undefined && reply.text.trim() && (reply.status === 403 || BLOCK_WORDS.test(reply.text.slice(0, 20000)))) {
    throw new SiteBlocked(`${label} answered with a block or captcha page instead of JSON. Do not retry; this server never bypasses it.`);
  }
  if (reply.status === 429) throw new SiteError(`${label} is rate limiting this server. Wait before trying again.`);
  if (reply.status >= 500) throw new ServerFailure(`${label} answered with status ${reply.status}.`);
  if (reply.status >= 400) throw new SiteError(`${label} refused the request with status ${reply.status}${errorHint(reply.json)}.`);
  return reply.json;
}

function errorHint(json: unknown): string {
  if (!isObject(json)) return "";
  const text = clean(pick(json, ["message", "error", "error_description", "title"]), 160);
  return text ? `: ${text}` : "";
}

export const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function clean(value: unknown, limit = 20000): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return visible(String(value)).trim().slice(0, limit);
}

export function pick(item: Json, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function checkText(text: string): string {
  const cleaned = visible(text).trim();
  if (!cleaned) throw new SiteError("The message is empty.");
  if (cleaned.length > MAX_MESSAGE_CHARS) throw new SiteError(`The message is longer than ${MAX_MESSAGE_CHARS} characters.`);
  return cleaned;
}

export function tokenText(value: unknown, name: string): string {
  const text = (typeof value === "string" ? value.trim() : "").replace(/^Bearer\s+/i, "").trim();
  if (!text) throw new SiteError(`${name} is missing.`);
  if (text.length > MAX_TOKEN_CHARS || /[^\x21-\x7e]/.test(text)) throw new SiteError(`${name} does not look like a token.`);
  return text;
}

export function jwtClaims(access: string): Json {
  const parts = access.split(".");
  if (parts.length !== 3) return {};
  try {
    const body = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const found = JSON.parse(atob(body + "=".repeat((4 - (body.length % 4)) % 4)));
    return isObject(found) ? found : {};
  } catch {
    return {};
  }
}

const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject).slice(0, MAX_ITEMS) : []);
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null);

export interface ConversationHead {
  site: "kleinanzeigen" | "wggesucht";
  id: string;
  ad_id: string | null;
  ad_url: string | null;
  title: string;
  counterpart: string;
  last_message: string;
  last_message_at: string | null;
  unread: boolean | null;
  unread_count: number | null;
}

export interface Message {
  id: string;
  from_me: boolean | null;
  sender: string;
  text: string;
  sent_at: string | null;
  kind: string;
}

export interface ConversationList {
  conversations: ConversationHead[];
  unread_total: number | null;
}

export interface ConversationDetail {
  site: "kleinanzeigen" | "wggesucht";
  id: string;
  ad_id: string | null;
  ad_url: string | null;
  title: string;
  counterpart: string;
  messages: Message[];
}

export interface Persist<S> {
  (state: S): Promise<void>;
}

export interface Io {
  fetcher: Fetcher;
  now: () => number;
}

export interface WgState {
  access_token: string;
  refresh_token: string;
  dev_ref_no: string;
  user_id: string;
  client_id: string;
  saved_at?: string;
}

export interface KaState {
  access_token?: string;
  refresh_token?: string;
  user_id: string;
  expires_at?: number | null;
  auth_mode?: "bearer" | "belen";
  saved_at?: string;
}

export interface Account<S> {
  readonly state: S;
  conversations(page: number, limit: number): Promise<ConversationList>;
  conversation(id: string): Promise<ConversationDetail>;
  reply(id: string, text: string): Promise<void>;
  contact(adId: string, text: string, fields: Record<string, string>): Promise<string | null>;
  logout(): Promise<void>;
}

const WG_CONVERSATION_KEYS = {
  id: ["conversation_id", "id"],
  ad_id: ["ad_id", "offer_id", "request_id"],
  title: ["ad_title", "offer_title", "title", "subject"],
  counterpart: ["contacted_user_public_name", "other_user_public_name", "contact_public_name", "public_name", "user_public_name", "name"],
  last_message: ["last_message_content", "last_message", "last_message_text", "message_preview", "preview"],
  last_message_at: ["last_message_timestamp", "last_message_creation_date", "last_message_date", "date_last_message", "last_modified", "updated_at"],
  unread: ["unread", "has_unread_messages", "unread_messages", "new_messages", "unread_count", "unread_messages_count", "new_messages_count"],
} as const;
const WG_MESSAGE_KEYS = {
  id: ["message_id", "conversation_message_id", "id"],
  sender_id: ["user_id", "sender_id", "from_user_id", "sender_user_id"],
  sender: ["public_name", "sender_public_name", "sender_name", "user_public_name", "name"],
  text: ["content", "message", "text", "body"],
  sent_at: ["creation_date", "message_timestamp", "timestamp", "date_created", "created_at", "sent_at"],
  kind: ["message_type", "type"],
} as const;
const WG_PEOPLE = ["contacted_user", "other_user", "contact", "user", "sender"];

function wgPerson(item: Json): string {
  const direct = pick(item, WG_CONVERSATION_KEYS.counterpart);
  if (typeof direct === "string") return clean(direct, 200);
  for (const key of WG_PEOPLE) {
    const nested = item[key];
    if (isObject(nested)) {
      const name = pick(nested, ["public_name", "name", "first_name"]);
      if (typeof name === "string") return clean(name, 200);
    }
  }
  return "";
}

function wgFlag(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["0", "", "false", "no"].includes(text)) return false;
  return text === "true" || text === "yes" || /^\d+$/.test(text) ? true : null;
}

function wgCount(value: unknown): number | null {
  if (typeof value === "boolean" || value === undefined || value === null) return null;
  const text = String(value).trim();
  return /^\d+$/.test(text) ? Number(text) : null;
}

function wgEmbedded(body: unknown, name: string): Json[] {
  if (Array.isArray(body)) return list(body);
  if (!isObject(body)) return [];
  for (const holder of [body._embedded, body, body.detail]) {
    if (isObject(holder) && Array.isArray(holder[name])) return list(holder[name]);
  }
  return [];
}

export function parseWgConversations(body: unknown): ConversationList {
  const found: ConversationHead[] = [];
  for (const item of wgEmbedded(body, "conversations")) {
    let last = pick(item, WG_CONVERSATION_KEYS.last_message);
    if (isObject(last)) last = pick(last, WG_MESSAGE_KEYS.text);
    const unread = pick(item, WG_CONVERSATION_KEYS.unread);
    const adId = clean(pick(item, WG_CONVERSATION_KEYS.ad_id), 20);
    found.push({
      site: "wggesucht", id: clean(pick(item, WG_CONVERSATION_KEYS.id), 20),
      ad_id: /^\d+$/.test(adId) ? adId : null, ad_url: /^\d+$/.test(adId) ? `${WG_BASE}/${adId}.html` : null,
      title: clean(pick(item, WG_CONVERSATION_KEYS.title), 300), counterpart: wgPerson(item),
      last_message: clean(last, 500), last_message_at: clean(pick(item, WG_CONVERSATION_KEYS.last_message_at), 40) || null,
      unread: wgFlag(unread), unread_count: wgCount(unread),
    });
  }
  return { conversations: found.filter((c) => WG_ID.test(c.id)), unread_total: null };
}

export function parseWgConversation(body: unknown, id: string, ownUserId: string): ConversationDetail {
  let head: Json = isObject(body) ? body : {};
  for (const holder of [head._embedded, head.detail]) {
    if (isObject(holder) && isObject(holder.conversation)) head = { ...head, ...holder.conversation };
  }
  const messages: Message[] = wgEmbedded(body, "messages").map((item) => {
    const senderId = clean(pick(item, WG_MESSAGE_KEYS.sender_id), 20);
    return {
      id: clean(pick(item, WG_MESSAGE_KEYS.id), 20),
      from_me: senderId && ownUserId ? senderId === ownUserId : null,
      sender: clean(pick(item, WG_MESSAGE_KEYS.sender), 200), text: clean(pick(item, WG_MESSAGE_KEYS.text)),
      sent_at: clean(pick(item, WG_MESSAGE_KEYS.sent_at), 40) || null, kind: clean(pick(item, WG_MESSAGE_KEYS.kind), 40) || "text",
    };
  });
  const adId = clean(pick(head, WG_CONVERSATION_KEYS.ad_id), 20);
  return {
    site: "wggesucht", id, ad_id: /^\d+$/.test(adId) ? adId : null, ad_url: /^\d+$/.test(adId) ? `${WG_BASE}/${adId}.html` : null,
    title: clean(pick(head, WG_CONVERSATION_KEYS.title), 300), counterpart: wgPerson(head), messages,
  };
}

export class WgAccount implements Account<WgState> {
  constructor(public state: WgState, private readonly io: Io, private readonly persist: Persist<WgState>) {}

  private headers(signed: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json", "User-Agent": WG_APP_USER_AGENT, "X-Client-Id": this.state.client_id || WG_WEB_CLIENT_ID,
      "X-App-Version": WG_APP_VERSION, "X-App-OS": "android_native",
    };
    if (signed) {
      headers["X-Authorization"] = `Bearer ${this.state.access_token}`;
      headers["X-Dev-Ref-No"] = this.state.dev_ref_no;
    }
    return headers;
  }

  private async save(): Promise<void> {
    this.state = { ...this.state, saved_at: new Date(this.io.now()).toISOString() };
    await this.persist(this.state);
  }

  async refresh(): Promise<void> {
    const payload = {
      access_token: this.state.access_token, refresh_token: this.state.refresh_token, dev_ref_no: this.state.dev_ref_no,
      client_id: this.state.client_id || WG_WEB_CLIENT_ID, grant_type: "refresh_token",
    };
    let reply = await exchange(this.io.fetcher, "PUT", `${WG_API}/sessions/users/${this.state.user_id}`, this.headers(false), payload);
    if ([400, 401, 403].includes(reply.status) && payload.client_id === WG_WEB_CLIENT_ID) {
      const cookies = {
        "X-Client-Id": WG_WEB_CLIENT_ID, "X-Access-Token": this.state.access_token,
        "X-Refresh-Token": this.state.refresh_token, "X-Dev-Ref-No": this.state.dev_ref_no,
      };
      reply = await exchange(this.io.fetcher, "PUT", `${WG_BASE}/ajax/sessions.php?action=refresh_tokens`, {
        ...this.headers(true), "X-User-Id": this.state.user_id, "X-Requested-With": "XMLHttpRequest",
        Cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; "),
      });
    }
    if ([400, 401, 403].includes(reply.status)) throw new NotLoggedIn(`WG-Gesucht did not renew the session. ${LOGIN_HINT}`);
    const body = interpret(reply, "WG-Gesucht");
    const detail = isObject(body) && isObject(body.detail) ? body.detail : body;
    const next = { ...this.state };
    if (isObject(detail)) {
      for (const field of ["access_token", "refresh_token", "dev_ref_no", "user_id"] as const) {
        const value = detail[field];
        if (typeof value === "string" || typeof value === "number") next[field] = String(value);
      }
    }
    if (next.access_token === this.state.access_token) throw new NotLoggedIn(`WG-Gesucht did not renew the session. ${LOGIN_HINT}`);
    this.state = next;
    await this.save();
  }

  private async call(method: string, path: string, payload?: unknown): Promise<unknown> {
    for (const attempt of [0, 1]) {
      try {
        return interpret(await exchange(this.io.fetcher, method, `${WG_API}/${path}`, this.headers(true), payload), "WG-Gesucht");
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error;
        if (attempt) throw new NotLoggedIn(`WG-Gesucht rejected the renewed session. ${LOGIN_HINT}`);
        await this.refresh();
      }
    }
    return undefined;
  }

  private thread(id: string): string {
    if (!WG_ID.test(id)) throw new SiteError("A WG-Gesucht conversation id is the numeric id returned by list_conversations.");
    return id;
  }

  private messages(text: string): Json {
    return { user_id: this.state.user_id, messages: [{ content: text, message_type: "text" }] };
  }

  async conversations(page: number, limit: number): Promise<ConversationList> {
    return parseWgConversations(await this.call("GET", `conversations/user/${this.state.user_id}?${new URLSearchParams({ page: String(page), limit: String(limit) })}`));
  }

  async conversation(id: string): Promise<ConversationDetail> {
    const body = await this.call("GET", `conversations/${this.thread(id)}/user/${this.state.user_id}?language=de`);
    return parseWgConversation(body, id, this.state.user_id);
  }

  async reply(id: string, text: string): Promise<void> {
    await this.call("PUT", `conversations/${this.thread(id)}`, this.messages(text));
  }

  async contact(adId: string, text: string): Promise<string | null> {
    if (!AD_ID.test(adId)) throw new SiteError("The ad has no WG-Gesucht ad id.");
    const body = await this.call("POST", "conversations", { ad_id: Number(adId), ad_type: 0, ...this.messages(text) });
    const found = isObject(body) ? clean(body.conversation_id, 20) : "";
    return WG_ID.test(found) ? found : null;
  }

  async logout(): Promise<void> {
    try {
      await exchange(this.io.fetcher, "DELETE", `${WG_API}/sessions/users/${this.state.user_id}`, this.headers(true));
    } catch {
      return;
    }
  }
}

export interface CookieJar {
  get(name: string): string;
  pickBy(test: (loweredName: string) => boolean): string;
  names: string[];
  header: string;
}

export function cookiesFromExport(text: string, host: string): CookieJar {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SiteError("The file is not valid JSON. Export your cookies again.");
  }
  if (!Array.isArray(data)) throw new SiteError("The file is not a cookie export. It should be a JSON array of cookies.");
  const lower = new Map<string, string>();
  const parts: string[] = [];
  let shaped = false;
  for (const item of data) {
    if (!isObject(item) || typeof item.name !== "string" || typeof item.value !== "string") continue;
    shaped = true;
    const domain = typeof item.domain === "string" ? item.domain.replace(/^\./, "").toLowerCase() : "";
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
    lower.set(item.name.toLowerCase(), item.value);
    if (/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(item.name) && /^[\x21-\x7e]*$/.test(item.value)) parts.push(`${item.name}=${item.value}`);
  }
  if (!shaped) throw new SiteError("The file is not a cookie export. Each entry needs a name and a value.");
  const names: string[] = [];
  for (const item of data) {
    if (isObject(item) && typeof item.name === "string") {
      const domain = typeof item.domain === "string" ? item.domain.replace(/^\./, "").toLowerCase() : "";
      if (!domain || host === domain || host.endsWith(`.${domain}`)) names.push(item.name.slice(0, 60));
    }
  }
  const pickBy = (test: (loweredName: string) => boolean): string => {
    for (const [name, value] of lower) if (test(name)) return value;
    return "";
  };
  return { get: (name) => lower.get(name.toLowerCase()) ?? "", pickBy, names, header: parts.join("; ") };
}

export function wgClaimedUserId(access: string): string {
  const claims = jwtClaims(access);
  for (const key of ["user_id", "userId", "uid", "sub"]) {
    const found = kaUserId(claims[key]);
    if (found) return found;
  }
  return "";
}

export async function kaFetchUserId(io: Io, version: string | undefined, jar: CookieJar): Promise<string> {
  const reply = await exchange(io.fetcher, "GET", `${KA_BASE}/m-mein-profil.json`, { ...kaHeaders(version), Cookie: jar.header });
  if (reply.status === 401 || reply.status === 403) {
    throw new SiteError("The uploaded Kleinanzeigen session is not valid, or has expired. Sign in again and export fresh cookies.");
  }
  const body = interpret(reply, "Kleinanzeigen");
  const id = kaUserId(isObject(body) ? body.userId : null);
  if (!id) throw new SiteError("The Kleinanzeigen profile did not return a user id. Sign in again and export fresh cookies.");
  return id;
}

export function wgSessionFromCookies(jar: CookieJar): WgState {
  const absent = ["X-Access-Token", "X-Refresh-Token", "X-Dev-Ref-No"].filter((name) => !jar.get(name));
  if (absent.length) {
    throw new SiteError(`The file has no ${absent.join(", ")} cookie${absent.length > 1 ? "s" : ""} for www.wg-gesucht.de. Sign in and export again.`);
  }
  const access = tokenText(jar.get("X-Access-Token"), "X-Access-Token cookie");
  const idCookie = jar.get("X-User-Id") || jar.pickBy((name) => name.replace(/[^a-z0-9]/g, "") === "userid" || name === "uid");
  const userId = kaUserId(idCookie) || wgClaimedUserId(access);
  if (!userId) {
    const listed = jar.names.length ? jar.names.join(", ") : "none for www.wg-gesucht.de";
    throw new SiteError(`The user id is not in the uploaded file and the token does not carry it. Cookies in your file: ${listed}. `
      + "Export again with the cookie that holds your user id, or tell the maintainer which of these names it is.");
  }
  return {
    access_token: access, refresh_token: tokenText(jar.get("X-Refresh-Token"), "X-Refresh-Token cookie"),
    dev_ref_no: tokenText(jar.get("X-Dev-Ref-No"), "X-Dev-Ref-No cookie"), user_id: userId, client_id: WG_WEB_CLIENT_ID,
  };
}

export function wgStateFromForm(fields: Record<string, string>): WgState {
  const userId = (fields.user_id ?? "").trim();
  if (!/^\d{1,12}$/.test(userId)) throw new SiteError("user_id must be the numeric WG-Gesucht user id.");
  const clientId = (fields.client_id ?? "").trim() || WG_WEB_CLIENT_ID;
  if (!(WG_CLIENT_IDS as readonly string[]).includes(clientId)) throw new SiteError(`client_id must be one of ${WG_CLIENT_IDS.join(", ")}.`);
  return {
    access_token: tokenText(fields.access_token, "access_token"), refresh_token: tokenText(fields.refresh_token, "refresh_token"),
    dev_ref_no: tokenText(fields.dev_ref_no, "dev_ref_no"), user_id: userId, client_id: clientId,
  };
}

export function kaStateFromImport(fields: Record<string, string>): KaState {
  const access = (fields.access_token ?? "").trim() ? tokenText(fields.access_token, "access_token") : "";
  const refresh = (fields.refresh_token ?? "").trim() ? tokenText(fields.refresh_token, "refresh_token") : "";
  if (!access) throw new SiteError("Paste the access token from www.kleinanzeigen.de.");
  const givenId = (fields.user_id ?? "").trim();
  if (givenId && !/^\d{1,20}$/.test(givenId)) throw new SiteError("user_id must be the numeric Kleinanzeigen user id.");
  const userId = givenId || kaClaimedUserId(access);
  if (!userId) throw new SiteError("The access token does not name the user. Add the user id from m-mein-profil.json.");
  const exp = jwtClaims(access).exp;
  const state: KaState = { access_token: access, user_id: userId, expires_at: typeof exp === "number" ? exp : null };
  if (refresh) state.refresh_token = refresh;
  return state;
}

const KA_CONVERSATION_KEYS = new Set([
  "id", "role", "buyerName", "sellerName", "adId", "adTitle", "unread", "unreadMessagesCount", "textShortTrimmed", "receivedDate",
]);

function kaHead(item: Json): Omit<ConversationHead, "last_message" | "last_message_at" | "unread" | "unread_count"> {
  const role = clean(item.role, 20).toLowerCase();
  const counterpart = role === "buyer" ? item.sellerName : role === "seller" ? item.buyerName : item.sellerName ?? item.buyerName;
  const adId = clean(item.adId, 20);
  return {
    site: "kleinanzeigen", id: clean(item.id, 120), ad_id: /^\d+$/.test(adId) ? adId : null,
    ad_url: /^\d+$/.test(adId) ? `${KA_BASE}/s-anzeige/${adId}` : null, title: clean(item.adTitle, 300), counterpart: clean(counterpart, 200),
  };
}

export function parseKaConversations(body: unknown): ConversationList {
  const holder = isObject(body) ? body : {};
  const found = list(holder.conversations).map((item) => ({
    ...kaHead(item), last_message: clean(item.textShortTrimmed, 500), last_message_at: clean(item.receivedDate, 40) || null,
    unread: flag(item.unread), unread_count: count(item.unreadMessagesCount),
  }));
  const meta = isObject(holder._meta) ? holder._meta : {};
  return { conversations: found.filter((c) => KA_ID.test(c.id)), unread_total: count(meta.numUnread ?? holder.numUnread) };
}

export function parseKaConversation(body: unknown, id: string): ConversationDetail {
  const head: Json = isObject(body) ? body : {};
  const messages: Message[] = list(head.messages).map((item) => {
    const direction = clean(item.boundness, 20).toUpperCase();
    return {
      id: clean(item.messageId, 80), from_me: direction === "OUTBOUND" ? true : direction === "INBOUND" ? false : null, sender: "",
      text: clean(item.text ?? item.textShort ?? item.title), sent_at: clean(item.receivedDate, 40) || null,
      kind: clean(item.type, 40).toLowerCase() || "message",
    };
  });
  const { site, ad_id, ad_url, title, counterpart } = kaHead(head);
  return { site, id, ad_id, ad_url, title, counterpart, messages };
}

export interface ContactField {
  name: string;
  required: boolean;
  label: string;
  options: string[];
  prefilled: string;
}

export function parseContactFields(body: unknown): ContactField[] {
  let holder: unknown = body;
  if (isObject(body)) holder = ["contactFields", "fields", "contact_fields", "data"].map((key) => body[key]).find(Array.isArray) ?? [];
  const found: ContactField[] = [];
  for (const item of (Array.isArray(holder) ? holder : []).slice(0, MAX_CONTACT_FIELDS)) {
    if (!isObject(item)) continue;
    const name = clean(pick(item, ["name", "key", "id", "fieldName"]), 60);
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,59}$/.test(name)) continue;
    const options = Array.isArray(item.options) ? item.options : Array.isArray(item.values) ? item.values : [];
    found.push({
      name, required: ["required", "mandatory", "isRequired"].some((key) => item[key] === true),
      label: clean(pick(item, ["label", "title", "localizedLabel"]), 120),
      options: options.slice(0, 30).map((o) => clean(isObject(o) ? o.value : o, 60)),
      prefilled: clean(pick(item, ["value", "defaultValue", "prefilledValue"]), 200),
    });
  }
  return found;
}

export function contactPayload(wanted: ContactField[], given: Record<string, string>, text: string, adId: string): Json {
  const known = new Set(wanted.map((f) => f.name));
  const unknown = Object.keys(given).filter((key) => !known.has(key)).sort();
  if (unknown.length) throw new SiteError(`Nothing was sent. Kleinanzeigen does not ask for: ${unknown.join(", ")}.`);
  const missing = wanted.filter((f) => f.required && !given[f.name] && !f.prefilled && f.name !== "message");
  if (missing.length) {
    const listed = missing.map((f) => `${f.name} (${f.label || "no label"}${f.options.length ? `, one of: ${f.options.join(", ")}` : ""})`).join("; ");
    throw new SiteError(`Nothing was sent. This ad asks for more than a text. Ask the user for these values and pass them in contact_fields: ${listed}`);
  }
  const prefilled = Object.fromEntries(wanted.filter((f) => f.prefilled).map((f) => [f.name, f.prefilled]));
  return { ...prefilled, ...given, message: text, adId };
}

export function kaUserId(found: unknown): string {
  const value = isObject(found) ? pick(found, ["userId", "id", "user_id"]) : found;
  const text = clean(value, 20);
  return /^\d+$/.test(text) ? text : "";
}

export function kaClaimedUserId(access: string): string {
  const claims = jwtClaims(access);
  for (const key of ["preferred_username", "uid", "userId", "user_id", "sub"]) {
    const found = kaUserId(claims[key]);
    if (found) return found;
  }
  return "";
}

export function kaHeaders(version: string | undefined): Record<string, string> {
  const app = (version ?? "").trim() || DEFAULT_APP_VERSION;
  return {
    "User-Agent": `Kleinanzeigen/${app} (Android 14; Pixel 8)`, "X-ECG-USER-AGENT": `ebayk-android-app-${app}`,
    "X-ECG-USER-VERSION": app, Accept: "application/json",
  };
}

export function kaCodeFromRedirect(pasted: string, state: string): string {
  let target: URL;
  let expected: URL;
  try {
    target = new URL(pasted.trim());
    expected = new URL(KA_REDIRECT_URI);
  } catch {
    throw new SiteError("That is not the ka-login:// address the login ends on.");
  }
  if (target.protocol !== expected.protocol || target.host !== expected.host || target.pathname !== expected.pathname) {
    throw new SiteError("That is not the ka-login:// address the login ends on.");
  }
  const error = target.searchParams.get("error");
  if (error) throw new SiteError(`Kleinanzeigen refused the login: ${clean(error, 80)}`);
  if (target.searchParams.get("state") !== state) throw new SiteError("The address belongs to a different login attempt. Start the login again.");
  return tokenText(target.searchParams.get("code"), "code");
}

export async function kaAuthorizeUrl(): Promise<{ url: string; verifier: string; state: string }> {
  const random = (size: number): string => {
    let text = "";
    for (const byte of crypto.getRandomValues(new Uint8Array(size))) text += String.fromCharCode(byte);
    return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const verifier = random(48);
  const state = random(24);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let raw = "";
  for (const byte of digest) raw += String.fromCharCode(byte);
  const challenge = btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const query = new URLSearchParams({
    client_id: KA_CLIENT_ID, response_type: "code", redirect_uri: KA_REDIRECT_URI, scope: KA_SCOPE,
    code_challenge: challenge, code_challenge_method: "S256", state,
  });
  return { url: `https://${KA_LOGIN_HOST}/authorize?${query}`, verifier, state };
}

export class KaAccount implements Account<KaState> {
  constructor(public state: KaState, private readonly io: Io, private readonly persist: Persist<KaState>, private readonly version?: string) {}

  private headers(mode: "bearer" | "belen" | null): Record<string, string> {
    const headers: Record<string, string> = { ...kaHeaders(this.version) };
    if (mode === "belen") {
      headers.Authorization = KA_APP_BASIC;
      headers["X-ECG-Authorization-User"] = this.state.access_token ?? "";
    } else if (mode === "bearer") {
      headers.Authorization = `Bearer ${this.state.access_token}`;
    }
    return headers;
  }

  private async save(): Promise<void> {
    this.state = { ...this.state, saved_at: new Date(this.io.now()).toISOString() };
    await this.persist(this.state);
  }

  adopt(access: unknown, refresh: unknown, expiresIn: unknown, user: unknown): void {
    const next: KaState = { ...this.state, access_token: tokenText(access, "access token") };
    if (typeof refresh === "string" && refresh) next.refresh_token = tokenText(refresh, "refresh token");
    const expiry = jwtClaims(next.access_token!).exp;
    next.expires_at = typeof expiresIn === "number" ? this.io.now() / 1000 + expiresIn : typeof expiry === "number" ? expiry : null;
    next.user_id = kaUserId(user) || kaClaimedUserId(next.access_token!) || next.user_id;
    this.state = next;
  }

  async refresh(): Promise<void> {
    if (!this.state.refresh_token) throw new NotLoggedIn(`The Kleinanzeigen session has expired and no refresh token is stored. ${LOGIN_HINT}`);
    const reply = await exchange(this.io.fetcher, "POST", `${KA_GATEWAY}/auth/refresh`, this.headers(null), { refreshToken: this.state.refresh_token });
    if (reply.text.slice(0, 20000).includes("invalid_grant") || [400, 401, 403].includes(reply.status)) {
      throw new NotLoggedIn(`Kleinanzeigen did not renew the session. ${LOGIN_HINT}`);
    }
    const body = interpret(reply, "Kleinanzeigen");
    if (!isObject(body) || !body.accessToken) throw new NotLoggedIn(`Kleinanzeigen did not renew the session. ${LOGIN_HINT}`);
    this.adopt(body.accessToken, body.refreshToken, body.expiresInSeconds, body.user);
    if (this.state.user_id) await this.save();
  }

  private async call(method: string, path: string, payload?: unknown, extra: Record<string, string> = {}): Promise<unknown> {
    const expires = this.state.expires_at;
    if (!this.state.access_token || (expires && this.io.now() / 1000 > expires - EXPIRY_MARGIN_SECONDS)) await this.refresh();
    const first = this.state.auth_mode ?? "bearer";
    const steps: [("bearer" | "belen"), boolean][] = [[first, false], [first, true], [first === "bearer" ? "belen" : "bearer", false]];
    for (const [mode, renew] of steps) {
      if (renew) {
        if (!this.state.refresh_token) continue;
        await this.refresh();
      }
      try {
        const body = interpret(await exchange(this.io.fetcher, method, `${KA_GATEWAY}${path}`, { ...this.headers(mode), ...extra }, payload), "Kleinanzeigen");
        if (mode !== this.state.auth_mode) {
          this.state = { ...this.state, auth_mode: mode };
          await this.save();
        }
        return body;
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error;
      }
    }
    throw new NotLoggedIn(`Kleinanzeigen rejected the session. ${LOGIN_HINT}`);
  }

  private thread(id: string): string {
    if (!KA_ID.test(id)) throw new SiteError("A Kleinanzeigen conversation id is the id returned by list_conversations.");
    return `/messagebox/api/users/${this.state.user_id}/conversations/${encodeURIComponent(id)}`;
  }

  async conversations(page: number, limit: number): Promise<ConversationList> {
    const query = new URLSearchParams({ page: String(page - 1), size: String(limit) });
    return parseKaConversations(await this.call("GET", `/messagebox/api/users/${this.state.user_id}/conversations?${query}`));
  }

  async conversation(id: string): Promise<ConversationDetail> {
    return parseKaConversation(await this.call("PATCH", `${this.thread(id)}?contentWarnings=true`), id);
  }

  async reply(id: string, text: string): Promise<void> {
    await this.call("POST", `${this.thread(id)}?warnPhoneNumber=false&warnEmail=false&warnBankDetails=false&channel=`, { message: text });
  }

  async contactFields(adId: string): Promise<ContactField[]> {
    if (!AD_ID.test(adId)) throw new SiteError("The ad has no Kleinanzeigen ad id.");
    return parseContactFields(await this.call("GET", `/api/users/${this.state.user_id}/ad-metadata/${adId}/contact-fields-v2`));
  }

  async contact(adId: string, text: string, fields: Record<string, string>): Promise<string | null> {
    const payload = contactPayload(await this.contactFields(adId), fields, text, adId);
    const body = await this.call("POST", `/api/users/${this.state.user_id}/conversations`, payload,
      { "X-EBAYK-WENKSE-SESSION-ID": crypto.randomUUID() });
    return isObject(body) ? clean(body.id ?? body.conversationId, 120) || null : null;
  }

  async logout(): Promise<void> {
    return;
  }
}

export async function kaExchangeCode(io: Io, version: string | undefined, code: string, verifier: string): Promise<KaState> {
  const payload = { grant_type: "authorization_code", client_id: KA_CLIENT_ID, code_verifier: verifier, code, redirect_uri: KA_REDIRECT_URI };
  const reply = await exchange(io.fetcher, "POST", `https://${KA_LOGIN_HOST}/oauth/token`, kaHeaders(version), payload);
  if (reply.status >= 400 || !isObject(reply.json) || !reply.json.access_token) {
    const kind = reply.json === undefined ? "a non-JSON answer, possibly a bot check" : `status ${reply.status}`;
    throw new SiteError(`Kleinanzeigen returned no tokens for the code (${kind}). Nothing was stored. Start the login again.`);
  }
  const holder = new KaAccount({ user_id: "" }, io, async () => undefined, version);
  holder.adopt(reply.json.access_token, reply.json.refresh_token, reply.json.expires_in, null);
  if (!holder.state.refresh_token) throw new SiteError("Kleinanzeigen returned no refresh token. Nothing was stored.");
  if (!holder.state.user_id) await holder.refresh();
  if (!holder.state.user_id) throw new SiteError("The tokens do not name the user. Nothing was stored.");
  return holder.state;
}
