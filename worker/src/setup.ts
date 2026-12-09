import { cookiesFromExport, is24VerifyCookies, kaFetchUserId, kaStateFromImport, wgSessionFromCookies, IS24_HOST, IS24_SSO_HOST, KA_HOST, WG_HOST, type BrowserIdentity, type Fetcher, type Is24State, type KaState, type WgState } from "./accountSites";
import { is24SignInCode, is24SignInStart, SignInRefused, type Is24SignInPending, type Is24SignInResult } from "./is24SignIn";
import { TITLES } from "../pages/sites";
import type { SetupView } from "../pages/types";
import { renderOutcomePage, renderSetupPage, STYLE } from "./generated/pages.mjs";
import type { SiteName } from "./sites";
import { SiteError } from "./web";

export { LOGIN_HOSTS } from "../pages/sites";

export const LINK_TTL_SECONDS = 600;
export const BROWSER_LINK_TTL_SECONDS = 1500;
const MAX_CHAIN_STEPS = 5;
export const MAX_BROWSER_STARTS = 10;
export const ONBOARDING_TTL_SECONDS = 1800;
export const MAX_ATTEMPTS = 5;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ACCOUNT_PATH = "/account/";
export const DONE_PATH = `${ACCOUNT_PATH}done`;
const MAX_FORM_BYTES = 32 * 1024;
const MAX_UPLOAD_BYTES = 256 * 1024;
const FIELD_LIMIT = 9000;
const MAX_EMAIL_CHARS = 254;
const MAX_PASSWORD_CHARS = 1024;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
export const AUTH_FAILED_HEADER = "X-Flatsearch-Auth-Failed";

export type LoginSite = SiteName;

export interface DurableStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list(options: { prefix: string }): Promise<Map<string, unknown>>;
}

export interface LinkIndex {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Pending {
  site: LoginSite;
  expiresAt: number;
  attempts: number;
  onward?: string;
  step?: string;
  signIn?: Is24SignInPending;
  browserStarts?: number;
}

export interface Onboarding {
  onward: string;
  step: string;
}

export interface Minted {
  url: string;
  expires_in_seconds: number;
}

export interface SetupDeps {
  storage: DurableStore;
  index: LinkIndex;
  label: string;
  baseUrl: string;
  now: () => number;
  fetcher: Fetcher;
  kaVersion?: string;
  saveWg(state: WgState): Promise<void>;
  saveKa(state: KaState): Promise<void>;
  saveIs24(patch: Partial<Is24State>): Promise<void>;
  browser?: BrowserLogin;
}

export interface BrowserLogin {
  origin: string;
  mint(steps: { site: LoginSite; link: string }[], onward?: string): Promise<string>;
}

export interface CookieSource {
  userAgent?: string;
  verified: boolean;
}

export type ConnectDeps = Pick<SetupDeps, "fetcher" | "now" | "kaVersion" | "saveWg" | "saveKa" | "saveIs24">;

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function hashToken(token: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

export function newToken(): string {
  let text = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(32))) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function lookupLabel(index: LinkIndex, token: string): Promise<string | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  return index.get(`setup:${await hashToken(token)}`);
}

export async function discard(deps: Pick<SetupDeps, "storage" | "index">, hash: string): Promise<void> {
  await deps.storage.delete(`pending:${hash}`);
  await deps.index.delete(`setup:${hash}`);
}

export async function mintLink(deps: Pick<SetupDeps, "storage" | "index" | "label" | "baseUrl" | "now">, site: LoginSite, onboarding?: Onboarding): Promise<Minted> {
  const earlier = await deps.storage.get<string>(`pending-site:${site}`);
  if (earlier) await discard(deps, earlier);
  const token = newToken();
  const hash = await hashToken(token);
  const ttl = onboarding ? ONBOARDING_TTL_SECONDS : LINK_TTL_SECONDS;
  const pending: Pending = { site, expiresAt: deps.now() + ttl * 1000, attempts: 0, ...onboarding };
  await deps.storage.put(`pending:${hash}`, pending);
  await deps.storage.put(`pending-site:${site}`, hash);
  await deps.index.put(`setup:${hash}`, deps.label, { expirationTtl: ttl });
  return { url: `${deps.baseUrl}/account/${token}`, expires_in_seconds: ttl };
}

