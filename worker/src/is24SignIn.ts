import {
  exchange, is24CodeToken, isObject, mergeCookies, IS24_APP_CLIENT, IS24_APP_USER_AGENT, IS24_SCOPE,
  type Io, type Is24Tokens, type Json, type Reply,
} from "./accountSites";
import { SiteBlocked, SiteError } from "./web";

export const IS24_LOGIN_BASE = "https://login.immobilienscout24.de";
export const IS24_AUTHORIZE = `${IS24_LOGIN_BASE}/oauth2/aus1227au6oBg6hGH417/v1/authorize`;
export const IS24_APP_REDIRECT = "immobilienscout24.de:/loginCallback";
export const IS24_PROBE_ADDRESS = "nobody@example.invalid";
export const IS24_PROBE_PASSWORD = "wrong-password-probe";
const IDX_TYPE = "application/json; okta-version=1.0.0";
const MAX_HOPS = 6;
const MAX_STATE_CHARS = 16000;
const CODE_PATTERN = /^[0-9]{4,10}$/;

export type Is24CodeChannel = "email" | "sms";

export interface Is24SignInPending {
  stateHandle: string;
  cookies: string;
  verifier: string;
  channel: Is24CodeChannel;
}

export type Is24SignInResult =
  | { kind: "tokens"; tokens: Is24Tokens }
  | { kind: "code"; pending: Is24SignInPending };

export interface Is24SignInTrace {
  step: string;
  status: number | null;
  remediations: string[];
  authenticator: string;
  messages: string[];
  challenge: boolean;
}

export class SignInRefused extends SiteError {}
export class SignInUnsupported extends SiteError {}

const base64url = (bytes: Uint8Array): string => {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const APP_CODE_PATTERN = /^[A-Za-z0-9._~-]{8,512}$/;
export const APP_STATE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export interface Is24AppSecret {
  verifier: string;
  state: string;
}

export interface Is24AppChallenge {
  challenge: string;
  state: string;
}

export const pkceChallenge = async (verifier: string): Promise<string> =>
  base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

export const newAppSecret = (): Is24AppSecret => ({
  verifier: base64url(crypto.getRandomValues(new Uint8Array(32))), state: base64url(crypto.getRandomValues(new Uint8Array(18))),
});

export async function appChallenge(secret: Is24AppSecret): Promise<Is24AppChallenge> {
  return { challenge: await pkceChallenge(secret.verifier), state: secret.state };
}

export function is24AppCodeTokens(io: Io, code: string, secret: Is24AppSecret): Promise<Is24Tokens> {
  return is24CodeToken(io, code, secret.verifier, IS24_APP_REDIRECT);
}

const CHALLENGE_WORDS = /awswaf|captcha|challenge\.js|kein roboter|incapsula/i;

interface Flow {
  io: Io;
  cookies: string;
  verifier: string;
  password: string | null;
  code: string | null;
  trace?: Is24SignInTrace[];
}

const listOf = (value: unknown): Json[] => (isObject(value) && Array.isArray(value.value) ? value.value.filter(isObject) : []);

const remediationsOf = (body: unknown): Json[] => (isObject(body) ? listOf(body.remediation) : []);

const safeKey = (value: unknown): string => (typeof value === "string" ? value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 80) : "");

function messageKeys(body: unknown): string[] {
  if (!isObject(body)) return [];
  return listOf(body.messages).map((item) => safeKey(isObject(item.i18n) ? item.i18n.key : "") || "unnamed").slice(0, 8);
}

function currentType(body: unknown): string {
  if (!isObject(body)) return "";
  for (const name of ["currentAuthenticatorEnrollment", "currentAuthenticator"]) {
    const holder = body[name];
    if (isObject(holder) && isObject(holder.value)) return safeKey(holder.value.type);
  }
  return "";
}

