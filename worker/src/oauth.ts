import { constantTimeEqual, digest, LABEL_PATTERN } from "./auth";
import { allowed } from "./diagnostic";
import { SECURITY_HEADERS } from "./guard";
import { BROKER_LABEL } from "./loginTicket";
import { escape, hashToken, newToken, ONBOARDING_TTL_SECONDS, outcome, page, TOP } from "./setup";
import type { FailedAuthThrottle, Limiter } from "./throttle";

export const ACCESS_PREFIX = "fso_";
export const REFRESH_PREFIX = "fsr_";
export const ACCESS_PATTERN = /^fso_[A-Za-z0-9_-]{43}$/;
export const INVITE_PATTERN = /^fsi_[A-Za-z0-9_-]{20}$/;
const REFRESH_PATTERN = /^fsr_[A-Za-z0-9_-]{43}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:$/;
const BEARER = "bearer ";

export const ACCESS_SECONDS = 3600;
export const REFRESH_SECONDS = 90 * 86400;
export const REFRESH_GRACE_SECONDS = 600;
export const CODE_SECONDS = 120;
export const MAX_OAUTH_BODY_BYTES = 16 * 1024;
const CLIENT_IDLE_SECONDS = 30 * 86400;
const MAX_IDLE_CLIENTS = 1000;
const MAX_REDIRECT_URIS = 5;
const MAX_URI_LENGTH = 512;
const MAX_STATE_LENGTH = 1024;
const MAX_NAME_LENGTH = 64;

