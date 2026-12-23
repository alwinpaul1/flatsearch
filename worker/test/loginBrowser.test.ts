import { createHash, createHmac, randomBytes } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";

import { AccountService } from "../src/accounts";
import { IS24_TOKEN, WG_PAGE_USER_AGENT, type Is24State } from "../src/accountSites";
import { BROKER_LABEL, MAX_TRIES_PER_SITE, parseBrokerMessage, REDEEM_PATH, RESULT_PATH, TICKET_TTL_SECONDS, type Ticket } from "../src/loginTicket";
import { d1LinkIndex } from "../src/linkIndex";
import { hashToken, LINK_TTL_SECONDS, MAX_BROWSER_STARTS } from "../src/setup";
import { unseal } from "../src/vault";
import { fakeD1 } from "./helpers/d1";
import { fakeJwt, memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("agents/mcp/server", () => ({ createMcpHandler: () => async () => new Response("{}") }));

const { handle } = await import("../src/index");
const { FailedAuthThrottle } = await import("../src/throttle");

const SECRET = "k".repeat(40);
const HMAC = "h".repeat(48);
const ORIGIN = "https://login.flats.example";
const HOST = "flats.example";
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const EXPIRY = 1_900_000_000;

const cookie = (name: string, value: string, domain: string, expirationDate?: number) => ({ name, value, domain, path: "/", ...(expirationDate ? { expirationDate } : {}) });
const WG_COOKIES = [
  cookie("X-Access-Token", "acc", ".wg-gesucht.de", EXPIRY - 500), cookie("X-Refresh-Token", "ref", ".wg-gesucht.de", EXPIRY - 100),
  cookie("X-Dev-Ref-No", "dev", ".wg-gesucht.de"), cookie("X-User-Id", "4242", "www.wg-gesucht.de"), cookie("login_token", "4242-abc", ".wg-gesucht.de", EXPIRY),
  cookie("SID", "google-secret", ".google.com", EXPIRY),
];

function setup(answers: Parameters<typeof scriptedFetch>[0] = () => ({ status: 500 }), label = "me", shared?: { index: ReturnType<typeof memoryIndex> }) {
  const storage = memoryStorage();
  const index = shared?.index ?? memoryIndex();
  const clock = { at: 1_000_000 };
  const { fetcher, calls } = scriptedFetch(answers);
  const service = new AccountService({ storage, index, label, secret: SECRET, fetcher, now: () => clock.at, loginBrowserUrl: ORIGIN });
  return { storage, index, clock, service, calls };
}

const tokenOf = (url: string): string => url.split("/account/")[1];

const press = (url: string): Request => new Request(url, {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "method=browser",
});

async function ticketFor(service: AccountService, site: "kleinanzeigen" | "wggesucht" | "immoscout"): Promise<{ url: string; ticket: string; hash: string }> {
  const { url } = await service.login(site);
  const answer = await service.setupPage(press(url), tokenOf(url));
  expect(answer.status).toBe(303);
  const ticket = answer.headers.get("Location")!.slice(`${ORIGIN}/t/`.length);
  return { url, ticket, hash: await hashToken(ticket) };
}

test("the setup page offers the browser window first, keeps the fallbacks and stays free of scripts", async () => {
  for (const site of ["kleinanzeigen", "wggesucht", "immoscout"] as const) {
    const { service } = setup();
    const { url } = await service.login(site);
    const response = await service.setupPage(new Request(url), tokenOf(url));
    const html = await response.text();
    expect(html).toContain("Sign in in a secure browser window");
    expect(html.indexOf('value="browser"')).toBeLessThan(html.indexOf('name="cookies_file"'));
    expect(html).toContain('name="cookies_file"');
    if (site === "immoscout") expect(html.indexOf('value="browser"')).toBeLessThan(html.indexOf('name="password"'));
    expect(html).not.toMatch(/<script|<link|src=/i);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(response.headers.get("Content-Security-Policy")).toContain(`form-action 'self' ${ORIGIN};`);
  }
});

test("without a configured browser host the page and the instructions stay as before", async () => {
  const service = new AccountService({ storage: memoryStorage(), index: memoryIndex(), label: "me", secret: SECRET });
  const minted = await service.login("wggesucht");
  expect(minted.instructions).toContain("EditThisCookie");
  const html = await (await service.setupPage(new Request(minted.url), tokenOf(minted.url))).text();
  expect(html).not.toContain("secure browser window");
  expect((await service.setupPage(press(minted.url), tokenOf(minted.url))).status).toBe(400);
});

test("pressing the button mints a 32-byte ticket bound to label and site, stores only its hash and keeps the link open for the sign-in", async () => {
  const { service, storage, index, clock } = setup();
  const { url, ticket, hash } = await ticketFor(service, "wggesucht");
  expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(index.data.get(`ticket:${hash}`)).toBe("me");
  expect(await storage.get(`ticket:${hash}`)).toMatchObject({ steps: [{ site: "wggesucht" }], left: ["wggesucht"], state: "minted", expiresAt: clock.at + TICKET_TTL_SECONDS * 1000 });
  expect(JSON.stringify([...storage.data, ...index.data])).not.toContain(ticket);
  clock.at += (LINK_TTL_SECONDS + 60) * 1000;
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(200);
  const instructions = (await service.login("kleinanzeigen")).instructions;
  expect(instructions).toContain("Sign in in a secure browser window");
  expect(instructions).toMatch(/Never paste a password, token or code into this chat\.$/);
});

test("a ticket is redeemed once, names its site, and is dead after its lifetime", async () => {
  const { service, clock } = setup();
  const first = await ticketFor(service, "wggesucht");
  expect(await service.redeemLogin(first.hash)).toEqual({ sites: ["wggesucht"], next: null, expires_in_seconds: TICKET_TTL_SECONDS });
  expect(await service.redeemLogin(first.hash)).toBeNull();
  const late = await ticketFor(service, "kleinanzeigen");
  clock.at += TICKET_TTL_SECONDS * 1000;
  expect(await service.redeemLogin(late.hash)).toBeNull();
});

test("a new ticket for the same site revokes the earlier one, and one link opens the window a limited number of times", async () => {
  const { service } = setup();
  const { url } = await service.login("wggesucht");
  const hashes: string[] = [];
  for (let at = 0; at < MAX_BROWSER_STARTS; at++) {
    const answer = await service.setupPage(press(url), tokenOf(url));
    hashes.push(await hashToken(answer.headers.get("Location")!.slice(`${ORIGIN}/t/`.length)));
  }
  expect(await service.redeemLogin(hashes[0])).toBeNull();
  expect(await service.redeemLogin(hashes.at(-1)!)).not.toBeNull();
  expect((await service.setupPage(press(url), tokenOf(url))).status).toBe(429);
});

test("a result is stored only for a redeemed ticket, once, with the browser's User-Agent and each cookie's expiry", async () => {
  const { service, storage, calls } = setup((call) => (call.url.includes("nachrichten.html") ? { text: '<div data-csrf_token="abcdefgh12"></div>' } : { status: 500 }));
  const { url, hash } = await ticketFor(service, "wggesucht");
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toBeNull();
  await service.redeemLogin(hash);
  expect(await service.completeLogin(hash, "kleinanzeigen", WG_COOKIES, CHROME)).toBeNull();
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toEqual({ ok: true });
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toBeNull();
  const blob = (await storage.get<string>("vault:wggesucht"))!;
  expect(blob).not.toContain("acc");
  const state = await unseal<Record<string, any>>(SECRET, "me", "wggesucht", blob);
  expect(state).toMatchObject({ access_token: "acc", user_id: "4242", user_agent: CHROME, cookie_expiry: { login_token: EXPIRY, "X-Refresh-Token": EXPIRY - 100 } });
  expect(state.cookies).not.toContain("google-secret");
  expect(state.cookie_expiry.SID).toBeUndefined();
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(404);
  const status = await service.status() as any;
  expect(status.sites.wggesucht).toMatchObject({ connected: true, ends_on: new Date(EXPIRY * 1000).toISOString() });
  expect(JSON.stringify(status)).not.toMatch(/acc|4242-abc/);
  await service.listConversations("wggesucht", 1, 5);
  expect(calls.at(-1)!.headers["User-Agent"]).toBe(CHROME);
});

test("two sessions keep their own User-Agent, and an uploaded session keeps the default one", async () => {
  const answers = (call: { url: string }) => (call.url.includes("nachrichten.html") ? { text: '<div data-csrf_token="abcdefgh12"></div>' } : { status: 500 });
  const one = setup(answers, "one");
  const two = setup(answers, "two");
  const other = CHROME.replace("143", "144");
  for (const [side, agent] of [[one, CHROME], [two, other]] as const) {
    const { hash } = await ticketFor(side.service, "wggesucht");
    await side.service.redeemLogin(hash);
    expect((await side.service.completeLogin(hash, "wggesucht", WG_COOKIES, agent))?.ok).toBe(true);
  }
  await one.service.listConversations("wggesucht", 1, 5);
  await two.service.listConversations("wggesucht", 1, 5);
  await one.service.listConversations("wggesucht", 1, 5);
  expect(one.calls.map((c) => c.headers["User-Agent"])).toEqual([CHROME, CHROME]);
  expect(two.calls.at(-1)!.headers["User-Agent"]).toBe(other);
  const plain = setup(answers, "three");
  const { url } = await plain.service.login("wggesucht");
  const body = new FormData();
  body.set("cookies_file", new File([JSON.stringify(WG_COOKIES)], "cookies.json", { type: "application/json" }));
  expect((await plain.service.setupPage(new Request(url, { method: "POST", body }), tokenOf(url))).status).toBe(200);
  await plain.service.listConversations("wggesucht", 1, 5);
  expect(plain.calls.at(-1)!.headers["User-Agent"]).toBe(WG_PAGE_USER_AGENT);
  expect((await plain.service.status() as any).sites.wggesucht.ends_on).toBe(new Date(EXPIRY * 1000).toISOString());
});

test("a ticket of one label cannot be used in another label's store", async () => {
  const index = memoryIndex();
  const mine = setup(undefined, "me", { index });
  const theirs = setup(undefined, "them", { index });
  const { hash } = await ticketFor(mine.service, "wggesucht");
  expect(await theirs.service.redeemLogin(hash)).toBeNull();
  await mine.service.redeemLogin(hash);
  expect(await theirs.service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toBeNull();
  expect(await theirs.storage.get("vault:wggesucht")).toBeUndefined();
});

test("a browser that is not signed in is rejected and nothing is stored; a site gets three tries and is stored once", async () => {
  const { service, storage } = setup();
  const { url, hash } = await ticketFor(service, "wggesucht");
  await service.redeemLogin(hash);
  const anonymous = [cookie("PHPSESSID", "x", "www.wg-gesucht.de")];
  const result = await service.completeLogin(hash, "wggesucht", anonymous, CHROME);
  expect(result).toMatchObject({ ok: false, retry: true, message: expect.stringContaining("X-Access-Token") });
  expect(result!.message).not.toMatch(/file|export/i);
  expect(await storage.get("vault:wggesucht")).toBeUndefined();
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(200);
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toEqual({ ok: true });
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toBeNull();

  const again = await ticketFor(service, "kleinanzeigen");
  await service.redeemLogin(again.hash);
  for (let at = 1; at <= MAX_TRIES_PER_SITE; at++) {
    expect(await service.completeLogin(again.hash, "kleinanzeigen", [], CHROME)).toMatchObject({ ok: false, retry: at < MAX_TRIES_PER_SITE });
  }
  expect(await service.completeLogin(again.hash, "kleinanzeigen", [], CHROME)).toMatchObject({ ok: false, retry: false });
});

test("a result without a believable User-Agent is refused", async () => {
  const { service, storage } = setup();
  for (const agent of [undefined, "", "curl/8", `Mozilla/5.0 ${"x".repeat(400)}`, "Mozilla/5.0 (X11)\nX-Evil: 1 padding padding"]) {
    const { hash } = await ticketFor(service, "wggesucht");
    await service.redeemLogin(hash);
    expect((await service.completeLogin(hash, "wggesucht", WG_COOKIES, agent))?.ok).toBe(false);
  }
  expect(await storage.get("vault:wggesucht")).toBeUndefined();
});

test("kleinanzeigen and immoscout results are checked against the site before they are stored", async () => {
  const access = fakeJwt({ exp: 2_000_000_000 });
  const ka = setup((call) => (call.url.endsWith("/m-mein-profil.json") ? { json: { userId: 777 } } : { status: 500 }));
  const kaTicket = await ticketFor(ka.service, "kleinanzeigen");
  await ka.service.redeemLogin(kaTicket.hash);
  const kaCookies = [cookie("access_token", access, ".kleinanzeigen.de", EXPIRY - 9), cookie("refresh_token", "r1", ".kleinanzeigen.de", EXPIRY)];
  expect((await ka.service.completeLogin(kaTicket.hash, "kleinanzeigen", kaCookies, CHROME))?.ok).toBe(true);
  expect((await ka.service.status() as any).sites.kleinanzeigen).toMatchObject({ connected: true, user_id: "777", ends_on: new Date(EXPIRY * 1000).toISOString() });

  let signedIn = false;
  const is24 = setup((call) => (call.url.includes("/nachrichten-manager/api/seeker/conversations") ? (signedIn ? { json: [] } : { status: 401, json: {} }) : { status: 500 }));
  const cookies = [cookie("sid", "web", ".immobilienscout24.de", EXPIRY), cookie("aws-waf-token", "bot", ".immobilienscout24.de")];
  const first = await ticketFor(is24.service, "immoscout");
  await is24.service.redeemLogin(first.hash);
  expect(await is24.service.completeLogin(first.hash, "immoscout", cookies, CHROME)).toMatchObject({ ok: false, message: expect.stringContaining("signed in") });
  expect(await is24.storage.get("vault:immoscout")).toBeUndefined();
  signedIn = true;
  const second = await ticketFor(is24.service, "immoscout");
  await is24.service.redeemLogin(second.hash);
  expect((await is24.service.completeLogin(second.hash, "immoscout", cookies, CHROME))?.ok).toBe(true);
  expect(is24.calls.at(-1)!.headers).toMatchObject({ "User-Agent": CHROME, Cookie: "sid=web" });
  expect((await is24.service.status() as any).sites.immoscout).toMatchObject({ connected: true, ends_on: null, first_contact: false });
});

test("kleinanzeigen: when the website refuses this server, the inbox confirms the sign-in and names no expired session", async () => {
  const kaCookies = (claims: Record<string, unknown>) => [cookie("access_token", fakeJwt({ exp: 2_000_000_000, ...claims }), ".kleinanzeigen.de")];
  const run = async (inbox: number, claims: Record<string, unknown>) => {
    const made = setup((call) => (call.url.includes("gateway.kleinanzeigen.de") ? { status: inbox, json: {} } : { status: 403, text: "<h1>Zugriff verweigert</h1>" }));
    const { hash } = await ticketFor(made.service, "kleinanzeigen");
    await made.service.redeemLogin(hash);
    return { ...made, result: await made.service.completeLogin(hash, "kleinanzeigen", kaCookies(claims), CHROME) };
  };
  const good = await run(200, { preferred_username: "777" });
  expect(good.result).toEqual({ ok: true });
  expect(good.calls.at(-1)!.url).toBe("https://gateway.kleinanzeigen.de/messagebox/api/users/777/conversations?page=0&size=1");
  expect((await good.service.status() as any).sites.kleinanzeigen).toMatchObject({ connected: true, user_id: "777" });
  for (const bad of [await run(401, { preferred_username: "777" }), await run(200, {})]) {
    expect(bad.result).toMatchObject({ ok: false, message: expect.stringContaining("refused this server") });
    expect(await bad.storage.get("vault:kleinanzeigen")).toBeUndefined();
  }
});

test("in the onboarding chain one ticket covers every open site, takes one result per site and names the way onward", async () => {
  const { service, storage } = setup((call) => (call.url.endsWith("/m-mein-profil.json") ? { json: { userId: 777 } } : { status: 500 }));
  const first = await service.onboarding();
  const url = `https://flatsearch.alwinpaul.me${first}`;
  const page = await service.setupPage(new Request(url), tokenOf(url));
  expect(page.headers.get("Content-Security-Policy")).toContain(`form-action 'self' ${ORIGIN};`);
  expect(await page.text()).toContain("The next sites open in the same window");
  const answer = await service.setupPage(press(url), tokenOf(url));
  const hash = await hashToken(answer.headers.get("Location")!.slice(`${ORIGIN}/t/`.length));
  expect(await service.redeemLogin(hash)).toMatchObject({
    sites: ["kleinanzeigen", "wggesucht", "immoscout"], next: "https://flatsearch.alwinpaul.me/account/done",
  });
  const pendingBefore = (await storage.list({ prefix: "pending:" })).size;
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toEqual({ ok: true });
  expect(await service.completeLogin(hash, "wggesucht", WG_COOKIES, CHROME)).toMatchObject({ ok: false, retry: false });
  expect((await storage.list({ prefix: "pending:" })).size).toBe(pendingBefore - 1);
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(200);
  const kaCookies = [cookie("access_token", fakeJwt({ exp: 2_000_000_000 }), ".kleinanzeigen.de")];
  expect(await service.completeLogin(hash, "kleinanzeigen", kaCookies, CHROME)).toEqual({ ok: true });
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(404);
  expect(await storage.get(`ticket:${hash}`)).toMatchObject({ left: ["immoscout"] });
  const status = await service.status() as any;
  expect(status.sites.kleinanzeigen.connected && status.sites.wggesucht.connected).toBe(true);
  expect(status.sites.immoscout.connected).toBe(false);
});

const IS24_COOKIES = [cookie("sid", "web", ".immobilienscout24.de", EXPIRY), cookie("idx", "okta-session", "login.immobilienscout24.de")];
const APP_CODE = "q7Xk2mP9vLr4TnB8sYc1dWe6hJf3gKa5uZt0oIxQyRw";

function is24Side(token: () => { status?: number; json: unknown }) {
  return setup((call) => (call.url.includes("/nachrichten-manager/api/seeker/conversations") ? { json: [] } : call.url === IS24_TOKEN ? token() : { status: 500 }));
}

test("an immoscout ticket carries a PKCE secret that only the Worker holds, and the broker gets the challenge and the state", async () => {
  const { service, storage } = is24Side(() => ({ status: 500, json: {} }));
  const { hash } = await ticketFor(service, "immoscout");
  const ticket = (await storage.get<Ticket>(`ticket:${hash}`))!;
  expect(ticket.app!.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(ticket.app!.state).toMatch(/^[A-Za-z0-9_-]{24}$/);
  const redeemed = (await service.redeemLogin(hash))!;
  const challenge = createHash("sha256").update(ticket.app!.verifier).digest("base64url");
  expect(redeemed.is24_app).toEqual({ challenge, state: ticket.app!.state });
  expect(JSON.stringify(redeemed)).not.toContain(ticket.app!.verifier);
  const other = await ticketFor(setup().service, "kleinanzeigen");
  expect(other.hash).not.toBe(hash);
});

test("a code from the sign-in browser is exchanged with the ticket's verifier and stored next to the cookies", async () => {
  const access = fakeJwt({ exp: 2_000_000_000 });
  const { service, storage, calls } = is24Side(() => ({ json: { access_token: access, refresh_token: "app-refresh-9", expires_in: 3600 } }));
  const { hash } = await ticketFor(service, "immoscout");
  const ticket = (await storage.get<Ticket>(`ticket:${hash}`))!;
  await service.redeemLogin(hash);
  expect(await service.completeLogin(hash, "immoscout", IS24_COOKIES, CHROME, { code: APP_CODE, state: ticket.app!.state })).toEqual({ ok: true, first_contact: true });
  const exchange = calls.find((call) => call.url === IS24_TOKEN)!;
  const sent = new URLSearchParams(String(exchange.body));
  expect(Object.fromEntries(sent)).toEqual({
    client_id: "is24-android-de", grant_type: "authorization_code", code: APP_CODE, code_verifier: ticket.app!.verifier, redirect_uri: "immobilienscout24.de:/loginCallback",
  });
  expect(exchange.headers.Cookie).toBeUndefined();
  const stored = await unseal<Is24State>(SECRET, "me", "immoscout", (await storage.get<string>("vault:immoscout"))!);
  expect(stored).toMatchObject({ cookies: "sid=web", access_token: access, refresh_token: "app-refresh-9", user_agent: CHROME });
  expect((await service.status() as any).sites.immoscout).toMatchObject({
    connected: true, messaging: "read and send", first_contact: true, renewal: "app_token+website_cookies", sign_in: ["app_sign_in", "website_session"],
  });
  expect(await storage.get(`ticket:${hash}`)).toBeUndefined();
  expect(logged.join("\n")).not.toMatch(new RegExp(`${APP_CODE}|${ticket.app!.verifier}|app-refresh-9`));
});

test("without a code, with a foreign state or with a refused code the cookies are still stored and first contact stays off", async () => {
  let tokenCalls = 0;
  const refused = () => (tokenCalls++, { status: 400, json: { error: "invalid_grant", error_description: "The authorization code is invalid or has expired." } });
  for (const kind of ["none", "foreign-state", "refused"] as const) {
    tokenCalls = 0;
    const { service, storage } = is24Side(refused);
    const { hash } = await ticketFor(service, "immoscout");
    const ticket = (await storage.get<Ticket>(`ticket:${hash}`))!;
    await service.redeemLogin(hash);
    const app = kind === "none" ? undefined : { code: APP_CODE, state: kind === "refused" ? ticket.app!.state : "x".repeat(24) };
    expect(await service.completeLogin(hash, "immoscout", IS24_COOKIES, CHROME, app)).toEqual({ ok: true, first_contact: false, message: "inbox and replies only" });
    expect(tokenCalls).toBe(kind === "refused" ? 1 : 0);
    expect((await service.status() as any).sites.immoscout).toMatchObject({
      connected: true, messaging: "read and reply; first contact needs the app sign-in", first_contact: false, sign_in: ["website_session"],
    });
  }
  expect(logged.join("\n")).not.toContain(APP_CODE);
});

test("a browser sign-in without a code keeps an app sign-in that is already stored, and a code is never used when the cookies are refused", async () => {
  let signedIn = true;
  let tokenCalls = 0;
  const access = fakeJwt({ exp: 2_000_000_000 });
  const { service, storage } = setup((call) => (call.url.includes("/nachrichten-manager/api/seeker/conversations") ? (signedIn ? { json: [] } : { status: 401, json: {} })
    : call.url === IS24_TOKEN ? (tokenCalls++, { json: { access_token: access, refresh_token: "app-refresh-1", expires_in: 3600 } }) : { status: 500 }));
  const first = await ticketFor(service, "immoscout");
  const state = (await storage.get<Ticket>(`ticket:${first.hash}`))!.app!.state;
  await service.redeemLogin(first.hash);
  signedIn = false;
  expect(await service.completeLogin(first.hash, "immoscout", IS24_COOKIES, CHROME, { code: APP_CODE, state })).toMatchObject({ ok: false, retry: true });
  expect(tokenCalls).toBe(0);
  signedIn = true;
  expect(await service.completeLogin(first.hash, "immoscout", IS24_COOKIES, CHROME, { code: APP_CODE, state })).toEqual({ ok: true, first_contact: true });
  const second = await ticketFor(service, "immoscout");
  await service.redeemLogin(second.hash);
  expect(await service.completeLogin(second.hash, "immoscout", IS24_COOKIES, CHROME)).toEqual({ ok: true, first_contact: true });
  expect(tokenCalls).toBe(1);
});

test("the broker message carries a code only when the code and the state are well formed, and the edge passes it to the ticket's label", async () => {
  const encode = (body: Record<string, unknown>) => new TextEncoder().encode(JSON.stringify(body));
  const base = { ticket: TICKET, site: "immoscout", cookies: IS24_COOKIES, user_agent: CHROME };
  expect(parseBrokerMessage(encode({ ...base, app_code: APP_CODE, app_state: "s".repeat(24) }))!.app).toEqual({ code: APP_CODE, state: "s".repeat(24) });
  for (const bad of [{ app_code: APP_CODE }, { app_code: "a b", app_state: "s".repeat(24) }, { app_code: APP_CODE, app_state: "short" }, { app_code: 5, app_state: "s".repeat(24) }, { app_code: "x".repeat(600), app_state: "s".repeat(24) }]) {
    const parsed = parseBrokerMessage(encode({ ...base, ...bad }))!;
    expect(parsed.site).toBe("immoscout");
    expect(parsed.app).toBeUndefined();
  }
  const ctx = edge();
  await ctx.index.set(`ticket:${await hashToken(TICKET)}`, "friend");
  ctx.session.loginResult = async (...args: unknown[]) => (ctx.seen.push(["result", ...args]), { ok: true, first_contact: true }) as any;
  const answer = await handle(brokerCall(ctx, { path: RESULT_PATH, body: { ...base, app_code: APP_CODE, app_state: "s".repeat(24) } }), ctx.env, ctx.throttle);
  expect(await answer.json()).toEqual({ ok: true, first_contact: true });
  expect(ctx.seen).toEqual([["result", "friend", await hashToken(TICKET), "immoscout", IS24_COOKIES, CHROME, { code: APP_CODE, state: "s".repeat(24) }]]);
  expect(logged.join("\n")).toContain("site=immoscout stored first_contact=yes");
  expect(logged.join("\n")).not.toContain(APP_CODE);
});

const newKey = () => `fsk_${randomBytes(32).toString("base64url")}`;

function edge() {
  const store = fakeD1();
  const brokerKey = newKey();
  const friendKey = newKey();
  for (const [label, value] of [[BROKER_LABEL, brokerKey], ["friend", friendKey]] as const) {
    const salt = randomBytes(16).toString("hex");
    const sha256 = createHash("sha256").update(Buffer.from(salt, "hex")).update(value).digest("hex");
    store.raw.prepare("INSERT INTO api_keys (label, salt, sha256, created, revoked) VALUES (?, ?, ?, ?, ?)").run(label, salt, sha256, "2026-01-01T00:00:00Z", null);
  }
  const index = { set: (key: string, label: string) => d1LinkIndex(store.db).put(key, label, { expirationTtl: 600 }) };
  const seen: unknown[][] = [];
  const names: string[] = [];
  const session = {
    fetch: async () => Response.json({ ok: true }),
    loginRedeem: async (...args: unknown[]) => (seen.push(["redeem", ...args]), { sites: ["wggesucht"], next: null, expires_in_seconds: 800 }),
    loginResult: async (...args: unknown[]) => (seen.push(["result", ...args]), { ok: true }),
  };
  const env = {
    DB: store.db, ALLOWED_HOSTS: HOST, LOGIN_BROKER_HMAC: HMAC, LOGIN_BROWSER_URL: ORIGIN,
    SESSIONS: { idFromName: (name: string) => (names.push(name), name), get: () => session },
  } as any;
  return { env, brokerKey, friendKey, index, seen, names, session, throttle: new FailedAuthThrottle() };
}

interface Sent {
  path?: string;
  key?: string;
  secret?: string;
  at?: number;
  body?: Record<string, unknown>;
  signedTicket?: string;
  signedSite?: string;
  raw?: string;
}

function brokerCall(defaults: { brokerKey: string }, sent: Sent = {}): Request {
  const body = sent.raw ?? JSON.stringify(sent.body ?? {});
  const parsed = sent.body ?? {};
  const timestamp = String(sent.at ?? Math.floor(Date.now() / 1000));
  const text = `${sent.signedTicket ?? parsed.ticket}\n${sent.signedSite ?? parsed.site ?? ""}\n${timestamp}\n${createHash("sha256").update(body).digest("hex")}`;
  const signature = createHmac("sha256", sent.secret ?? HMAC).update(text).digest("hex");
  return new Request(`https://${HOST}${sent.path ?? REDEEM_PATH}`, {
    method: "POST", body,
    headers: {
      "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9", Authorization: `Bearer ${sent.key ?? defaults.brokerKey}`,
      "X-Fs-Timestamp": timestamp, "X-Fs-Signature": signature,
    },
  });
}

const TICKET = "t".repeat(43);

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
  }
});

