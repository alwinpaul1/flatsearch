import { cookiesFromExport, is24VerifyCookies, kaFetchUserId, kaStateFromImport, wgSessionFromCookies, IS24_HOST, IS24_SSO_HOST, KA_HOST, WG_HOST, type BrowserIdentity, type Fetcher, type Is24State, type KaState, type WgState } from "./accountSites";
import { is24SignInCode, is24SignInStart, SignInRefused, type Is24SignInPending, type Is24SignInResult } from "./is24SignIn";
import type { SiteName } from "./sites";
import { SiteError } from "./web";

export const LINK_TTL_SECONDS = 600;
export const BROWSER_LINK_TTL_SECONDS = 1500;
const MAX_CHAIN_STEPS = 5;
export const MAX_BROWSER_STARTS = 10;
export const ONBOARDING_TTL_SECONDS = 1800;
export const MAX_ATTEMPTS = 5;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ACCOUNT_PATH = "/account/";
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
  formTarget?: string;
  step?: string;
  signIn?: Is24SignInPending;
  browserStarts?: number;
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

export const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);


const STYLE = `
@font-face{font-family:"Instrument Sans";font-style:normal;font-display:swap;font-weight:400 700;src:url(/join/fonts/instrument-sans-latin-wght-normal.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:"Instrument Sans";font-style:normal;font-display:swap;font-weight:400 700;src:url(/join/fonts/instrument-sans-latin-ext-wght-normal.woff2) format("woff2");unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
:root{color-scheme:light dark;--bg:#f5f5f4;--card:rgba(255,255,255,.6);--solid-card:#fff;--field:rgba(255,255,255,.62);--well:rgba(22,24,38,.05);--fg:#15161a;--soft:#3d3f47;--muted:#585a63;--line:rgba(22,24,38,.1);--line-strong:rgba(22,24,38,.2);--edge:rgba(255,255,255,.75);--accent:#0a5fd8;--solid:#15161a;--solid-fg:#fff;--bad:#a3261c;--bad-bg:rgba(163,38,28,.08);--good:#1f6b44;--good-bg:rgba(34,116,74,.12);--shadow:inset 0 1px 0 rgba(255,255,255,.95),inset 0 -14px 26px -18px rgba(255,255,255,.7),0 1px 2px rgba(22,24,38,.05),0 22px 54px -20px rgba(22,24,38,.24);--lift:inset 0 1px 0 rgba(255,255,255,.9),0 1px 2px rgba(22,24,38,.06),0 6px 16px -8px rgba(22,24,38,.18);--press:0 1px 2px rgba(0,0,0,.18),0 8px 18px -10px rgba(0,0,0,.45)}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--card:rgba(24,26,36,.5);--solid-card:#16171d;--field:rgba(255,255,255,.07);--well:rgba(255,255,255,.06);--fg:#f3f3f6;--soft:#c6c7d0;--muted:#a9aab5;--line:rgba(255,255,255,.1);--line-strong:rgba(255,255,255,.2);--edge:rgba(255,255,255,.14);--accent:#8eb4ff;--solid:#f3f3f6;--solid-fg:#111218;--bad:#f4a39a;--bad-bg:rgba(241,148,138,.12);--good:#7fd0a5;--good-bg:rgba(111,196,151,.14);--shadow:inset 0 1px 0 rgba(255,255,255,.22),inset 0 -14px 26px -18px rgba(255,255,255,.1),0 26px 60px -22px rgba(0,0,0,.7);--lift:inset 0 1px 0 rgba(255,255,255,.18),0 6px 16px -8px rgba(0,0,0,.6);--press:0 8px 18px -10px rgba(0,0,0,.7)}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){:root{--card:var(--solid-card);--field:var(--solid-card);--edge:var(--line-strong)}}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){:root{--card:var(--solid-card);--field:var(--solid-card);--edge:var(--line-strong)}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:flex-start;justify-content:center;padding:48px 16px;background-color:var(--bg);color:var(--fg);font:400 14px/1.5 "Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:26rem;background:var(--card);border:1px solid var(--edge);border-radius:28px;box-shadow:var(--shadow);-webkit-backdrop-filter:blur(22px) saturate(1.8);backdrop-filter:blur(22px) saturate(1.8);padding:32px;animation:arrive .36s cubic-bezier(.2,.8,.2,1) both}
@keyframes arrive{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
@keyframes appear{from{opacity:0}to{opacity:1}}
.top{display:flex;align-items:center;gap:12px;margin-bottom:28px;color:var(--fg)}
.top svg{flex:none;width:30px;height:30px}
.top b{font-size:24px;line-height:1;font-weight:600;letter-spacing:-.02em}
h1{margin:0 0 16px;font-size:17px;line-height:1.35;font-weight:600;letter-spacing:-.01em;color:var(--fg)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
a{color:var(--fg);text-underline-offset:2px}
label{display:block;margin:0 0 8px;font-weight:500;color:var(--fg);font-size:14px}
label .hint{display:block;margin-top:4px;font-weight:400;font-size:13px;color:var(--muted)}
input{display:block;width:100%;min-height:44px;padding:10px 14px;border:1px solid var(--line-strong);border-radius:14px;background:var(--field);box-shadow:inset 0 1px 2px rgba(22,24,38,.06);color:var(--fg);font:400 16px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:border-color .15s ease}
input:hover{border-color:var(--muted)}
input[type=text],input[type=email],input[type=password]{cursor:text}
input[type=file]{font-size:13px}
.field{margin:0 0 16px}
.lead{margin:0 0 20px;color:var(--soft);font-size:13px;overflow-wrap:anywhere}
input::file-selector-button{margin-right:12px;padding:6px 14px;border:1px solid var(--line);border-radius:999px;background:var(--solid-card);color:var(--fg);font:500 13px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}
button{display:flex;align-items:center;justify-content:center;width:100%;min-height:46px;margin-top:16px;padding:10px 20px;border-radius:999px;border:1px solid transparent;background:var(--solid);box-shadow:var(--press);color:var(--solid-fg);font:500 15px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:transform .1s ease-out,opacity .15s ease}
button:hover{opacity:.88}
button:active,a.quiet:active{transform:scale(.97)}
button.quiet,a.quiet{margin-top:12px;border-color:var(--edge);background:var(--field);box-shadow:var(--lift);color:var(--fg)}
a.quiet{display:flex;align-items:center;justify-content:center;min-height:46px;margin-top:12px;padding:10px 20px;border:1px solid var(--edge);border-radius:999px;font-weight:500;font-size:15px;text-decoration:none;transition:transform .1s ease-out,opacity .15s ease}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.notice{margin:0 0 20px;padding:12px 16px;border-radius:14px;border:1px solid var(--bad);background:var(--bad-bg);color:var(--bad);font-size:13px;font-weight:500;overflow-wrap:anywhere}
.state{display:flex;align-items:center;gap:12px;margin:0 0 8px}
.state h1{margin:0;color:var(--fg)}
.dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--good)}
.dot.bad{background:var(--bad)}
.state+p{margin:0;color:var(--soft);font-size:13px}
.invited{display:flex;align-items:center;gap:12px;color:var(--soft);font-size:13px}
h2{margin:24px 0 8px;font-size:14px;line-height:1.4;font-weight:600;color:var(--fg)}
.how{margin:0 0 8px;color:var(--soft);font-size:13px}
pre{margin:0;padding:10px 14px;border:1px solid var(--line);border-radius:14px;background:var(--well);color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}
.tag{display:inline-block;margin:0 0 12px;padding:2px 12px;border-radius:999px;background:var(--good-bg);color:var(--good);font-size:12px;line-height:1.6;font-weight:600}
.tag+h2{margin-top:0}
.gives{margin:0 0 16px;padding:0 0 0 20px;color:var(--soft);font-size:13px}
.gives li{margin:0 0 4px}
.alt{margin-top:28px;padding-top:20px;border-top:1px solid var(--line)}
.or{margin:28px 0 0;padding-top:20px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
.or+h2{margin-top:8px}
.alt summary{font-size:14px;font-weight:600;color:var(--fg);cursor:pointer;border-radius:8px}
.alt summary span{display:block;margin:2px 0 0 18px;font-weight:400;font-size:13px;color:var(--muted)}
.alt[open] summary{margin-bottom:16px}
.skip{margin-top:20px}
@media (max-width:480px){body{padding:16px 12px}main{padding:24px 20px;border-radius:24px}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){main{-webkit-backdrop-filter:none;backdrop-filter:none}}
@media (prefers-reduced-motion:reduce){*{transition:none}main{animation:appear .2s ease both}button:active,a.quiet:active{transform:none}}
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
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${await styleHash()}'; font-src 'self'; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

export const outcome = (good: boolean, heading: string, text: string): string =>
  `${TOP}<div class="state"><span class="dot${good ? "" : " bad"}" aria-hidden="true"></span><h1>${heading}</h1></div><p>${text}</p>`;

const gone = (): Promise<Response> => page(404, "Link not valid",
  outcome(false, "This link is not valid", "It has expired or was already used. Ask your assistant for a new one with account_login."));

const TITLES: Record<LoginSite, string> = { kleinanzeigen: "Connect Kleinanzeigen", wggesucht: "Connect WG-Gesucht", immoscout: "Connect ImmoScout24" };

const fileField = (): string =>
  `<label for="cookies_file">Upload your EditThisCookie (V3) export (.json)<span class="hint">On the site, click the extension icon, then Export</span></label>`
  + `<p class="lead">No extension yet? Install <a href="${EXTENSION_URL}" target="_blank" rel="noopener noreferrer">EditThisCookie (V3)</a> from the Chrome Web Store.</p>`
  + `<input id="cookies_file" name="cookies_file" type="file" accept="application/json,.json" required>`;

export const EXTENSION_URL = "https://chromewebstore.google.com/detail/editthiscookie-v3/ojfebgpkimhlhcblbalbfjblapadhbol";

export const LOGIN_HOSTS: Record<LoginSite, string> = { kleinanzeigen: "kleinanzeigen.de", wggesucht: "wg-gesucht.de", immoscout: "immobilienscout24.de" };

const skipForm = (pending: Pending): string =>
  pending.onward === undefined ? "" : `<form class="skip" method="post"><button class="quiet" type="submit" name="skip" value="1">Skip for now</button></form>`;

const SITE_NAMES: Record<LoginSite, string> = { kleinanzeigen: "Kleinanzeigen", wggesucht: "WG-Gesucht", immoscout: "ImmoScout24" };

const browserForm = (site: LoginSite, gives: string): string =>
  `<p class="tag">Recommended</p><h2>Sign in in a secure browser window</h2>`
  + `<ul class="gives"><li>${gives}</li>`
  + `<li>The ${SITE_NAMES[site]} sign-in page opens in a browser that runs on the flatsearch server only for this sign-in. `
  + `You type your password there, on ${LOGIN_HOSTS[site]} itself. flatsearch keeps only the resulting session.</li></ul>`
  + `<form method="post"><input type="hidden" name="method" value="browser"><button type="submit">Sign in in a secure browser window</button></form>`;

const chainNote = (pending: Pending): string => (pending.onward?.startsWith(ACCOUNT_PATH)
  ? " The same window then offers the sites that follow, so you sign in to Google only once." : "");

function is24Form(pending: Pending, notice: string, way: "password" | "cookies", browser: boolean): string {
  const lead = pending.onward === undefined ? ""
    : `<p class="lead">${escape(pending.step ?? "")}${pending.step ? ". " : ""}Optional. To do it later, skip this step and ask your assistant for account_login.</p>`;
  const first = browser
    ? browserForm("immoscout", "Lets flatsearch read your inbox and reply. Works with Google and Apple sign-in. The window then asks ImmoScout24 for its app sign-in, "
      + "which also allows first messages to new ads. If it shows a second sign-in page, sign in there with your ImmoScout24 email and password, or press Skip to keep the inbox and replies only.")
      + `<p class="or">Or, without the browser window</p><h2>Sign in with your ImmoScout24 email and password</h2>`
    : `<p class="tag">Recommended</p><h2>Sign in with your ImmoScout24 email and password</h2>`;
  return `${TOP}<h1>${TITLES.immoscout}</h1>${lead}${notice}`
    + first
    + `<ul class="gives"><li>Lets flatsearch read your inbox, reply and send first messages to new ads.</li>`
    + `<li>flatsearch sends your password once, only to ImmoScout24's own login server, and never stores or logs it.</li></ul>`
    + `<form method="post"><input type="hidden" name="method" value="password">`
    + `<div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" maxlength="${MAX_EMAIL_CHARS}" required></div>`
    + `<div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="${MAX_PASSWORD_CHARS}" required></div>`
    + `<button type="submit">Sign in</button></form>`
    + `<details class="alt"${way === "cookies" ? " open" : ""}><summary>No password? Upload cookies instead<span>For accounts that sign in with Google or Apple</span></summary>`
    + `<ul class="gives"><li>Lets flatsearch read your inbox and reply.</li>`
    + `<li>To send a first message to a new ad, use the ${browser ? "secure browser window or the " : ""}email sign-in above. To get a password, choose "Passwort vergessen" on the ImmoScout24 sign-in page `
    + `with the address of your Google or Apple account, then sign in above.</li></ul>`
    + `<form method="post" enctype="multipart/form-data"><input type="hidden" name="method" value="cookies">`
    + fileField()
    + `<button class="quiet" type="submit">Connect with cookies</button></form></details>`
    + skipForm(pending);
}

