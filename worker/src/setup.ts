import { kaAuthorizeUrl, kaCodeFromRedirect, kaExchangeCode, wgStateFromForm, type Fetcher, type KaState, type WgState } from "./accountSites";
import type { SiteName } from "./sites";
import { SiteError } from "./web";

export const LINK_TTL_SECONDS = 600;
export const MAX_ATTEMPTS = 5;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_FORM_BYTES = 32 * 1024;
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

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f5f2;--fg:#1c1b19;--muted:#5d5a54;--card:#fff;--line:#d9d6cf;--accent:#1f5fbf;--accent-fg:#fff;--bad:#a4271d}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecebe7;--muted:#a09d95;--card:#1f1f1d;--line:#34332f;--accent:#7aa7f0;--accent-fg:#101010;--bad:#f08a80}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:24px 16px}
main{max-width:34rem;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:1.25rem;margin:0 0 12px}
p,li{color:var(--muted)}
label{display:block;margin:16px 0 4px;font-weight:600;color:var(--fg)}
input,textarea{width:100%;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
button,a.button{display:inline-block;margin-top:16px;padding:10px 16px;border-radius:8px;border:0;background:var(--accent);color:var(--accent-fg);font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
.error{color:var(--bad);font-weight:600}
`;

async function styleHash(): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE)));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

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

const gone = (): Promise<Response> => page(404, "Link not valid", "<h1>This link is not valid</h1><p>It has expired or was already used. Ask for a new one with account_login.</p>");

function form(site: SiteName, pending: Pending, error: string): string {
  const notice = error ? `<p class="error" role="alert">${escape(error)}</p>` : "";
  if (site === "kleinanzeigen") {
    return `<h1>Connect Kleinanzeigen</h1>${notice}<ol>`
      + `<li>Open the Kleinanzeigen sign-in and log in there as you normally do, for example with Google.</li>`
      + `<li>At the end your browser cannot open the address that starts with <code>ka-login://</code>. Copy that whole address from the address bar.</li>`
      + `<li>Paste it below.</li></ol>`
      + `<a class="button" href="${escape(pending.authorizeUrl ?? "")}" rel="noopener noreferrer" target="_blank">Open Kleinanzeigen sign-in</a>`
      + `<form method="post"><label for="callback_url">Address that starts with ka-login://</label>`
      + `<textarea id="callback_url" name="callback_url" rows="4" required maxlength="${FIELD_LIMIT}" autocomplete="off" spellcheck="false"></textarea>`
      + `<button type="submit">Connect</button></form><p>You sign in on the real Kleinanzeigen site. This page never asks for a password.</p>`;
  }
  const field = (name: string, label: string, value = ""): string =>
    `<label for="${name}">${label}</label><input id="${name}" name="${name}" type="text" required maxlength="${FIELD_LIMIT}" autocomplete="off" spellcheck="false" value="${escape(value)}">`;
  return `<h1>Connect WG-Gesucht</h1>${notice}<p>Log in on wg-gesucht.de yourself, for example with Google. Then copy the session values from your own browser developer tools and paste them here. `
    + `This page never asks for a password.</p><form method="post">`
    + field("access_token", "access_token") + field("refresh_token", "refresh_token") + field("dev_ref_no", "dev_ref_no")
    + field("user_id", "user_id") + field("client_id", "client_id", "wg_desktop_website")
    + `<button type="submit">Connect</button></form>`;
}

async function readForm(request: Request): Promise<Record<string, string> | null> {
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_FORM_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) return null;
  return Object.fromEntries(new URLSearchParams(text));
}

export async function handleSetup(request: Request, token: string, deps: SetupDeps): Promise<Response> {
  if (!TOKEN_PATTERN.test(token)) return gone();
  const hash = await hashToken(token);
  const pending = await deps.storage.get<Pending>(`pending:${hash}`);
  if (!pending || pending.expiresAt <= deps.now()) {
    if (pending) await discard(deps, hash);
    return gone();
  }
  if (request.method === "GET") return page(200, "Connect account", form(pending.site, pending, ""));
  if (request.method !== "POST") return page(405, "Not allowed", "<h1>Method not allowed</h1>");
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== new URL(deps.baseUrl).origin) return page(403, "Refused", "<h1>Request refused</h1>");
  pending.attempts += 1;
  if (pending.attempts > MAX_ATTEMPTS) {
    await discard(deps, hash);
    return page(429, "Too many attempts", "<h1>Too many attempts</h1><p>Ask for a new link with account_login.</p>");
  }
  await deps.storage.put(`pending:${hash}`, pending);
  const fields = await readForm(request);
  if (!fields) return page(413, "Too large", form(pending.site, pending, "The form is too large."));
  try {
    const io = { fetcher: deps.fetcher, now: deps.now };
    if (pending.site === "kleinanzeigen") {
      const code = kaCodeFromRedirect(fields.callback_url ?? "", pending.state ?? "");
      await deps.saveKa(await kaExchangeCode(io, deps.kaVersion, code, pending.verifier ?? ""));
    } else {
      await deps.saveWg(wgStateFromForm(fields));
    }
  } catch (error) {
    const message = error instanceof SiteError ? error.message : "The values could not be stored.";
    return page(400, "Could not connect", form(pending.site, pending, message));
  }
  await discard(deps, hash);
  await deps.storage.delete(`pending-site:${pending.site}`);
  return page(200, "Connected", "<h1>Connected</h1><p>You can close this tab and go back to your assistant.</p>");
}

export async function pendingCount(storage: DurableStore): Promise<number> {
  return (await storage.list({ prefix: "pending:" })).size;
}