test("the broker endpoints need the reserved key and a fresh signature over ticket, site, time and body", async () => {
  const ctx = edge();
  await ctx.index.set(`ticket:${await hashToken(TICKET)}`, "friend");
  const body = { ticket: TICKET };
  const refused: Sent[] = [
    { body, key: ctx.friendKey },
    { body, key: newKey() },
    { body, secret: "x".repeat(48) },
    { body, at: Math.floor(Date.now() / 1000) - 600 },
    { body, at: Math.floor(Date.now() / 1000) + 600 },
    { body, signedSite: "kleinanzeigen" },
    { body, signedTicket: "u".repeat(43) },
    { body: { ticket: TICKET, site: "elsewhere" } },
    { body: { ticket: "short" } },
    { raw: "not json", body: undefined },
  ];
  for (const sent of refused) {
    expect((await handle(brokerCall(ctx, sent), ctx.env, new FailedAuthThrottle())).status).toBe(401);
  }
  expect(ctx.seen).toHaveLength(0);
  expect((await handle(brokerCall(ctx, { body: { ticket: TICKET, site: "wggesucht" } }), ctx.env, ctx.throttle)).status).toBe(400);
  const ok = await handle(brokerCall(ctx, { body }), ctx.env, ctx.throttle);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true, sites: ["wggesucht"], next: null, expires_in_seconds: 800 });
  expect(ctx.names).toEqual(["friend", "friend"]);
  expect(ctx.seen).toEqual([["redeem", "friend", await hashToken(TICKET)]]);
  const noSecret = edge();
  delete noSecret.env.LOGIN_BROKER_HMAC;
  expect((await handle(brokerCall(noSecret, { body }), noSecret.env, noSecret.throttle)).status).toBe(401);
});