function note(flow: Flow, step: string, reply: Reply | null): void {
  flow.trace?.push({
    step, status: reply?.status ?? null,
    remediations: remediationsOf(reply?.json).map((item) => safeKey(item.name)).slice(0, 12),
    authenticator: currentType(reply?.json), messages: messageKeys(reply?.json),
    challenge: reply ? reply.json === undefined && CHALLENGE_WORDS.test(reply.text.slice(0, 200000)) : false,
  });
}

async function call(flow: Flow, step: string, method: "GET" | "POST", url: string, payload?: unknown): Promise<Reply> {
  const headers: Record<string, string> = { Accept: method === "GET" ? "text/html" : IDX_TYPE, "User-Agent": IS24_APP_USER_AGENT };
  if (flow.cookies) headers.Cookie = flow.cookies;
  let reply: Reply;
  try {
    reply = await exchange(flow.io.fetcher, method, url, headers, payload);
  } catch (error) {
    note(flow, step, null);
    throw error;
  }
  flow.cookies = mergeCookies(flow.cookies, reply.setCookies);
  note(flow, step, reply);
  if (reply.status === 429) throw new SiteError("The ImmoScout24 sign-in is rate limiting this server. Wait a few minutes before trying again.");
  if (reply.json === undefined && (reply.status === 403 || CHALLENGE_WORDS.test(reply.text.slice(0, 200000)))) {
    throw new SiteBlocked("The ImmoScout24 sign-in answered with a block or bot check. This server never bypasses it. Use the cookie upload instead.");
  }
  if (reply.status >= 500) throw new SiteError(`The ImmoScout24 sign-in answered with status ${reply.status}. Try again later.`);
  return reply;
}