export const AUTHORIZE_PATH = "/authorize";
export const FINISH_PREFIX = "/authorize/finish/";
export const FINISH_SECONDS = ONBOARDING_TTL_SECONDS + 300;
export const JOIN_PREFIX = "/join/";
export const INVITE_COOKIE = "__Secure-fs_invite";
export const INVITE_COOKIE_SECONDS = 3600;
const TOKEN_PATH = "/token";
const REGISTER_PATH = "/register";
export const RESOURCE_PATH = "/mcp";
export const INVITE_ROUTE_PREFIX = `${RESOURCE_PATH}/i/`;
const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1"];
const REFUSED_SCHEMES = ["http:", "javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "ftp:", "ws:", "wss:", "view-source:"];
const INVALID_INVITE = "This invite code is not valid, has expired or was already used.";
const INVALID_LINK = "It has expired, was already used or was revoked. Ask the person who sent it for a new one.";

export interface OAuthEnv {
  DB: D1Database;
  AUTH_FAILURES?: Limiter;
  DIAGNOSTIC_KEYS?: string;
}

export interface OAuthContext {
  env: OAuthEnv;
  origin: string;
  client: string;
  guard: FailedAuthThrottle;
  now: () => number;
  readBody: (request: Request) => Promise<string | null>;
  onboard: (label: string, onward: string, formTarget: string) => Promise<string>;
}

interface ClientRow {
  client_id: string;
  name: string;
  redirect_uris: string;
}

interface Asked {
  resource: string;
  routeInvite: string | null;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  challenge: string;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

const oauthError = (status: number, error: string, extra: Record<string, string> = {}): Response => json(status, { error }, extra);

async function s256(text: string): Promise<string> {
  let raw = "";
  for (const byte of new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function routeInvite(pathname: string): string | null {
  if (!pathname.startsWith(INVITE_ROUTE_PREFIX)) return null;
  const code = pathname.slice(INVITE_ROUTE_PREFIX.length);
  return INVITE_PATTERN.test(code) ? code : null;
}

export const isResourcePath = (pathname: string): boolean => pathname === RESOURCE_PATH || routeInvite(pathname) !== null;

export const resourceMetadataUrl = (origin: string, pathname: string = RESOURCE_PATH): string => `${origin}${RESOURCE_METADATA_PATH}${pathname}`;

export function accessToken(header: string | null): string | null {
  if (!header || !header.toLowerCase().startsWith(BEARER)) return null;
  const token = header.slice(BEARER.length).trim();
  return ACCESS_PATTERN.test(token) ? token : null;
}

export async function verifyAccess(env: OAuthEnv, header: string | null, now: number = Date.now()): Promise<string | null> {
  const token = accessToken(header);
  if (!token) return null;
  const row = await env.DB.prepare(
    "SELECT k.label FROM oauth_tokens t JOIN api_keys k ON k.id = t.key_id"
    + " WHERE t.sha256 = ? AND t.kind = 'access' AND t.expires > ? AND k.revoked IS NULL",
  ).bind(await hashToken(token), seconds(now)).first<{ label: string }>();
  if (!row || !LABEL_PATTERN.test(row.label) || row.label === BROKER_LABEL || allowed(env.DIAGNOSTIC_KEYS, row.label)) return null;
  return row.label;
}

export function labelFromName(name: string): string | null {
  const label = name.slice(0, MAX_NAME_LENGTH).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return LABEL_PATTERN.test(label) ? label : null;
}

function parsedRedirect(text: unknown): URL | null {
  if (typeof text !== "string" || !text || text.length > MAX_URI_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:") return url.hostname ? url : null;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.includes(url.hostname) ? url : null;
  return SCHEME_PATTERN.test(url.protocol) && !REFUSED_SCHEMES.includes(url.protocol) ? url : null;
}

const isLoopback = (url: URL): boolean => url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);

function redirectRegistered(registered: string[], asked: string): boolean {
  const url = parsedRedirect(asked);
  if (!url) return false;
  if (registered.includes(asked)) return true;
  if (!isLoopback(url)) return false;
  return registered.some((entry) => {
    const known = parsedRedirect(entry);
    return known !== null && isLoopback(known) && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
  });
}

function formTarget(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.origin : url.protocol;
}

function returnPlace(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === "https:") return url.host;
  if (url.protocol === "http:") return "an app on this computer";
  return `the ${url.protocol.slice(0, -1)} app`;
}

function resourceUrl(origin: string, value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.origin === origin && !url.hash && !url.search && (isResourcePath(url.pathname) || url.pathname === "/") ? url : null;
}

const resourceMatches = (origin: string, value: string): boolean => resourceUrl(origin, value) !== null;

async function findClient(db: D1Database, clientId: string | null): Promise<{ id: string; name: string; redirectUris: string[] } | null> {
  if (!clientId || !SECRET_PATTERN.test(clientId)) return null;
  const row = await db.prepare("SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?").bind(clientId).first<ClientRow>();
  if (!row) return null;
  let uris: unknown;
  try {
    uris = JSON.parse(row.redirect_uris);
  } catch {
    return null;
  }
  return Array.isArray(uris) ? { id: row.client_id, name: row.name, redirectUris: uris.filter((uri) => typeof uri === "string") } : null;
}

async function askedFrom(params: URLSearchParams, ctx: OAuthContext): Promise<Asked | string> {
  const client = await findClient(ctx.env.DB, params.get("client_id"));
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!client || !redirectRegistered(client.redirectUris, redirectUri)) return "Your MCP client is not registered here. Remove the server from the client, add it again and retry.";
  if (params.get("response_type") !== "code") return "Your MCP client asked for a sign-in type that this server does not support.";
  const challenge = params.get("code_challenge") ?? "";
  if (!SECRET_PATTERN.test(challenge) || params.get("code_challenge_method") !== "S256") return "Your MCP client did not send a PKCE S256 challenge.";
  const resource = params.get("resource") ?? "";
  const target = resource ? resourceUrl(ctx.origin, resource) : null;
  if (resource && target === null) return "Your MCP client asked for access to a different server.";
  const state = params.get("state") ?? "";
  if (state.length > MAX_STATE_LENGTH) return "Your MCP client sent a state value that is too long.";
  return { resource, routeInvite: target ? routeInvite(target.pathname) : null, clientId: client.id, clientName: client.name, redirectUri, state, challenge };
}

const hidden = (name: string, value: string): string => `<input type="hidden" name="${name}" value="${escape(value)}">`;

const inviteCookie = (value: string, maxAge: number): string =>
  `${INVITE_COOKIE}=${value}; Max-Age=${maxAge}; Path=${AUTHORIZE_PATH}; HttpOnly; Secure; SameSite=Lax`;

function cookieInvite(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === INVITE_COOKIE) {
      const value = part.slice(at + 1).trim();
      return INVITE_PATTERN.test(value) ? value : null;
    }
  }
  return null;
}

