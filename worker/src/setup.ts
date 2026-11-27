import { cookiesFromExport, kaAuthorizeUrl, kaCodeFromRedirect, kaExchangeCode, kaFetchUserId, kaStateFromImport, wgSessionFromCookies, KA_HOST, WG_HOST, type Fetcher, type KaState, type WgState } from "./accountSites";
import type { SiteName } from "./sites";
import { SiteError } from "./web";

export const LINK_TTL_SECONDS = 600;
export const MAX_ATTEMPTS = 5;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_FORM_BYTES = 32 * 1024;
const MAX_UPLOAD_BYTES = 256 * 1024;
const FIELD_LIMIT = 9000;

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
  site: SiteName;
  expiresAt: number;
  attempts: number;
  authorizeUrl?: string;
  verifier?: string;
  state?: string;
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
}

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function hashToken(token: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

function newToken(): string {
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

export async function mintLink(deps: Pick<SetupDeps, "storage" | "index" | "label" | "baseUrl" | "now">, site: SiteName): Promise<Minted> {
  const earlier = await deps.storage.get<string>(`pending-site:${site}`);
  if (earlier) await discard(deps, earlier);
  const token = newToken();
  const hash = await hashToken(token);
  const pending: Pending = { site, expiresAt: deps.now() + LINK_TTL_SECONDS * 1000, attempts: 0 };
  if (site === "kleinanzeigen") {
    const authorize = await kaAuthorizeUrl();
    pending.authorizeUrl = authorize.url;
    pending.verifier = authorize.verifier;
    pending.state = authorize.state;
  }
  await deps.storage.put(`pending:${hash}`, pending);
  await deps.storage.put(`pending-site:${site}`, hash);
  await deps.index.put(`setup:${hash}`, deps.label, { expirationTtl: LINK_TTL_SECONDS });
  return { url: `${deps.baseUrl}/account/${token}`, expires_in_seconds: LINK_TTL_SECONDS };
}

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const sameHost = (origin: string, requestUrl: string): boolean => {
  try {
    return new URL(origin).host === new URL(requestUrl).host;
  } catch {
    return false;
  }
};

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f4f3;--card:#fff;--field:#fafaf9;--fg:#1a1a19;--soft:#4f4f4c;--muted:#70706c;--line:rgba(26,26,25,.12);--line-strong:rgba(26,26,25,.24);--accent:#1d4ed8;--solid:#1a1a19;--solid-fg:#fff;--bad:#a3261c;--bad-bg:rgba(163,38,28,.07);--good:#22744a;--shadow:0 1px 2px rgba(26,26,25,.05),0 8px 24px rgba(26,26,25,.05)}
@media (prefers-color-scheme:dark){:root{--bg:#131313;--card:#1c1c1b;--field:#161616;--fg:#ededeb;--soft:#b5b5b0;--muted:#8d8d88;--line:rgba(237,237,235,.1);--line-strong:rgba(237,237,235,.22);--accent:#8eb0ff;--solid:#ededeb;--solid-fg:#161616;--bad:#f1948a;--bad-bg:rgba(241,148,138,.09);--good:#6fc497;--shadow:none}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;display:flex;align-items:flex-start;justify-content:center;padding:48px 16px;background:var(--bg);color:var(--fg);font:400 16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:34rem;background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow);padding:32px}
.top{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:24px;font:400 13px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted)}
.top b{font-weight:500;color:var(--fg)}
h1{margin:0 0 8px;font-size:24px;line-height:1.25;font-weight:600;letter-spacing:-.01em}
.lead{margin:0 0 24px;color:var(--soft)}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.875em}
code{padding:2px 6px;border-radius:6px;background:var(--field);border:1px solid var(--line);color:var(--fg);white-space:nowrap}
.steps{list-style:none;margin:0;padding:0;counter-reset:step}
.steps>li{position:relative;counter-increment:step;padding:0 0 24px 44px;color:var(--soft)}
.steps>li:last-child{padding-bottom:0}
.steps>li::before{content:counter(step);position:absolute;left:0;top:0;width:28px;height:28px;border-radius:50%;border:1px solid var(--line-strong);display:flex;align-items:center;justify-content:center;font:500 13px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--fg)}
.steps>li::after{content:"";position:absolute;left:14px;top:34px;bottom:6px;width:1px;background:var(--line)}
.steps>li:last-child::after{display:none}
.steps strong{display:block;font-weight:500;color:var(--fg);padding-top:2px}
.steps p{margin:4px 0 0}
label{display:block;margin:16px 0 6px;font-weight:500;color:var(--fg);font-size:15px}
label .mono{display:block;margin-top:2px;font-weight:400;color:var(--muted)}
input,textarea{display:block;width:100%;padding:10px 12px;border:1px solid var(--line-strong);border-radius:10px;background:var(--field);color:var(--fg);font:400 14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;transition:border-color .15s ease}
textarea{resize:vertical;min-height:96px;word-break:break-all}
input:hover,textarea:hover{border-color:var(--muted)}
button,.button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;margin-top:16px;padding:10px 20px;border-radius:10px;border:1px solid transparent;font:500 15px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-decoration:none;cursor:pointer;transition:opacity .15s ease,background-color .15s ease}
button{width:100%;background:var(--solid);color:var(--solid-fg)}
button:hover{opacity:.88}
.button{background:transparent;color:var(--fg);border-color:var(--line-strong)}
.button:hover{background:var(--field)}
.button::after{content:"\\2197";margin-left:8px;color:var(--muted)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.notice{margin:0 0 24px;padding:12px 16px;border-radius:10px;border:1px solid var(--bad);background:var(--bad-bg);color:var(--bad);font-weight:500}
.assure{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:14px}
details{margin:0 0 8px;border:1px solid var(--line);border-radius:10px;background:var(--field)}
summary{padding:12px 16px;cursor:pointer;font-weight:500;border-radius:10px}
details ol{margin:0;padding:0 16px 16px 36px;color:var(--soft);font-size:15px}
input[type=file]{padding:10px 12px;font:400 14px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}
input[type=file]::file-selector-button{margin-right:12px;padding:6px 12px;border:1px solid var(--line-strong);border-radius:8px;background:var(--field);color:var(--fg);font:inherit;cursor:pointer}
.sep{display:flex;align-items:center;gap:12px;margin:24px 0 4px;color:var(--muted);font-size:13px}
.sep::before,.sep::after{content:"";height:1px;flex:1;background:var(--line)}
details.alt{margin-top:24px}
details.alt p{margin:12px 16px;color:var(--soft);font-size:15px}
details li{margin-top:8px}
.state{display:flex;align-items:center;gap:12px;margin:0 0 8px}
.state h1{margin:0}
.dot{flex:none;width:10px;height:10px;border-radius:50%;background:var(--good)}
.dot.bad{background:var(--bad)}
.state+p{margin:0;color:var(--soft)}
@media (max-width:480px){body{padding:16px 12px}main{padding:24px 20px;border-radius:14px}h1{font-size:22px}}
@media (prefers-reduced-motion:reduce){*{transition:none}}
`;

async function styleHash(): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE)));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

const TOP = `<div class="top"><b>flatsearch</b><span>One-time link, valid for ${LINK_TTL_SECONDS / 60} minutes</span></div>`;

async function page(status: number, title: string, body: string): Promise<Response> {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${await styleHash()}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

const outcome = (good: boolean, heading: string, text: string): string =>
  `<div class="top"><b>flatsearch</b></div><div class="state"><span class="dot${good ? "" : " bad"}" aria-hidden="true"></span><h1>${heading}</h1></div><p>${text}</p>`;

const gone = (): Promise<Response> => page(404, "Link not valid",
  outcome(false, "This link is not valid", "It has expired or was already used. Ask your assistant for a new one with account_login."));

const TITLES: Record<SiteName, string> = { kleinanzeigen: "Connect Kleinanzeigen", wggesucht: "Connect WG-Gesucht" };

const fileField = (): string =>
  `<label for="cookies_file">Upload your EditThisCookie export (.json)<span class="mono">one file, nothing to copy</span></label>`
  + `<input id="cookies_file" name="cookies_file" type="file" accept="application/json,.json" required>`;

function kaForm(pending: Pending, error: string): string {
  const notice = error ? `<p class="notice" role="alert">${escape(error)}</p>` : "";
  return `${TOP}<h1>Connect Kleinanzeigen</h1><p class="lead">Sign in on kleinanzeigen.de in your browser, export your cookies and upload the file.</p>${notice}`
    + `<details><summary>How to get the file</summary><ol>`
    + `<li>Sign in on <code>www.kleinanzeigen.de</code> as you normally do, for example with Google.</li>`
    + `<li>Open the EditThisCookie extension and export the cookies. It copies a JSON file.</li>`
    + `<li>Upload that file below. This server reads the session from it and finds your user id for you.</li></ol></details>`
    + `<form method="post" enctype="multipart/form-data">`
    + fileField()
    + `<button type="submit">Connect</button></form>`
    + `<p class="assure">You sign in on Kleinanzeigen. This page never asks for a password.</p>`
    + `<details class="alt"><summary>Other way: sign in with Google</summary>`
    + `<p>Open the Kleinanzeigen sign-in, then copy the <code>ka-login://</code> address your browser cannot open and paste it here.</p>`
    + `<a class="button" href="${escape(pending.authorizeUrl ?? "")}" rel="noopener noreferrer" target="_blank">Open Kleinanzeigen sign-in</a>`
    + `<form method="post"><label for="callback_url">Address that starts with ka-login://</label>`
    + `<textarea id="callback_url" name="callback_url" rows="3" maxlength="${FIELD_LIMIT}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="ka-login://"></textarea>`
    + `<button type="submit">Connect</button></form></details>`;
}