function stateTokenFrom(html: string): string {
  const found = /"stateToken"\s*:\s*"([^"]{20,16000})"/.exec(html);
  if (!found) return "";
  return found[1].replace(/\\x([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function handleOf(body: unknown, fallback: string): string {
  const handle = isObject(body) && typeof body.stateHandle === "string" ? body.stateHandle : fallback;
  if (!handle || handle.length > MAX_STATE_CHARS) throw new SiteError("The ImmoScout24 sign-in returned no usable state. Try again.");
  return handle;
}

const fieldsOf = (remediation: Json): Json[] => (Array.isArray(remediation.value) ? remediation.value.filter(isObject) : []);

interface Choice {
  type: string;
  authenticator: Record<string, string>;
}

function choices(body: unknown, remediation: Json): Choice[] {
  const known = new Map<string, string>();
  if (isObject(body)) {
    for (const holder of [body.authenticatorEnrollments, body.authenticators]) {
      for (const item of listOf(holder)) if (typeof item.id === "string") known.set(item.id, safeKey(item.type));
    }
  }
  const field = fieldsOf(remediation).find((item) => item.name === "authenticator");
  const options = field && Array.isArray(field.options) ? field.options.filter(isObject) : [];
  const out: Choice[] = [];
  for (const option of options) {
    const form = isObject(option.value) && isObject(option.value.form) && Array.isArray(option.value.form.value) ? option.value.form.value.filter(isObject) : [];
    const authenticator: Record<string, string> = {};
    for (const part of form) {
      if (typeof part.name !== "string") continue;
      if (typeof part.value === "string") authenticator[part.name] = part.value;
      else if (part.name === "methodType" && Array.isArray(part.options)) {
        const methods = part.options.filter(isObject).map((item) => (typeof item.value === "string" ? item.value : ""));
        const method = methods.find((item) => item === "sms") ?? methods.find((item) => item === "email") ?? methods.find((item) => item === "password");
        if (method) authenticator.methodType = method;
      }
    }
    if (!authenticator.id) continue;
    const related = isObject(option.relatesTo) ? safeKey(option.relatesTo.type) : "";
    const type = known.get(authenticator.id) || related || (authenticator.methodType === "sms" ? "phone" : authenticator.methodType ?? "");
    out.push({ type, authenticator });
  }
  return out;
}

function successLink(body: unknown): string {
  if (!isObject(body)) return "";
  for (const name of ["success", "successWithInteractionCode"]) {
    const holder = body[name];
    if (isObject(holder) && typeof holder.href === "string" && holder.href.startsWith(`${IS24_LOGIN_BASE}/`)) return holder.href;
  }
  return "";
}

function refusal(keys: string[], stage: "password" | "code"): SiteError {
  if (keys.some((key) => /E0000004|authfailed|password\.passcode\.invalid|incorrect/i.test(key)) && stage === "password") {
    return new SignInRefused("ImmoScout24 did not accept this email and password. Check both and try again.");
  }
  if (stage === "code" && keys.some((key) => /E0000068|passcode|invalid|E0000004/i.test(key))) {
    return new SignInRefused("ImmoScout24 did not accept this code. Check it and try again.");
  }
  if (keys.some((key) => /locked|E0000119|E0000069/i.test(key))) {
    return new SiteError("ImmoScout24 has locked this account for now. Unlock it on immobilienscout24.de, then try again.");
  }
  return new SiteError(`ImmoScout24 refused the sign-in (${keys.join(", ") || "no reason given"}).`);
}

async function finish(flow: Flow, link: string): Promise<Is24SignInResult> {
  const reply = await call(flow, "redirect", "GET", link);
  const location = reply.headers.get("location") ?? "";
  if (!location.startsWith("immobilienscout24.de:")) throw new SiteError(`The ImmoScout24 sign-in did not hand back to the app (HTTP ${reply.status}).`);
  const query = new URLSearchParams(location.includes("?") ? location.slice(location.indexOf("?") + 1) : "");
  const code = query.get("code") ?? "";
  if (!code) throw new SiteError(`The ImmoScout24 sign-in ended without a code (${safeKey(query.get("error")) || "no reason given"}).`);
  return { kind: "tokens", tokens: await is24CodeToken(flow.io, code, flow.verifier, IS24_APP_REDIRECT) };
}

async function advance(flow: Flow, first: Reply, firstHandle: string): Promise<Is24SignInResult> {
  let reply = first;
  let handle = firstHandle;
  let passwordSent = false;
  let codeSent = false;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const body = reply.json;
    const link = successLink(body);
    if (link) return finish(flow, link);
    handle = handleOf(body, handle);
    const errors = isObject(body) ? listOf(body.messages).filter((item) => item.class === "ERROR") : [];
    if (errors.length || reply.status >= 400) throw refusal(messageKeys(body), codeSent ? "code" : "password");
    const remediations = remediationsOf(body);
    const names = remediations.map((item) => safeKey(item.name));
    const challenge = remediations.find((item) => item.name === "challenge-authenticator");
    const select = remediations.find((item) => item.name === "select-authenticator-authenticate");
    const current = currentType(body);
    if (challenge && current === "password") {
      if (flow.password === null || passwordSent) throw new SignInUnsupported("ImmoScout24 asked for the password again. Start the sign-in again.");
      passwordSent = true;
      reply = await call(flow, "password", "POST", `${IS24_LOGIN_BASE}/idp/idx/challenge/answer`, { credentials: { passcode: flow.password }, stateHandle: handle });
      continue;
    }
    if (challenge && (current === "email" || current === "phone")) {
      if (flow.code === null || codeSent) {
        return { kind: "code", pending: { stateHandle: handle, cookies: flow.cookies, verifier: flow.verifier, channel: current === "email" ? "email" : "sms" } };
      }
      codeSent = true;
      reply = await call(flow, "code", "POST", `${IS24_LOGIN_BASE}/idp/idx/challenge/answer`, { credentials: { passcode: flow.code }, stateHandle: handle });
      continue;
    }
    if (select) {
      const offered = choices(body, select);
      const wanted = passwordSent || flow.password === null ? ["email", "phone"] : ["password"];
      const pick = wanted.map((type) => offered.find((item) => item.type === type)).find((item) => item !== undefined);
      if (pick) {
        reply = await call(flow, `select ${pick.type}`, "POST", `${IS24_LOGIN_BASE}/idp/idx/challenge`, { authenticator: pick.authenticator, stateHandle: handle });
        continue;
      }
    }
    throw new SignInUnsupported(`ImmoScout24 asks for a sign-in step that this page cannot do (${names.join(", ") || "none offered"}). Use the cookie upload instead.`);
  }
  throw new SignInUnsupported("The ImmoScout24 sign-in took too many steps. Use the cookie upload instead.");
}

export async function is24SignInStart(io: Io, email: string, password: string, trace?: Is24SignInTrace[]): Promise<Is24SignInResult> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await pkceChallenge(verifier);
  const flow: Flow = { io, cookies: "", verifier, password, code: null, trace };
  const query = new URLSearchParams({
    client_id: IS24_APP_CLIENT, response_type: "code", scope: IS24_SCOPE, redirect_uri: IS24_APP_REDIRECT,
    code_challenge: challenge, code_challenge_method: "S256", state: base64url(crypto.getRandomValues(new Uint8Array(12))),
  });
  const opened = await call(flow, "authorize", "GET", `${IS24_AUTHORIZE}?${query}`);
  const stateToken = opened.status === 200 ? stateTokenFrom(opened.text) : "";
  if (!stateToken) throw new SiteError(`The ImmoScout24 sign-in page did not open as expected (HTTP ${opened.status}).`);
  const intro = await call(flow, "introspect", "POST", `${IS24_LOGIN_BASE}/idp/idx/introspect`, { stateToken });
  const identify = remediationsOf(intro.json).find((item) => item.name === "identify");
  if (intro.status !== 200 || !identify) throw new SignInUnsupported(`The ImmoScout24 sign-in did not offer an email step (HTTP ${intro.status}). Use the cookie upload instead.`);
  const handle = handleOf(intro.json, "");
  const inline = fieldsOf(identify).some((item) => item.name === "credentials");
  const identified = await call(flow, "identify", "POST", `${IS24_LOGIN_BASE}/idp/idx/identify`,
    { identifier: email, ...(inline ? { credentials: { passcode: password } } : {}), stateHandle: handle });
  if (inline) flow.password = null;
  return advance(flow, identified, handle);
}

export async function is24SignInCode(io: Io, pending: Is24SignInPending, code: string, trace?: Is24SignInTrace[]): Promise<Is24SignInResult> {
  const digits = code.replace(/[\s-]/g, "");
  if (!CODE_PATTERN.test(digits)) throw new SignInRefused("Enter the code from ImmoScout24, digits only.");
  const flow: Flow = { io, cookies: pending.cookies, verifier: pending.verifier, password: null, code: digits, trace };
  const reply = await call(flow, "code", "POST", `${IS24_LOGIN_BASE}/idp/idx/challenge/answer`, { credentials: { passcode: digits }, stateHandle: pending.stateHandle });
  flow.code = null;
  const link = successLink(reply.json);
  if (link) return finish(flow, link);
  const errors = isObject(reply.json) ? listOf(reply.json.messages).filter((item) => item.class === "ERROR") : [];
  if (errors.length || reply.status >= 400) throw refusal(messageKeys(reply.json), "code");
  throw new SignInUnsupported("ImmoScout24 asks for another sign-in step that this page cannot do. Use the cookie upload instead.");
}

export async function is24SignInProbe(io: Io): Promise<{ outcome: string; detail: string; steps: Is24SignInTrace[] }> {
  const steps: Is24SignInTrace[] = [];
  try {
    const result = await is24SignInStart(io, IS24_PROBE_ADDRESS, IS24_PROBE_PASSWORD, steps);
    return { outcome: result.kind === "tokens" ? "unexpected_tokens" : "code_requested", detail: "", steps };
  } catch (error) {
    const outcome = error instanceof SignInRefused ? "authentication_failed" : error instanceof SiteBlocked ? "blocked"
      : error instanceof SignInUnsupported ? "unsupported_step" : "error";
    return { outcome, detail: error instanceof SiteError ? error.message : "internal error", steps };
  }
}