async function linkedInvite(request: Request, asked: Asked, ctx: OAuthContext): Promise<{ code: string; fromCookie: boolean } | null> {
  const now = seconds(ctx.now());
  if (asked.routeInvite !== null && (await usableInvite(ctx.env.DB, asked.routeInvite, now)) !== null) return { code: asked.routeInvite, fromCookie: false };
  const stored = cookieInvite(request);
  if (stored !== null && (await usableInvite(ctx.env.DB, stored, now)) !== null) return { code: stored, fromCookie: true };
  return null;
}

async function usableInvite(db: D1Database, code: string, now: number): Promise<{ expires: number | null } | null> {
  return db.prepare(
    "SELECT expires FROM invites WHERE sha256 = ? AND revoked IS NULL AND (expires IS NULL OR expires > ?) AND (max_uses IS NULL OR uses < max_uses)",
  ).bind(await hashToken(code), now).first<{ expires: number | null }>();
}

function signInForm(asked: Asked, error: string, name: string, invited: boolean): string {
  const notice = error ? `<p class="notice" role="alert">${escape(error)}</p>` : "";
  const who = asked.clientName ? `<b>${escape(asked.clientName)}</b>` : "Your MCP client";
  const inviteField = invited
    ? `<div class="field invited"><span class="dot" aria-hidden="true"></span>Your invite link is accepted. You do not need a code.</div>`
    : `<div class="field"><label for="invite_code">Invite code<span class="hint">From the person who runs this server</span></label>`
      + `<input id="invite_code" name="invite_code" type="text" required maxlength="64" autocomplete="off" autocapitalize="none" spellcheck="false"></div>`;
  return `${TOP}<h1>${invited ? "Choose a name to sign in" : "Sign in with an invite code"}</h1>`
    + `<p class="lead">${who} wants to use flatsearch. After you sign in, this page sends you back to ${escape(returnPlace(asked.redirectUri))}.</p>${notice}`
    + `<form method="post" action="${AUTHORIZE_PATH}">`
    + hidden("response_type", "code") + hidden("client_id", asked.clientId) + hidden("redirect_uri", asked.redirectUri)
    + (asked.resource ? hidden("resource", asked.resource) : "") + hidden("state", asked.state) + hidden("code_challenge", asked.challenge) + hidden("code_challenge_method", "S256")
    + `<div class="field"><label for="name">Your name<span class="hint">Letters and digits. It becomes your account label</span></label>`
    + `<input id="name" name="name" type="text" required maxlength="${MAX_NAME_LENGTH}" autocomplete="nickname" autocapitalize="none" spellcheck="false" value="${escape(name)}"></div>`
    + inviteField
    + `<button type="submit">Continue</button></form>`;
}

const refusal = (status: number, heading: string, text: string): Promise<Response> => page(status, heading, outcome(false, heading, escape(text)));

async function newKey(ctx: OAuthContext, label: string, inviteId: number): Promise<number | null> {
  if (label === BROKER_LABEL || allowed(ctx.env.DIAGNOSTIC_KEYS, label)) return null;
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const created = `${new Date(ctx.now()).toISOString().slice(0, 19)}Z`;
  const row = await ctx.env.DB.prepare(
    "INSERT INTO api_keys (label, salt, sha256, created, invite_id) SELECT ?, ?, ?, ?, ?"
    + " WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE label = ?) RETURNING id",
  ).bind(label, salt, await digest(salt, `fsk_${newToken()}`), created, inviteId, label).first<{ id: number }>();
  return row?.id ?? null;
}

async function activeKey(ctx: OAuthContext, label: string): Promise<number | null> {
  if (!LABEL_PATTERN.test(label) || label === BROKER_LABEL || allowed(ctx.env.DIAGNOSTIC_KEYS, label)) return null;
  const row = await ctx.env.DB.prepare("SELECT id FROM api_keys WHERE label = ? AND revoked IS NULL").bind(label).first<{ id: number }>();
  return row?.id ?? null;
}

export const agentPrompt = (server: string): string =>
  `Add the remote MCP server "flatsearch" at ${server} (Streamable HTTP, no API key or header; it signs in with OAuth in my browser). `
  + `For Claude Code run: claude mcp add --transport http flatsearch ${server} . For Codex run: codex mcp add flatsearch --url ${server} . `
  + "Then start the sign-in so the browser page opens, and tell me when it is connected.";

