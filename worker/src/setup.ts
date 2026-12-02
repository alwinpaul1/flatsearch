import { cookiesFromExport, kaFetchUserId, kaStateFromImport, wgSessionFromCookies, IS24_HOST, IS24_SSO_HOST, KA_HOST, WG_HOST, type Fetcher, type Is24State, type KaState, type WgState } from "./accountSites";
import type { SiteName } from "./sites";
import { SiteError } from "./web";

export const LINK_TTL_SECONDS = 600;
export const ONBOARDING_TTL_SECONDS = 1800;
export const MAX_ATTEMPTS = 5;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_FORM_BYTES = 32 * 1024;
const MAX_UPLOAD_BYTES = 256 * 1024;
const FIELD_LIMIT = 9000;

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
  formTarget?: string;
  step?: string;
}

export interface Onboarding {
  onward: string;
  formTarget: string;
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
  saveIs24(state: Is24State): Promise<void>;
}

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

async function discard(deps: Pick<SetupDeps, "storage" | "index">, hash: string): Promise<void> {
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

export const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);


const STYLE = `
:root{color-scheme:light dark;--bg:#f4f4f3;--card:#fff;--field:#fafaf9;--fg:#1a1a19;--soft:#4f4f4c;--muted:#70706c;--line:rgba(26,26,25,.12);--line-strong:rgba(26,26,25,.24);--accent:#1d4ed8;--solid:#1a1a19;--solid-fg:#fff;--bad:#a3261c;--bad-bg:rgba(163,38,28,.07);--good:#22744a;--shadow:0 1px 2px rgba(26,26,25,.05),0 8px 24px rgba(26,26,25,.05)}
@media (prefers-color-scheme:dark){:root{--bg:#131313;--card:#1c1c1b;--field:#161616;--fg:#ededeb;--soft:#b5b5b0;--muted:#8d8d88;--line:rgba(237,237,235,.1);--line-strong:rgba(237,237,235,.22);--accent:#8eb0ff;--solid:#ededeb;--solid-fg:#161616;--bad:#f1948a;--bad-bg:rgba(241,148,138,.09);--good:#6fc497;--shadow:none}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;display:flex;align-items:flex-start;justify-content:center;padding:48px 16px;background:var(--bg);color:var(--fg);font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:26rem;background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow);padding:32px}
.top{display:flex;align-items:center;gap:10px;margin-bottom:28px;color:var(--fg)}
.top svg{flex:none;width:30px;height:30px}
.top b{font-size:24px;line-height:1;font-weight:600;letter-spacing:-.02em}
h1{margin:0 0 16px;font-size:15px;line-height:1.4;font-weight:500;color:var(--soft)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
label{display:block;margin:0 0 8px;font-weight:500;color:var(--fg);font-size:14px}
label .mono{display:block;margin-top:2px;font-weight:400;color:var(--muted)}
input{display:block;width:100%;padding:10px 12px;border:1px solid var(--line-strong);border-radius:10px;background:var(--field);color:var(--fg);font:400 13px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:border-color .15s ease}
input:hover{border-color:var(--muted)}
input[type=text]{cursor:text}
.field{margin:0 0 16px}
.lead{margin:0 0 20px;color:var(--soft);font-size:13px;overflow-wrap:anywhere}
input::file-selector-button{margin-right:12px;padding:6px 12px;border:1px solid var(--line-strong);border-radius:8px;background:var(--card);color:var(--fg);font:inherit;cursor:pointer}
button{display:flex;align-items:center;justify-content:center;width:100%;min-height:44px;margin-top:16px;padding:10px 20px;border-radius:10px;border:1px solid transparent;background:var(--solid);color:var(--solid-fg);font:500 14px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:opacity .15s ease}
button:hover{opacity:.88}
button.quiet,a.quiet{margin-top:10px;border-color:var(--line-strong);background:transparent;color:var(--fg)}
a.quiet{display:flex;align-items:center;justify-content:center;min-height:44px;margin-top:20px;padding:10px 20px;border:1px solid var(--line-strong);border-radius:10px;font-weight:500;text-decoration:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.notice{margin:0 0 20px;padding:12px 16px;border-radius:10px;border:1px solid var(--bad);background:var(--bad-bg);color:var(--bad);font-size:13px;font-weight:500;overflow-wrap:anywhere}
.state{display:flex;align-items:center;gap:10px;margin:0 0 8px}
.state h1{margin:0;color:var(--fg)}
.dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--good)}
.dot.bad{background:var(--bad)}
.state+p{margin:0;color:var(--soft);font-size:13px}
.invited{display:flex;align-items:center;gap:10px;color:var(--soft);font-size:13px}
h2{margin:24px 0 6px;font-size:14px;line-height:1.4;font-weight:600;color:var(--fg)}
.how{margin:0 0 10px;color:var(--soft);font-size:13px}
pre{margin:0;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--field);color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}
@media (max-width:480px){body{padding:16px 12px}main{padding:24px 20px;border-radius:14px}}
@media (prefers-reduced-motion:reduce){*{transition:none}}
`;