async function styleHash(): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE)));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

export async function page(status: number, html: string, formTarget = ""): Promise<Response> {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${await styleHash()}'; font-src 'self'; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

export async function outcomePage(status: number, title: string, good: boolean, heading: string, text: string, onward?: string): Promise<Response> {
  return page(status, await renderOutcomePage({ title, good, heading, text, ...(onward === undefined ? {} : { onward }) }));
}

export const donePage = (): Promise<Response> => outcomePage(200, "All set", true, "All set",
  "Close this tab and go back to your agent. To connect a site later, ask it for account_login.");

function nextLink(onward: string | undefined): string {
  const token = onward?.startsWith(ACCOUNT_PATH) ? onward.slice(ACCOUNT_PATH.length) : "";
  return TOKEN_PATTERN.test(token) ? token : "";
}

const gone = (): Promise<Response> => outcomePage(404, "Link not valid", false, "This link is not valid",
  "It has expired or was already used. Ask your assistant for a new one with account_login.");

function viewOf(pending: Pending, way: "password" | "cookies", browser: boolean, failed: boolean): SetupView {
  if (pending.site === "immoscout") {
    return pending.signIn
      ? { kind: "is24Code", channel: pending.signIn.channel === "sms" ? "sms" : "email" }
      : { kind: "is24", way, browser, maxEmail: MAX_EMAIL_CHARS, maxPassword: MAX_PASSWORD_CHARS };
  }
  if (browser) return { kind: "browserFirst", opened: failed, chained: nextLink(pending.onward) !== "" };
  return { kind: "upload" };
}

interface FormState {
  error?: string;
  way?: "password" | "cookies";
  browser: boolean;
  target: string;
}

async function formPage(status: number, title: string, pending: Pending, state: FormState): Promise<Response> {
  const error = state.error ?? "";
  return page(status, await renderSetupPage({
    title, site: pending.site, error, optional: pending.onward !== undefined, step: pending.step ?? "",
    view: viewOf(pending, state.way ?? "password", state.browser, Boolean(error)),
  }), state.target);
}

const NO_FILE = "Choose your EditThisCookie (V3) export file, then press Connect.";

const forward = (location: string): Response => new Response(null, {
  status: 303,
  headers: {
    Location: location, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  },
});

interface FormBody {
  fields: Record<string, string>;
  cookiesText: string | null;
}

async function readForm(request: Request): Promise<FormBody | null> {
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  const type = request.headers.get("Content-Type") ?? "";
  if (type.includes("multipart/form-data")) {
    if (declared > MAX_UPLOAD_BYTES + MAX_FORM_BYTES) return null;
    let data: FormData;
    try {
      data = await request.formData();
    } catch {
      return null;
    }
    const fields: Record<string, string> = {};
    let cookiesText: string | null = null;
    for (const [name, value] of data) {
      if (typeof value === "string") {
        if (value.length <= FIELD_LIMIT) fields[name] = value;
      } else if (name === "cookies_file") {
        if (value.size > MAX_UPLOAD_BYTES) return null;
        const text = await value.text();
        if (text.length > MAX_UPLOAD_BYTES) return null;
        if (text.trim()) cookiesText = text;
      }
    }
    return { fields, cookiesText };
  }
  if (declared > MAX_FORM_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) return null;
  return { fields: Object.fromEntries(new URLSearchParams(text)), cookiesText: null };
}

function sessionExtras(jar: { expires: Record<string, number> }, source: CookieSource): BrowserIdentity {
  return {
    ...(source.userAgent ? { user_agent: source.userAgent } : {}),
    ...(Object.keys(jar.expires).length ? { cookie_expiry: jar.expires } : {}),
  };
}

export async function connectWithCookies(deps: ConnectDeps, site: LoginSite, cookiesText: string, source: CookieSource): Promise<void> {
  const io = { fetcher: deps.fetcher, now: deps.now };
  switch (site) {
    case "kleinanzeigen": {
      const jar = cookiesFromExport(cookiesText, KA_HOST);
      const access = jar.get("access_token");
      if (!access) throw new SiteError("The file has no access_token cookie for www.kleinanzeigen.de. Sign in and export again.");
      const userId = await kaFetchUserId(io, deps.kaVersion, jar);
      await deps.saveKa({
        ...kaStateFromImport({ access_token: access, refresh_token: jar.get("refresh_token"), user_id: userId }), cookies: jar.header,
        ...sessionExtras(jar, source),
      });
      return;
    }
    case "wggesucht": {
      const jar = cookiesFromExport(cookiesText, WG_HOST);
      await deps.saveWg({ ...(await wgSessionFromCookies(io, jar, source.userAgent)), ...sessionExtras(jar, source) });
      return;
    }
    case "immoscout": {
      const web = cookiesFromExport(cookiesText, IS24_HOST);
      const sso = cookiesFromExport(cookiesText, IS24_SSO_HOST);
      if (!web.header && !sso.header) throw new SiteError("The file has no cookies for immobilienscout24.de. Sign in there and export again.");
      if (source.verified) await is24VerifyCookies(io, web.header, source.userAgent);
      await deps.saveIs24({
        cookies: web.header, sso_cookies: sso.header, saved_at: new Date(deps.now()).toISOString(),
        user_agent: source.userAgent, cookie_expiry: Object.keys(web.expires).length ? web.expires : undefined,
      });
      return;
    }
    default: {
      const unhandled: never = site;
      throw new SiteError(`Unknown site ${String(unhandled)}.`);
    }
  }
}

export async function handleSetup(request: Request, token: string, deps: SetupDeps): Promise<Response> {
  if (!TOKEN_PATTERN.test(token)) return gone();
  const hash = await hashToken(token);
  const pending = await deps.storage.get<Pending>(`pending:${hash}`);
  if (!pending || pending.expiresAt <= deps.now()) {
    if (pending) await discard(deps, hash);
    return gone();
  }
  const target = deps.browser?.origin ?? "";
  const browser = deps.browser !== undefined;
  const shown = { browser, target };
  if (request.method === "GET") return formPage(200, TITLES[pending.site], pending, shown);
  if (request.method !== "POST") return outcomePage(405, "Not allowed", false, "Method not allowed", "Open the link again in your browser.");
  const body = await readForm(request);
  const finish = async (): Promise<void> => {
    await discard(deps, hash);
    await deps.storage.delete(`pending-site:${pending.site}`);
  };
  if (pending.onward !== undefined && body?.fields.skip) {
    await finish();
    return forward(pending.onward);
  }
  if (deps.browser && body?.fields.method === "browser" && !pending.signIn) {
    pending.browserStarts = (pending.browserStarts ?? 0) + 1;
    if (pending.browserStarts > MAX_BROWSER_STARTS) {
      return formPage(429, "Too many attempts", pending, { ...shown, error: "This link opened the browser window too often. Ask your assistant for a new link with account_login." });
    }
    const until = deps.now() + BROWSER_LINK_TTL_SECONDS * 1000;
    const steps: { site: LoginSite; link: string }[] = [];
    let link = hash;
    let current: Pending | undefined = pending;
    let onward = pending.onward;
    while (current && steps.length < MAX_CHAIN_STEPS) {
      steps.push({ site: current.site, link });
      if (current.expiresAt < until) {
        current.expiresAt = until;
        await deps.index.put(`setup:${link}`, deps.label, { expirationTtl: BROWSER_LINK_TTL_SECONDS });
      }
      await deps.storage.put(`pending:${link}`, current);
      onward = current.onward;
      const following = nextLink(onward);
      if (!following) break;
      link = await hashToken(following);
      current = await deps.storage.get<Pending>(`pending:${link}`);
      if (current && (current.expiresAt <= deps.now() || steps.some((step) => step.site === current!.site))) current = undefined;
    }
    return forward(`${deps.browser.origin}/t/${await deps.browser.mint(steps, onward)}`);
  }
  pending.attempts += 1;
  if (pending.attempts > MAX_ATTEMPTS) {
    await discard(deps, hash);
    const advice = pending.onward === undefined ? "Ask your assistant for a new link with account_login." : "Connect this site later with account_login.";
    return outcomePage(429, "Too many attempts", false, "Too many attempts", advice, pending.onward);
  }
  await deps.storage.put(`pending:${hash}`, pending);
  if (!body) return formPage(413, "Too large", pending, { ...shown, error: "The upload is too large." });
  const { cookiesText, fields } = body;
  const io = { fetcher: deps.fetcher, now: deps.now };
  const way: "password" | "cookies" | "code" = pending.site !== "immoscout" ? "cookies"
    : pending.signIn ? "code" : fields.method === "password" ? "password" : "cookies";
  try {
    const site = pending.site;
    switch (site) {
      case "kleinanzeigen":
      case "wggesucht":
        if (!cookiesText) throw new SiteError(NO_FILE);
        await connectWithCookies(deps, site, cookiesText, { verified: false });
        break;
      case "immoscout": {
        const savedAt = new Date(deps.now()).toISOString();
        if (way === "cookies") {
          if (!cookiesText) throw new SiteError(NO_FILE);
          await connectWithCookies(deps, site, cookiesText, { verified: false });
          break;
        }
        let result: Is24SignInResult;
        if (way === "code") {
          const waiting = pending.signIn as Is24SignInPending;
          if (fields.restart) {
            delete pending.signIn;
            await deps.storage.put(`pending:${hash}`, pending);
            return formPage(200, TITLES[pending.site], pending, shown);
          }
          try {
            result = await is24SignInCode(io, waiting, fields.code ?? "");
          } catch (error) {
            if (!(error instanceof SignInRefused)) {
              delete pending.signIn;
              await deps.storage.put(`pending:${hash}`, pending);
            }
            throw error;
          }
        } else {
          const email = (fields.email ?? "").trim();
          const password = fields.password ?? "";
          if (!EMAIL_PATTERN.test(email) || email.length > MAX_EMAIL_CHARS) throw new SiteError("Enter the email address of your ImmoScout24 account.");
          if (!password || password.length > MAX_PASSWORD_CHARS) throw new SiteError("Enter your ImmoScout24 password.");
          result = await is24SignInStart(io, email, password);
        }
        if (result.kind === "code") {
          pending.signIn = result.pending;
          await deps.storage.put(`pending:${hash}`, pending);
          return formPage(200, "Enter the code", pending, shown);
        }
        await deps.saveIs24({
          access_token: result.tokens.access_token, expires_at: result.tokens.expires_at, saved_at: savedAt,
          ...(result.tokens.refresh_token ? { refresh_token: result.tokens.refresh_token } : {}),
        });
        break;
      }
      default: {
        const unhandled: never = site;
        throw new SiteError(`Unknown site ${String(unhandled)}.`);
      }
    }
  } catch (error) {
    const message = error instanceof SiteError ? error.message : way === "cookies" ? "The values could not be stored." : "The sign-in could not be completed.";
    const answer = await formPage(400, "Could not connect", pending, { ...shown, error: message, way: way === "cookies" ? "cookies" : "password" });
    if (error instanceof SignInRefused) answer.headers.set(AUTH_FAILED_HEADER, "1");
    return answer;
  }
  await finish();
  if (pending.onward !== undefined) return forward(pending.onward);
  return outcomePage(200, "Connected", true, "Connected", "You can close this tab and go back to your assistant.");
}

export async function pendingCount(storage: DurableStore): Promise<number> {
  return (await storage.list({ prefix: "pending:" })).size;
}
