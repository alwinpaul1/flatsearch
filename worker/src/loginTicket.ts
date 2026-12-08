import { constantTimeEqual } from "./auth";
import { newAppSecret, APP_CODE_PATTERN, APP_STATE_PATTERN, type Is24AppSecret } from "./is24SignIn";
import { hashToken, newToken, TOKEN_PATTERN, type DurableStore, type LinkIndex, type LoginSite } from "./setup";

export const TICKET_TTL_SECONDS = 1500;
export const MAX_TRIES_PER_SITE = 3;
export const BROKER_LABEL = "login-broker";
export const BROKER_PREFIX = "/internal/";
export const REDEEM_PATH = "/internal/login-redeem";
export const RESULT_PATH = "/internal/login-result";
export const MAX_BROKER_BODY_BYTES = 256 * 1024;
export const SIGNATURE_WINDOW_SECONDS = 120;
export const TIMESTAMP_HEADER = "X-Fs-Timestamp";
export const SIGNATURE_HEADER = "X-Fs-Signature";
const MIN_HMAC_SECRET_LENGTH = 32;
const SITES: readonly LoginSite[] = ["kleinanzeigen", "wggesucht", "immoscout"];

export type TicketState = "minted" | "redeemed";

export interface TicketStep {
  site: LoginSite;
  link: string;
}

export interface Ticket {
  steps: TicketStep[];
  left: LoginSite[];
  tries: Partial<Record<LoginSite, number>>;
  expiresAt: number;
  state: TicketState;
  onward?: string;
  app?: Is24AppSecret;
}

export interface TicketDeps {
  storage: DurableStore;
  index: LinkIndex;
  label: string;
  now: () => number;
}

export interface BrokerMessage {
  ticket: string;
  site: LoginSite | null;
  cookies?: unknown[];
  user_agent?: unknown;
  app?: AppCallback;
}

export interface AppCallback {
  code: string;
  state: string;
}

export type Taken = { kind: "gone" } | { kind: "spent" } | { kind: "step"; step: TicketStep; ticket: Ticket };

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

async function drop(deps: Pick<TicketDeps, "storage" | "index">, hash: string): Promise<void> {
  const ticket = await deps.storage.get<Ticket>(`ticket:${hash}`);
  for (const step of ticket?.steps ?? []) {
    if ((await deps.storage.get<string>(`ticket-site:${step.site}`)) === hash) await deps.storage.delete(`ticket-site:${step.site}`);
  }
  await deps.storage.delete(`ticket:${hash}`);
  await deps.index.delete(`ticket:${hash}`);
}

export async function mintTicket(deps: TicketDeps, steps: TicketStep[], onward?: string): Promise<string> {
  for (const step of steps) {
    const earlier = await deps.storage.get<string>(`ticket-site:${step.site}`);
    if (earlier) await drop(deps, earlier);
  }
  const token = newToken();
  const hash = await hashToken(token);
  const ticket: Ticket = {
    steps, left: steps.map((step) => step.site), tries: {}, expiresAt: deps.now() + TICKET_TTL_SECONDS * 1000, state: "minted",
    ...(onward === undefined ? {} : { onward }),
    ...(steps.some((step) => step.site === "immoscout") ? { app: newAppSecret() } : {}),
  };
  await deps.storage.put(`ticket:${hash}`, ticket);
  for (const step of steps) await deps.storage.put(`ticket-site:${step.site}`, hash);
  await deps.index.put(`ticket:${hash}`, deps.label, { expirationTtl: TICKET_TTL_SECONDS });
  return token;
}

async function live(deps: TicketDeps, hash: string, state: TicketState): Promise<Ticket | null> {
  const ticket = await deps.storage.get<Ticket>(`ticket:${hash}`);
  if (!ticket) return null;
  if (ticket.expiresAt <= deps.now()) {
    await drop(deps, hash);
    return null;
  }
  return ticket.state === state ? ticket : null;
}

export async function redeemTicket(deps: TicketDeps, hash: string): Promise<Ticket | null> {
  const ticket = await live(deps, hash, "minted");
  if (!ticket) return null;
  const redeemed: Ticket = { ...ticket, state: "redeemed" };
  await deps.storage.put(`ticket:${hash}`, redeemed);
  return redeemed;
}

export async function takeStep(deps: TicketDeps, hash: string, site: LoginSite): Promise<Taken> {
  const ticket = await live(deps, hash, "redeemed");
  const step = ticket?.steps.find((candidate) => candidate.site === site);
  if (!ticket || !step) return { kind: "gone" };
  const tries = (ticket.tries[site] ?? 0) + 1;
  if (!ticket.left.includes(site) || tries > MAX_TRIES_PER_SITE) return { kind: "spent" };
  const next: Ticket = { ...ticket, tries: { ...ticket.tries, [site]: tries } };
  await deps.storage.put(`ticket:${hash}`, next);
  return { kind: "step", step, ticket: next };
}

export async function finishStep(deps: TicketDeps, hash: string, site: LoginSite): Promise<void> {
  const ticket = await deps.storage.get<Ticket>(`ticket:${hash}`);
  if (!ticket) return;
  const left = ticket.left.filter((name) => name !== site);
  if ((await deps.storage.get<string>(`ticket-site:${site}`)) === hash) await deps.storage.delete(`ticket-site:${site}`);
  if (left.length) await deps.storage.put(`ticket:${hash}`, { ...ticket, left } satisfies Ticket);
  else await drop(deps, hash);
}

export async function ticketLabel(index: Pick<LinkIndex, "get">, hash: string): Promise<string | null> {
  return index.get(`ticket:${hash}`);
}

export async function bodyHash(body: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", body)));
}

export async function sign(secret: string, ticket: string, site: string, timestamp: string, bodySha256: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const text = `${ticket}\n${site}\n${timestamp}\n${bodySha256}`;
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))));
}

export function parseBrokerMessage(body: Uint8Array): BrokerMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const { ticket, site, cookies, user_agent, app_code, app_state } = data as Record<string, unknown>;
  if (typeof ticket !== "string" || !TOKEN_PATTERN.test(ticket)) return null;
  if (site !== undefined && (typeof site !== "string" || !(SITES as readonly string[]).includes(site))) return null;
  if (cookies !== undefined && !Array.isArray(cookies)) return null;
  const app = typeof app_code === "string" && typeof app_state === "string" && APP_CODE_PATTERN.test(app_code) && APP_STATE_PATTERN.test(app_state)
    ? { code: app_code, state: app_state } : undefined;
  return { ticket, site: (site as LoginSite | undefined) ?? null, cookies: cookies as unknown[] | undefined, user_agent, ...(app ? { app } : {}) };
}

export async function verifiedBrokerMessage(
  secret: string | undefined, headers: Headers, body: Uint8Array, now: number,
): Promise<BrokerMessage | null> {
  if (!secret || secret.length < MIN_HMAC_SECRET_LENGTH) return null;
  const timestamp = headers.get(TIMESTAMP_HEADER) ?? "";
  const signature = (headers.get(SIGNATURE_HEADER) ?? "").toLowerCase();
  if (!/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) return null;
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) return null;
  const message = parseBrokerMessage(body);
  if (!message) return null;
  const expected = await sign(secret, message.ticket, message.site ?? "", timestamp, await bodyHash(body));
  return constantTimeEqual(expected, signature) ? message : null;
}