export interface JoinData {
  server: string;
  code: string;
  expires: string | null;
  commands: { claudeCode: string; codex: string; codexLogin: string; mcpRemote: string; agent: string };
}

export const JOIN_ASSETS = `${JOIN_PREFIX}assets/`;
export const JOIN_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const JSON_BREAKERS: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029" };

export const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => JSON_BREAKERS[c]);

export const joinData = (server: string, code: string, expires: number | null): JoinData => ({
  server,
  code,
  expires: expires === null ? null : new Date(expires * 1000).toISOString().slice(0, 10),
  commands: {
    claudeCode: `claude mcp add --transport http flatsearch ${server}`,
    codex: `codex mcp add flatsearch --url ${server}`,
    codexLogin: "codex mcp login flatsearch",
    mcpRemote: `npx -y mcp-remote ${server}`,
    agent: agentPrompt(server),
  },
});

const plain = (heading: string, how: string, command: string): string => `<h2>${heading}</h2><p>${how}</p><pre>${escape(command)}</pre>`;

function joinFallback(data: JoinData): string {
  const until = data.expires === null ? "" : ` This invite works until ${data.expires}.`;
  return `<noscript><div class="nojs"><h1>Add flatsearch to your AI agent</h1>`
    + `<p>This page needs JavaScript for its copy buttons. Without it, copy a command below by hand.${until}</p>`
    + plain("Claude Code", "Run this in a terminal. Then type /mcp in Claude Code and choose flatsearch to sign in.", data.commands.claudeCode)
    + plain("Claude Desktop and claude.ai", "Open Settings, then Connectors. Choose Add custom connector and paste this address.", data.server)
    + plain("Codex", `Run this in a terminal. If no sign-in page opens, run ${data.commands.codexLogin}.`, data.commands.codex)
    + plain("Any agent", "Paste this message into your agent and it adds the server for you.", data.commands.agent)
    + plain("mcp-remote", "A client that only starts local servers can use mcp-remote as its command.", data.commands.mcpRemote)
    + plain("Invite code", "If the sign-in page still asks for a code, enter this one.", data.code)
    + `</div></noscript>`;
}