test("a tampered body, an unknown ticket and a spent ticket are refused, and a result reaches only the ticket's label", async () => {
  const ctx = edge();
  const body = { ticket: TICKET, site: "wggesucht", cookies: WG_COOKIES, user_agent: CHROME };
  expect((await handle(brokerCall(ctx, { path: RESULT_PATH, body }), ctx.env, ctx.throttle)).status).toBe(404);
  await ctx.index.set(`ticket:${await hashToken(TICKET)}`, "friend");
  const signed = brokerCall(ctx, { path: RESULT_PATH, body });
  const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: JSON.stringify({ ...body, cookies: [] }) });
  expect((await handle(tampered, ctx.env, ctx.throttle)).status).toBe(401);
  expect((await handle(brokerCall(ctx, { path: RESULT_PATH, body: { ticket: TICKET, site: "wggesucht" } }), ctx.env, ctx.throttle)).status).toBe(400);
  const stored = await handle(signed, ctx.env, ctx.throttle);
  expect(stored.status).toBe(200);
  expect(ctx.seen).toEqual([["result", "friend", await hashToken(TICKET), "wggesucht", WG_COOKIES, CHROME]]);
  ctx.session.loginResult = async () => null as any;
  expect((await handle(brokerCall(ctx, { path: RESULT_PATH, body }), ctx.env, ctx.throttle)).status).toBe(404);
  ctx.session.loginResult = async () => ({ ok: false, message: "not signed in" }) as any;
  const rejected = await handle(brokerCall(ctx, { path: RESULT_PATH, body }), ctx.env, ctx.throttle);
  expect(rejected.status).toBe(422);
  expect(await rejected.json()).toEqual({ ok: false, message: "not signed in" });
  await ctx.index.set(`ticket:${await hashToken(TICKET)}`, BROKER_LABEL);
  expect((await handle(brokerCall(ctx, { path: RESULT_PATH, body }), ctx.env, ctx.throttle)).status).toBe(404);
  expect(logged.join("\n")).not.toMatch(new RegExp(`${TICKET}|google-secret|acc|${HMAC}`));
});