function is24CodeForm(pending: Pending, notice: string): string {
  const where = pending.signIn?.channel === "sms" ? "by SMS" : "by email";
  return `${TOP}<h1>Enter the code from ImmoScout24</h1>${notice}`
    + `<p class="lead">ImmoScout24 sent you a code ${where}. Enter it here to finish the sign-in.</p>`
    + `<form method="post"><input type="hidden" name="method" value="code">`
    + `<div class="field"><label for="code">Code</label><input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required></div>`
    + `<button type="submit">Finish sign-in</button></form>`
    + `<form method="post"><button class="quiet" type="submit" name="restart" value="1">Start again</button></form>`;
}

function browserFirstForm(pending: Pending, notice: string, opened: boolean): string {
  const optional = pending.onward !== undefined;
  const lead = optional
    ? `<p class="lead">${escape(pending.step ?? "")}${pending.step ? ". " : ""}Optional. To do it later, skip this step and ask your assistant for account_login.</p>`
    : "";
  return `${TOP}<h1>${TITLES[pending.site]}</h1>${lead}${notice}`
    + browserForm(pending.site, `Lets flatsearch read your inbox, reply and send first messages. Works with Google sign-in.${chainNote(pending)}`)
    + `<details class="alt"${opened ? " open" : ""}><summary>Upload cookies instead<span>If the browser window does not work for you</span></summary>`
    + `<p class="lead">Sign in on ${LOGIN_HOSTS[pending.site]} in this browser, export its cookies with the EditThisCookie (V3) extension and upload the file.</p>`
    + `<form method="post" enctype="multipart/form-data">`
    + fileField()
    + `<button class="quiet" type="submit">Connect with cookies</button></form></details>`
    + skipForm(pending);
}