export function joinPage(data: JoinData): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><title>Join flatsearch</title>`
    + `<link rel="stylesheet" href="${JOIN_ASSETS}join.css"></head><body><div id="root"></div>${joinFallback(data)}`
    + `<script id="join-data" type="application/json">${scriptJson(data)}</script>`
    + `<script type="module" src="${JOIN_ASSETS}join.js"></script></body></html>`;
  return new Response(html, {
    headers: {
      ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": JOIN_CSP,
    },
  });
}

export async function join(request: Request, url: URL, ctx: OAuthContext): Promise<Response> {
  const heading = "This invite link is not valid";
  if (request.method !== "GET") {
    const response = await refusal(405, "Method not allowed", "Open the link in your browser.");
    response.headers.set("Allow", "GET");
    return response;
  }
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) {
    const response = await refusal(429, "Too many attempts", "Wait a minute, then open the link again.");
    response.headers.set("Retry-After", String(wait));
    return response;
  }
  const code = url.pathname.slice(JOIN_PREFIX.length);
  if (!INVITE_PATTERN.test(code)) return refusal(404, heading, INVALID_LINK);
  const now = seconds(ctx.now());
  const invite = await usableInvite(ctx.env.DB, code, now);
  if (!invite) {
    if (await ctx.guard.fail(ctx.client, ctx.env.AUTH_FAILURES)) console.warn(`blocked ${ctx.client} after repeated invalid invite links`);
    return refusal(404, heading, INVALID_LINK);
  }
  const response = joinPage(joinData(`${ctx.origin}${INVITE_ROUTE_PREFIX}${code}`, code, invite.expires));
  const maxAge = invite.expires === null ? INVITE_COOKIE_SECONDS : Math.min(INVITE_COOKIE_SECONDS, invite.expires - now);
  response.headers.append("Set-Cookie", inviteCookie(code, maxAge));
  return response;
}

const leave = (location: string): Response => new Response(null, { status: 303, headers: { ...SECURITY_HEADERS, Location: location } });

async function finish(request: Request, token: string, ctx: OAuthContext): Promise<Response> {
  const expired = (): Promise<Response> => refusal(400, "This sign-in has expired", "Start the sign-in again from your MCP client.");
  if (request.method !== "GET" || !SECRET_PATTERN.test(token)) return expired();
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const row = await db.prepare("DELETE FROM oauth_finishes WHERE sha256 = ? RETURNING key_id, client_id, redirect_uri, challenge, state, expires")
    .bind(await hashToken(token)).first<{ key_id: number; client_id: string; redirect_uri: string; challenge: string; state: string; expires: number }>();
  if (!row || row.expires <= now) return expired();
  const key = await db.prepare("SELECT id FROM api_keys WHERE id = ? AND revoked IS NULL").bind(row.key_id).first<{ id: number }>();
  if (!key) return expired();
  const code = newToken();
  await db.prepare("INSERT INTO oauth_codes (sha256, key_id, client_id, redirect_uri, challenge, expires) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await hashToken(code), row.key_id, row.client_id, row.redirect_uri, row.challenge, now + CODE_SECONDS).run();
  const back = new URL(row.redirect_uri);
  back.searchParams.set("code", code);
  if (row.state) back.searchParams.set("state", row.state);
  back.searchParams.set("iss", ctx.origin);
  return leave(back.href);
}

export async function authorize(request: Request, url: URL, ctx: OAuthContext): Promise<Response> {
  if (url.pathname.startsWith(FINISH_PREFIX)) return finish(request, url.pathname.slice(FINISH_PREFIX.length), ctx);
  if (request.method === "GET") {
    const asked = await askedFrom(url.searchParams, ctx);
    if (typeof asked === "string") return refusal(400, "This sign-in request is not valid", asked);
    const invited = (await linkedInvite(request, asked, ctx)) !== null;
    return page(200, "Sign in to flatsearch", signInForm(asked, "", "", invited), formTarget(asked.redirectUri));
  }
  if (request.method !== "POST") {
    const response = await refusal(405, "Method not allowed", "Start the sign-in again from your MCP client.");
    response.headers.set("Allow", "GET, POST");
    return response;
  }
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) {
    const response = await refusal(429, "Too many attempts", "Wait a minute, then start the sign-in again from your MCP client.");
    response.headers.set("Retry-After", String(wait));
    return response;
  }
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== "null" && origin !== ctx.origin) return refusal(403, "This sign-in request is not valid", "The form was sent from another site.");
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return refusal(415, "This sign-in request is not valid", "Start the sign-in again from your MCP client.");
  }
  const text = await ctx.readBody(request);
  if (text === null) return refusal(413, "This sign-in request is not valid", "The form is too large.");
  const params = new URLSearchParams(text);
  const asked = await askedFrom(params, ctx);
  if (typeof asked === "string") return refusal(400, "This sign-in request is not valid", asked);
  const target = formTarget(asked.redirectUri);
  const name = (params.get("name") ?? "").trim().slice(0, MAX_NAME_LENGTH);
  const typed = (params.get("invite_code") ?? "").trim();
  const linked = typed ? null : await linkedInvite(request, asked, ctx);
  const again = (status: number, message: string, invited = linked !== null): Promise<Response> =>
    page(status, "Sign in to flatsearch", signInForm(asked, message, name, invited), target);
  const refuse = async (): Promise<Response> => {
    if (await ctx.guard.fail(ctx.client, ctx.env.AUTH_FAILURES)) console.warn(`blocked ${ctx.client} after repeated failed sign-ins`);
    return again(403, INVALID_INVITE, false);
  };
  const inviteCode = typed || linked?.code || "";
  if (!INVITE_PATTERN.test(inviteCode)) return refuse();
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const invite = await db.prepare(
    "UPDATE invites SET uses = uses + 1 WHERE sha256 = ? AND revoked IS NULL AND (expires IS NULL OR expires > ?)"
    + " AND (max_uses IS NULL OR uses < max_uses) RETURNING id, label",
  ).bind(await hashToken(inviteCode), now).first<{ id: number; label: string | null }>();
  if (!invite) return refuse();
  const refund = (): Promise<unknown> => db.prepare("UPDATE invites SET uses = uses - 1 WHERE id = ? AND uses > 0").bind(invite.id).run();
  let label: string;
  let keyId: number | null;
  if (invite.label !== null) {
    label = invite.label;
    keyId = await activeKey(ctx, label);
    if (keyId === null) {
      await refund();
      return refuse();
    }
  } else {
    const wanted = labelFromName(name);
    if (wanted === null) {
      await refund();
      return again(400, "Enter a name with at least one letter or digit.");
    }
    label = wanted;
    keyId = await newKey(ctx, label, invite.id);
    if (keyId === null) {
      await refund();
      return again(409, "That name is taken. Choose another one.");
    }
  }
  const finishToken = newToken();
  await db.batch([
    db.prepare("DELETE FROM oauth_finishes WHERE expires <= ?").bind(now),
    db.prepare("INSERT INTO oauth_finishes (sha256, key_id, client_id, redirect_uri, challenge, state, expires) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(await hashToken(finishToken), keyId, asked.clientId, asked.redirectUri, asked.challenge, asked.state, now + FINISH_SECONDS),
  ]);
  console.log(`signin key=${label} invite=${invite.id}`);
  const onward = leave(await ctx.onboard(label, `${FINISH_PREFIX}${finishToken}`, target));
  if (linked?.fromCookie) onward.headers.append("Set-Cookie", inviteCookie("", 0));
  return onward;
}

async function issue(db: D1Database, keyId: number, clientId: string, now: number): Promise<Response> {
  const access = `${ACCESS_PREFIX}${newToken()}`;
  const refresh = `${REFRESH_PREFIX}${newToken()}`;
  const insert = "INSERT INTO oauth_tokens (sha256, kind, key_id, client_id, expires) VALUES (?, ?, ?, ?, ?)";
  await db.batch([
    db.prepare("DELETE FROM oauth_tokens WHERE expires <= ?").bind(now),
    db.prepare("DELETE FROM oauth_codes WHERE expires <= ?").bind(now),
    db.prepare(insert).bind(await hashToken(access), "access", keyId, clientId, now + ACCESS_SECONDS),
    db.prepare(insert).bind(await hashToken(refresh), "refresh", keyId, clientId, now + REFRESH_SECONDS),
  ]);
  return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh }, { Pragma: "no-cache" });
}

async function token(request: Request, ctx: OAuthContext): Promise<Response> {
  if (request.method !== "POST") return oauthError(405, "invalid_request", { Allow: "POST" });
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) return oauthError(429, "temporarily_unavailable", { "Retry-After": String(wait) });
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return oauthError(400, "invalid_request");
  const text = await ctx.readBody(request);
  if (text === null) return oauthError(413, "invalid_request");
  const params = new URLSearchParams(text);
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const refuse = async (error: string): Promise<Response> => {
    if (await ctx.guard.fail(ctx.client, ctx.env.AUTH_FAILURES)) console.warn(`blocked ${ctx.client} after repeated failed token requests`);
    return oauthError(400, error);
  };
  const clientId = params.get("client_id") ?? "";
  const resource = params.get("resource");
  if (resource !== null && !resourceMatches(ctx.origin, resource)) return oauthError(400, "invalid_target");
  const grant = params.get("grant_type");
  if (grant === "authorization_code") {
    const code = params.get("code") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    if (!SECRET_PATTERN.test(code) || !VERIFIER_PATTERN.test(verifier) || !SECRET_PATTERN.test(clientId)) return refuse("invalid_grant");
    const row = await db.prepare("DELETE FROM oauth_codes WHERE sha256 = ? RETURNING key_id, client_id, redirect_uri, challenge, expires")
      .bind(await hashToken(code)).first<{ key_id: number; client_id: string; redirect_uri: string; challenge: string; expires: number }>();
    if (!row || row.expires <= now || row.client_id !== clientId) return refuse("invalid_grant");
    const redirectUri = params.get("redirect_uri");
    if (redirectUri !== null && redirectUri !== row.redirect_uri) return refuse("invalid_grant");
    if (!constantTimeEqual(await s256(verifier), row.challenge)) return refuse("invalid_grant");
    const key = await db.prepare("SELECT id FROM api_keys WHERE id = ? AND revoked IS NULL").bind(row.key_id).first<{ id: number }>();
    if (!key) return refuse("invalid_grant");
    return issue(db, row.key_id, clientId, now);
  }
  if (grant === "refresh_token") {
    const refresh = params.get("refresh_token") ?? "";
    if (!REFRESH_PATTERN.test(refresh)) return refuse("invalid_grant");
    const hash = await hashToken(refresh);
    const row = await db.prepare(
      "SELECT t.key_id, t.client_id FROM oauth_tokens t JOIN api_keys k ON k.id = t.key_id"
      + " WHERE t.sha256 = ? AND t.kind = 'refresh' AND t.expires > ? AND k.revoked IS NULL",
    ).bind(hash, now).first<{ key_id: number; client_id: string }>();
    if (!row || row.client_id !== clientId) return refuse("invalid_grant");
    await db.prepare("UPDATE oauth_tokens SET expires = MIN(expires, ?) WHERE sha256 = ?").bind(now + REFRESH_GRACE_SECONDS, hash).run();
    return issue(db, row.key_id, clientId, now);
  }
  return oauthError(400, "unsupported_grant_type");
}

async function register(request: Request, ctx: OAuthContext): Promise<Response> {
  if (request.method !== "POST") return oauthError(405, "invalid_request", { Allow: "POST" });
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) return oauthError(429, "temporarily_unavailable", { "Retry-After": String(wait) });
  if (ctx.env.AUTH_FAILURES) {
    const within = await ctx.env.AUTH_FAILURES.limit({ key: `register:${ctx.client}` }).then((result) => result.success, () => true);
    if (!within) return oauthError(429, "temporarily_unavailable", { "Retry-After": "60" });
  }
  const text = await ctx.readBody(request);
  if (text === null) return oauthError(413, "invalid_client_metadata");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError(400, "invalid_client_metadata");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return oauthError(400, "invalid_client_metadata");
  const { redirect_uris: uris, client_name: clientName } = body as Record<string, unknown>;
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every((uri) => parsedRedirect(uri) !== null)) {
    return oauthError(400, "invalid_redirect_uri");
  }
  const name = typeof clientName === "string" ? clientName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) : "";
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const clientId = newToken();
  const idle = "client_id NOT IN (SELECT client_id FROM oauth_tokens) AND client_id NOT IN (SELECT client_id FROM oauth_codes)"
    + " AND client_id NOT IN (SELECT client_id FROM oauth_finishes)";
  await db.batch([
    db.prepare(`DELETE FROM oauth_clients WHERE created < ? AND ${idle}`).bind(now - CLIENT_IDLE_SECONDS),
    db.prepare(`DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE ${idle} ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET ?)`)
      .bind(MAX_IDLE_CLIENTS - 1),
    db.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, created) VALUES (?, ?, ?, ?)").bind(clientId, name, JSON.stringify(uris), now),
  ]);
  return json(201, {
    client_id: clientId, client_id_issued_at: now, client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  });
}

function metadata(request: Request, body: unknown): Response {
  return request.method === "GET" ? json(200, body) : oauthError(405, "invalid_request", { Allow: "GET" });
}

export async function oauthRoute(request: Request, url: URL, ctx: OAuthContext): Promise<Response | null> {
  const path = url.pathname;
  if (path === RESOURCE_METADATA_PATH || (path.startsWith(RESOURCE_METADATA_PATH) && isResourcePath(path.slice(RESOURCE_METADATA_PATH.length)))) {
    return metadata(request, {
      resource: `${ctx.origin}${path.slice(RESOURCE_METADATA_PATH.length) || RESOURCE_PATH}`, authorization_servers: [ctx.origin], bearer_methods_supported: ["header"], resource_name: "flatsearch",
    });
  }
  if (path === SERVER_METADATA_PATH) {
    return metadata(request, {
      issuer: ctx.origin,
      authorization_endpoint: `${ctx.origin}${AUTHORIZE_PATH}`,
      token_endpoint: `${ctx.origin}${TOKEN_PATH}`,
      registration_endpoint: `${ctx.origin}${REGISTER_PATH}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (path === TOKEN_PATH) return token(request, ctx);
  if (path === REGISTER_PATH) return register(request, ctx);
  return null;
}