function wgForm(error: string): string {
  const notice = error ? `<p class="notice" role="alert">${escape(error)}</p>` : "";
  return `${TOP}<h1>Connect WG-Gesucht</h1><p class="lead">Sign in on wg-gesucht.de in a private window, export your cookies and upload the file.</p>${notice}`
    + `<details><summary>How to get the file</summary><ol>`
    + `<li>Open a private window and sign in on <code>www.wg-gesucht.de</code>, for example with Google.</li>`
    + `<li>Open the EditThisCookie extension and export the cookies. It copies a JSON file.</li>`
    + `<li>Upload that file below. This server reads the session from it and finds your user id for you.</li>`
    + `<li>Close the private window without logging out.</li></ol></details>`
    + `<form method="post" enctype="multipart/form-data">`
    + fileField()
    + `<button type="submit">Connect</button></form>`
    + `<p class="assure">You sign in on WG-Gesucht. This page never asks for a password.</p>`;
}

function form(site: SiteName, pending: Pending, error: string): string {
  return site === "kleinanzeigen" ? kaForm(pending, error) : wgForm(error);
}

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
  if (request.method === "GET") return page(200, TITLES[pending.site], form(pending.site, pending, ""));
  if (request.method !== "POST") return page(405, "Not allowed", outcome(false, "Method not allowed", "Open the link again in your browser."));
  const origin = request.headers.get("Origin");
  if (origin !== null && sameHost(origin, request.url) === false) return page(403, "Refused", outcome(false, "Request refused", "The form was sent from another site. Open the link again on flatsearch.alwinpaul.me and do not translate the page."));
  pending.attempts += 1;
  if (pending.attempts > MAX_ATTEMPTS) {
    await discard(deps, hash);
    return page(429, "Too many attempts", outcome(false, "Too many attempts", "Ask your assistant for a new link with account_login."));
  }
  await deps.storage.put(`pending:${hash}`, pending);
  const body = await readForm(request);
  if (!body) return page(413, "Too large", form(pending.site, pending, "The upload is too large."));
  const { fields, cookiesText } = body;
  try {
    const io = { fetcher: deps.fetcher, now: deps.now };
    if (pending.site === "kleinanzeigen") {
      if ((fields.callback_url ?? "").trim()) {
        const code = kaCodeFromRedirect(fields.callback_url, pending.state ?? "");
        await deps.saveKa(await kaExchangeCode(io, deps.kaVersion, code, pending.verifier ?? ""));
      } else {
        if (!cookiesText) throw new SiteError("Choose your EditThisCookie export file, then press Connect.");
        const jar = cookiesFromExport(cookiesText, KA_HOST);
        const access = jar.get("access_token");
        if (!access) throw new SiteError("The file has no access_token cookie for www.kleinanzeigen.de. Sign in and export again.");
        const userId = await kaFetchUserId(io, deps.kaVersion, jar);
        await deps.saveKa(kaStateFromImport({ access_token: access, refresh_token: jar.get("refresh_token"), user_id: userId }));
      }
    } else {
      if (!cookiesText) throw new SiteError("Choose your EditThisCookie export file, then press Connect.");
      await deps.saveWg(await wgSessionFromCookies(io, cookiesFromExport(cookiesText, WG_HOST)));
    }
  } catch (error) {
    const message = error instanceof SiteError ? error.message : "The values could not be stored.";
    return page(400, "Could not connect", form(pending.site, pending, message));
  }
  await discard(deps, hash);
  await deps.storage.delete(`pending-site:${pending.site}`);
  return page(200, "Connected", outcome(true, "Connected", "You can close this tab and go back to your assistant."));
}

export async function pendingCount(storage: DurableStore): Promise<number> {
  return (await storage.list({ prefix: "pending:" })).size;
}