test("the broker key can never call tools, other internal paths do not exist and oversize bodies are refused", async () => {
  const ctx = edge();
  const mcp = new Request(`https://${HOST}/mcp`, {
    method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.brokerKey}`, "CF-Connecting-IP": "203.0.113.9" },
  });
  expect((await handle(mcp, ctx.env, ctx.throttle)).status).toBe(403);
  expect(ctx.names).toHaveLength(0);
  expect((await handle(brokerCall(ctx, { path: "/internal/other", body: { ticket: TICKET } }), ctx.env, ctx.throttle)).status).toBe(404);
  const get = new Request(`https://${HOST}${REDEEM_PATH}`, { headers: { Authorization: `Bearer ${ctx.brokerKey}` } });
  expect((await handle(get, ctx.env, ctx.throttle)).status).toBe(405);
  const big = brokerCall(ctx, { path: RESULT_PATH, body: { ticket: TICKET, site: "wggesucht", cookies: [], user_agent: "x".repeat(300 * 1024) } });
  expect((await handle(big, ctx.env, ctx.throttle)).status).toBe(413);
});

test("repeated bad broker calls from one address are throttled", async () => {
  const ctx = edge();
  const body = { ticket: TICKET };
  let last = 0;
  for (let at = 0; at < 25; at++) last = (await handle(brokerCall(ctx, { body, secret: "x".repeat(48) }), ctx.env, ctx.throttle)).status;
  expect(last).toBe(429);
});