async function styleHash(): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE)));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

const LOGO = `<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">`
  + `<path d="M4 15 16 5l12 10"/><path d="M7.5 13v13h17V13"/><circle cx="15.25" cy="18.75" r="3.25"/><path d="m17.75 21.25 2.75 2.75"/></svg>`;
export const TOP = `<div class="top">${LOGO}<b>flatsearch</b></div>`;

export async function page(status: number, title: string, body: string, formTarget = ""): Promise<Response> {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${await styleHash()}'; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

export const outcome = (good: boolean, heading: string, text: string): string =>
  `${TOP}<div class="state"><span class="dot${good ? "" : " bad"}" aria-hidden="true"></span><h1>${heading}</h1></div><p>${text}</p>`;

const gone = (): Promise<Response> => page(404, "Link not valid",
  outcome(false, "This link is not valid", "It has expired or was already used. Ask your assistant for a new one with account_login."));

const TITLES: Record<LoginSite, string> = { kleinanzeigen: "Connect Kleinanzeigen", wggesucht: "Connect WG-Gesucht", immoscout: "Connect ImmoScout24" };

const fileField = (): string =>
  `<label for="cookies_file">Upload your EditThisCookie (V3) export (.json)<span class="mono">on the site: extension icon, then Export</span></label>`
  + `<p class="lead">No extension yet? Install <a href="${EXTENSION_URL}" target="_blank" rel="noopener noreferrer">EditThisCookie (V3)</a> from the Chrome Web Store.</p>`
  + `<input id="cookies_file" name="cookies_file" type="file" accept="application/json,.json" required>`;

export const EXTENSION_URL = "https://chromewebstore.google.com/detail/editthiscookie-v3/ojfebgpkimhlhcblbalbfjblapadhbol";

export const LOGIN_HOSTS: Record<LoginSite, string> = { kleinanzeigen: "kleinanzeigen.de", wggesucht: "wg-gesucht.de", immoscout: "immobilienscout24.de" };

function form(pending: Pending, error: string): string {
  const notice = error ? `<p class="notice" role="alert">${escape(error)}</p>` : "";
  const optional = pending.onward !== undefined;
  const lead = optional
    ? `<p class="lead">${escape(pending.step ?? "")}${pending.step ? ". " : ""}Optional. To read and send messages, sign in on ${LOGIN_HOSTS[pending.site]} in this browser, `
      + `export its cookies with the EditThisCookie (V3) extension and upload the file. To do it later, skip this step and ask your assistant for account_login.</p>`
    : "";
  return `${TOP}<h1>${TITLES[pending.site]}</h1>${lead}${notice}`
    + `<form method="post" enctype="multipart/form-data">`
    + fileField()
    + `<button type="submit">Connect</button>`
    + (optional ? `<button class="quiet" type="submit" name="skip" value="1" formnovalidate>Skip for now</button>` : "")
    + `</form>`;
}

const onwardLink = (pending: Pending): string =>
  pending.onward === undefined ? "" : `<a class="quiet" href="${escape(pending.onward)}">Continue without connecting</a>`;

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

export async function handleSetup(request: Request, token: string, deps: SetupDeps): Promise<Response> {
  if (!TOKEN_PATTERN.test(token)) return gone();
  const hash = await hashToken(token);
  const pending = await deps.storage.get<Pending>(`pending:${hash}`);
  if (!pending || pending.expiresAt <= deps.now()) {
    if (pending) await discard(deps, hash);
    return gone();
  }
  const target = pending.formTarget ?? "";
  if (request.method === "GET") return page(200, TITLES[pending.site], form(pending, ""), target);
  if (request.method !== "POST") return page(405, "Not allowed", outcome(false, "Method not allowed", "Open the link again in your browser."));
  const body = await readForm(request);
  const finish = async (): Promise<void> => {
    await discard(deps, hash);
    await deps.storage.delete(`pending-site:${pending.site}`);
  };
  if (pending.onward !== undefined && body?.fields.skip) {
    await finish();
    return forward(pending.onward);
  }
  pending.attempts += 1;
  if (pending.attempts > MAX_ATTEMPTS) {
    await discard(deps, hash);
    const advice = pending.onward === undefined ? "Ask your assistant for a new link with account_login." : "Connect this site later with account_login.";
    return page(429, "Too many attempts", outcome(false, "Too many attempts", advice) + onwardLink(pending));
  }
  await deps.storage.put(`pending:${hash}`, pending);
  if (!body) return page(413, "Too large", form(pending, "The upload is too large."), target);
  const { cookiesText } = body;
  try {
    const io = { fetcher: deps.fetcher, now: deps.now };
    if (!cookiesText) throw new SiteError("Choose your EditThisCookie (V3) export file, then press Connect.");
    const site = pending.site;
    switch (site) {
      case "kleinanzeigen": {
        const jar = cookiesFromExport(cookiesText, KA_HOST);
        const access = jar.get("access_token");
        if (!access) throw new SiteError("The file has no access_token cookie for www.kleinanzeigen.de. Sign in and export again.");
        const userId = await kaFetchUserId(io, deps.kaVersion, jar);
        await deps.saveKa({ ...kaStateFromImport({ access_token: access, refresh_token: jar.get("refresh_token"), user_id: userId }), cookies: jar.header });
        break;
      }
      case "wggesucht":
        await deps.saveWg(await wgSessionFromCookies(io, cookiesFromExport(cookiesText, WG_HOST)));
        break;
      case "immoscout": {
        const web = cookiesFromExport(cookiesText, IS24_HOST);
        const sso = cookiesFromExport(cookiesText, IS24_SSO_HOST);
        if (!web.header && !sso.header) throw new SiteError("The file has no cookies for immobilienscout24.de. Sign in there and export again.");
        await deps.saveIs24({ cookies: web.header, sso_cookies: sso.header, user_id: "", saved_at: new Date(deps.now()).toISOString() });
        break;
      }
      default: {
        const unhandled: never = site;
        throw new SiteError(`Unknown site ${String(unhandled)}.`);
      }
    }
  } catch (error) {
    const message = error instanceof SiteError ? error.message : "The values could not be stored.";
    return page(400, "Could not connect", form(pending, message), target);
  }
  await finish();
  if (pending.onward !== undefined) return forward(pending.onward);
  return page(200, "Connected", outcome(true, "Connected", "You can close this tab and go back to your assistant."));
}

export async function pendingCount(storage: DurableStore): Promise<number> {
  return (await storage.list({ prefix: "pending:" })).size;
}