function form(pending: Pending, error: string, way: "password" | "cookies" = "password", browser = false): string {
  const notice = error ? `<p class="notice" role="alert">${escape(error)}</p>` : "";
  if (pending.site === "immoscout") return pending.signIn ? is24CodeForm(pending, notice) : is24Form(pending, notice, way, browser);
  if (browser) return browserFirstForm(pending, notice, Boolean(error));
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

const NO_FILE = "Choose your EditThisCookie (V3) export file, then press Connect.";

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

const cspTarget = (pending: Pending, deps: SetupDeps): string => [pending.formTarget ?? "", deps.browser?.origin ?? ""].filter(Boolean).join(" ");

export async function handleSetup(request: Request, token: string, deps: SetupDeps): Promise<Response> {
  if (!TOKEN_PATTERN.test(token)) return gone();
  const hash = await hashToken(token);
  const pending = await deps.storage.get<Pending>(`pending:${hash}`);
  if (!pending || pending.expiresAt <= deps.now()) {
    if (pending) await discard(deps, hash);
    return gone();
  }
  const target = cspTarget(pending, deps);
  const browser = deps.browser !== undefined;
  if (request.method === "GET") return page(200, TITLES[pending.site], form(pending, "", "password", browser), target);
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
  if (deps.browser && body?.fields.method === "browser" && !pending.signIn) {
    pending.browserStarts = (pending.browserStarts ?? 0) + 1;
    if (pending.browserStarts > MAX_BROWSER_STARTS) {
      return page(429, "Too many attempts", form(pending, "This link opened the browser window too often. Ask your assistant for a new link with account_login.", "password", browser), target);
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
      const following = onward?.startsWith(ACCOUNT_PATH) ? onward.slice(ACCOUNT_PATH.length) : "";
      if (!TOKEN_PATTERN.test(following)) break;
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
    return page(429, "Too many attempts", outcome(false, "Too many attempts", advice) + onwardLink(pending));
  }
  await deps.storage.put(`pending:${hash}`, pending);
  if (!body) return page(413, "Too large", form(pending, "The upload is too large.", "password", browser), target);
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
            return page(200, TITLES[pending.site], form(pending, "", "password", browser), target);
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
          return page(200, "Enter the code", form(pending, "", "password", browser), target);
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
    const answer = await page(400, "Could not connect", form(pending, message, way === "cookies" ? "cookies" : "password", browser), target);
    if (error instanceof SignInRefused) answer.headers.set(AUTH_FAILED_HEADER, "1");
    return answer;
  }
  await finish();
  if (pending.onward !== undefined) return forward(pending.onward);
  return page(200, "Connected", outcome(true, "Connected", "You can close this tab and go back to your assistant."));
}

export async function pendingCount(storage: DurableStore): Promise<number> {
  return (await storage.list({ prefix: "pending:" })).size;
}
