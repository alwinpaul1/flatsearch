import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { AD_KEY } from "../src/kaEdit";
import { BROKER_LABEL, REDEEM_PATH, RESULT_PATH } from "../src/loginTicket";
import { hashToken } from "../src/setup";
import { unseal } from "../src/vault";
import { fakeJwt } from "./helpers/memory";
import {
  addKey, BROKER_HMAC, fakeObjectContext, BROWSER_ORIGIN, html, json, newKey, ORIGIN, portalFetch, rpc, rpcResult, SECRET, world, type Seen,
} from "./helpers/twoUsers";

vi.mock("cloudflare:workers", () => ({ DurableObject: class { constructor(public ctx: any, public env: any) {} } }));

const { handle, FlatsearchSession } = await import("../src/index");
const { FailedAuthThrottle } = await import("../src/throttle");
const { MAX_STATUSES } = await import("../src/store");
const { MAX_EXCLUDE_IDS } = await import("../src/server");

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(HERE, "fixtures", name), "utf8");
const IS24_SEARCH = fixture("immoscout_search.json");
const MOTIS_GEOCODE = fixture("motis_geocode.json");
const MOTIS_PLAN = fixture("motis_plan.json");
const MOTIS_MANY = fixture("motis_one_to_many.json");
const KA_AD = JSON.parse(fixture("kleinanzeigen_api_ad.json"));
const realSetTimeout = globalThis.setTimeout;

type Who = "anna" | "ben";
const USERS: Who[] = ["anna", "ben"];
const other = (who: Who): Who => (who === "anna" ? "ben" : "anna");
const STARTED_AT = Math.floor(Date.now() / 1000);
const now = () => STARTED_AT;

const creds = (who: Who) => ({
  wgToken: `wg-${who}-token`, wgUser: who === "anna" ? "40001" : "40002",
  kaToken: fakeJwt({ exp: now() + 600, sub: `ka-${who}`, email: `${who}@example.invalid` }),
  kaRenewed: fakeJwt({ exp: now() + 7200, sub: `ka-${who}-renewed`, email: `${who}@example.invalid` }),
  kaUser: who === "anna" ? "70001" : "70002",
  is24Cookie: `is24-${who}-cookie`,
});

function whoseCredential(call: Seen): Who[] {
  const carried = `${call.headers.cookie ?? ""} ${call.headers.authorization ?? ""} ${call.headers["x-ecg-authorization-user"] ?? ""}`;
  const decoded = carried.split(/[\s;=,]+/).map((part) => {
    try {
      return atob(part.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "");
    } catch {
      return "";
    }
  }).join(" ");
  return USERS.filter((who) => carried.includes(`-${who}-`) || decoded.includes(`ka-${who}`));
}

const wgInbox = (who: Who) => `<html><body><a class="logout_button" data-csrf_token="csrf${who}TOKEN" data-user_id="${creds(who).wgUser}">x</a>
<div class="conversation_list_item"><div class="row"><div class="col-xs-12"><div class="panel-body conversation_selected" id="conv_55" data-conversation_id="55" data-message_id="901" data-conversations_user_id="7">
<div class="contacted_user_public_name truncate_title"><a href="/x"><span class="list_item_public_name" data-conversation_id="55">Landlord of ${who}</span></a></div>
<div class="conversations_list_ad_title truncate_title"><a href="/x"><h3>Flat for ${who}</h3></a></div>
<div class="latest_message truncate_title"><a href="/x">Hello ${who}</a></div><div class="latest_message_timestamp_list">26.11.2026</div></div></div></div></div></body></html>`;

interface Portal {
  seen: (Seen & { who: Who[] })[];
  delay: boolean;
  kaRenewals: Who[];
}

function portal(): Portal & { fetcher: typeof fetch } {
  const state: Portal = { seen: [], delay: false, kaRenewals: [] };
  const answer = (call: Seen, who: Who | null): Response => {
    const url = new URL(call.url);
    if (url.hostname === "api.mobile.immobilienscout24.de" && url.pathname === "/search/list") {
      return new Response(IS24_SEARCH, { headers: { "content-type": "application/json", "set-cookie": `jar=${call.headers.cookie ? "second" : "first"}; Path=/` } });
    }
    if (url.hostname === "api.transitous.org") return new Response(url.pathname.includes("geocode") ? MOTIS_GEOCODE : url.pathname.includes("one-to-many") ? MOTIS_MANY : MOTIS_PLAN, { headers: { "content-type": "application/json" } });
    if (!who) return json({ error: "not signed in" }, { status: 401 });
    const c = creds(who);
    if (url.hostname === "www.wg-gesucht.de" && url.pathname === "/nachrichten.html") return html(wgInbox(who));
    if (url.hostname === "www.kleinanzeigen.de" && url.pathname === "/m-mein-profil.json") return json({ userId: c.kaUser });
    if (url.hostname === "www.kleinanzeigen.de" && url.pathname === "/m-access-token.json") {
      state.kaRenewals.push(who);
      return json({ expiration: (now() + 7200) * 1000 }, { headers: { authorization: `Bearer ${c.kaRenewed}` } });
    }
    if (url.hostname === "gateway.kleinanzeigen.de" && url.pathname.endsWith("/conversations")) {
      if (!url.pathname.includes(`/users/${c.kaUser}/`)) return json({ error: "wrong user" }, { status: 403 });
      return json({ conversations: [{ id: `ka-conv-${who}:1`, role: "buyer", sellerName: `Seller of ${who}`, adId: "3123456789", adTitle: `Ad for ${who}`, textShortTrimmed: "Hi", unread: false }], _meta: { numUnread: 0 } });
    }
    if (url.hostname === "gateway.kleinanzeigen.de" && call.method === "POST") return json({ ok: true });
    if (url.hostname === "api.kleinanzeigen.de" && url.pathname === "/api/pictures.json") {
      return json({ "{http://www.ebayclassifiedsgroup.com/schema/picture/v1}picture": { value: { link: [{ rel: "XXL", href: `https://img.kleinanzeigen.de/api/v1/prod-ads/images/${who}-photo` }] } } });
    }
    if (url.hostname === "api.kleinanzeigen.de" && url.pathname.includes("/ads/")) {
      const ad = structuredClone(KA_AD);
      ad[AD_KEY].value["user-id"] = { value: creds("anna").kaUser };
      return json(ad);
    }
    if (url.hostname === "www.immobilienscout24.de" && url.pathname === "/nachrichten-manager/api/seeker/conversations") {
      return json({ conversations: [{ conversationId: `is24-conv-${who}`, participantName: `Agent of ${who}`, read: true, referenceId: "170000001", previewMessage: `Hello ${who}`, lastUpdateDateTime: "2026-12-01T10:00:00.000+01:00" }] }, { headers: { "x-xsrf-communication-mgr-token": `xsrf-${who}` } });
    }
    return json({ error: "unexpected" }, { status: 404 });
  };
  const { fetcher } = portalFetch(async (call) => {
    const who = whoseCredential(call);
    state.seen.push({ ...call, who });
    if (state.delay) await new Promise((resolve) => realSetTimeout(resolve, Math.floor(Math.random() * 15)));
    return answer(call, who.length === 1 ? who[0] : null);
  });
  return Object.assign(state, { fetcher: fetcher as typeof fetch });
}

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
  }
  vi.stubGlobal("setTimeout", ((fn: () => void) => realSetTimeout(fn, 0)) as unknown as typeof setTimeout);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function twoUsers(extra: Record<string, unknown> = {}) {
  const w = world(FlatsearchSession as any, extra);
  const keys = { anna: newKey(), ben: newKey() } as Record<Who, string>;
  for (const who of USERS) addKey(w.store.raw, who, keys[who]);
  const sites = portal();
  vi.stubGlobal("fetch", sites.fetcher);
  const throttle = new FailedAuthThrottle();
  const call = async (who: Who, name: string, args: Record<string, unknown> = {}) => {
    const response = await handle(rpc(keys[who], name, args), w.env, throttle);
    expect(response.status).toBe(200);
    return rpcResult(response);
  };
  const page = (url: string, init: RequestInit = {}) => handle(new Request(url, init), w.env, throttle);
  return { ...w, keys, sites, call, page, throttle };
}

type World = ReturnType<typeof twoUsers>;

const cookie = (name: string, value: string, domain: string) => ({ name, value, domain, path: "/" });
const uploads = (who: Who) => {
  const c = creds(who);
  return {
    wggesucht: [cookie("X-Access-Token", c.wgToken, ".wg-gesucht.de"), cookie("X-Refresh-Token", `wg-${who}-refresh`, ".wg-gesucht.de"),
      cookie("X-Dev-Ref-No", `wg-${who}-dev`, ".wg-gesucht.de"), cookie("X-User-Id", c.wgUser, "www.wg-gesucht.de")],
    kleinanzeigen: [cookie("access_token", c.kaToken, ".kleinanzeigen.de")],
    immoscout: [cookie("SSO", c.is24Cookie, ".immobilienscout24.de")],
  };
};

function uploadRequest(url: string, items: unknown): RequestInit {
  const body = new FormData();
  body.set("cookies_file", new File([JSON.stringify(items)], "cookies.json", { type: "application/json" }));
  return { method: "POST", headers: { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.30" }, body };
}

async function connect(w: World, who: Who, site: "wggesucht" | "kleinanzeigen" | "immoscout"): Promise<void> {
  const login = await w.call(who, "account_login", { site });
  expect(login.isError).toBe(false);
  const url = login.data.url as string;
  expect((await w.page(url, { headers: { "CF-Connecting-IP": "203.0.113.30" } })).status).toBe(200);
  const done = await w.page(url, uploadRequest(url, uploads(who)[site]));
  expect(done.status).toBe(200);
}

async function connectAll(w: World): Promise<void> {
  for (const who of USERS) for (const site of ["wggesucht", "kleinanzeigen", "immoscout"] as const) await connect(w, who, site);
}

const storageOf = (w: World, who: Who) => w.objects.get(who)!.ctx.storage;
const vaultOf = async (w: World, who: Who, site: string) => unseal<Record<string, unknown>>(SECRET, who, site, (await storageOf(w, who).get<string>(`vault:${site}`))!);
const AD = (id: string) => `https://www.immobilienscout24.de/expose/${id}`;

function expectNoCrossing(w: World): void {
  for (const call of w.sites.seen) expect(call.who.length, `${call.method} ${call.url} carried two users' credentials`).toBeLessThanOrEqual(1);
}

test("statuses are per key at the tool level: one user's set, list, clear and get_listing never see the other's", async () => {
  const w = twoUsers();
  expect((await w.call("anna", "set_listing_status", { url: AD("170000001"), status: "contacted", note: "anna note" })).isError).toBe(false);
  expect((await w.call("ben", "set_listing_status", { url: AD("170000002"), status: "declined", note: "ben note" })).isError).toBe(false);
  const annaList = await w.call("anna", "list_listing_statuses");
  const benList = await w.call("ben", "list_listing_statuses");
  expect(annaList.data).toMatchObject({ total_tracked: 1, entries: [{ id: "170000001", status: "contacted", note: "anna note" }] });
  expect(benList.data).toMatchObject({ total_tracked: 1, entries: [{ id: "170000002", status: "declined", note: "ben note" }] });
  expect(annaList.text).not.toContain("ben note");
  expect(benList.text).not.toContain("anna note");
  expect((await w.call("ben", "clear_listing_status", { url: AD("170000001") })).data).toMatchObject({ changed: false });
  expect((await w.call("anna", "list_listing_statuses")).data.total_tracked).toBe(1);
  expect((await w.call("ben", "set_listing_status", { url: AD("170000001"), status: "viewing" })).isError).toBe(false);
  expect((await w.call("anna", "list_listing_statuses", { status: "contacted" })).data.entries).toHaveLength(1);
  expect((await w.call("anna", "list_listing_statuses", { status: "viewing" })).data.entries).toHaveLength(0);
  const search = await w.call("ben", "search_listings", { immoscout_geocode: "/de/berlin/berlin" });
  expect(search.data.listings.find((card: any) => card.id === "170000001").status).toMatchObject({ status: "viewing" });
  expect(search.data.listings.find((card: any) => card.id === "170000002").status).toMatchObject({ status: "declined" });
  const annaSearch = await w.call("anna", "search_listings", { immoscout_geocode: "/de/berlin/berlin" });
  expect(annaSearch.data.listings.find((card: any) => card.id === "170000001").status).toMatchObject({ status: "contacted" });
  expect(annaSearch.data.listings.find((card: any) => card.id === "170000002").status).toBeNull();
  expect((await w.call("anna", "clear_listing_status", { url: AD("170000001") })).data).toMatchObject({ changed: true });
  expect((await w.call("ben", "list_listing_statuses")).data.total_tracked).toBe(2);
});

test("the 1,000-status limit counts each key on its own and is not raised", async () => {
  const w = twoUsers();
  expect(MAX_STATUSES).toBe(1000);
  const insert = w.store.raw.prepare("INSERT INTO ad_status (owner, site, id, status, note, updated) VALUES ('anna', 'immoscout', ?, 'seen', '', 1)");
  for (let n = 0; n < MAX_STATUSES; n++) insert.run(String(100000000 + n));
  const full = await w.call("anna", "set_listing_status", { url: AD("170000001"), status: "contacted" });
  expect(full.isError).toBe(true);
  expect(full.text).toMatch(/already tracks 1000 listings/);
  expect((await w.call("anna", "set_listing_status", { url: AD("100000005"), status: "contacted" })).isError).toBe(false);
  expect((await w.call("ben", "set_listing_status", { url: AD("170000001"), status: "contacted" })).isError).toBe(false);
  const exported = await w.call("anna", "list_listing_statuses");
  expect(exported.data.entries).toHaveLength(MAX_STATUSES);
  expect(exported.data.total_tracked).toBe(MAX_STATUSES);
  expect((await w.call("ben", "list_listing_statuses")).data).toMatchObject({ total_tracked: 1 });
});

test("seen marks are per key: is_new and only_new for one user never depend on the other's searches", async () => {
  const w = twoUsers();
  const search = (who: Who, extra: Record<string, unknown> = {}) => w.call(who, "search_listings", { immoscout_geocode: "/de/berlin/berlin", ...extra });
  const first = await search("anna");
  expect(first.data.listings.map((card: any) => card.is_new)).toEqual([true, true]);
  expect((await search("anna")).data.listings.map((card: any) => card.is_new)).toEqual([false, false]);
  const benFirst = await search("ben", { only_new: true });
  expect(benFirst.data.listings.map((card: any) => [card.id, card.is_new])).toEqual([["170000001", true], ["170000002", true]]);
  expect((await search("anna", { only_new: true })).data).toMatchObject({ listings: [], excluded_count: 2 });
  expect((await search("ben", { only_new: true })).data).toMatchObject({ listings: [], excluded_count: 2 });
  const owners = w.store.raw.prepare("SELECT owner, COUNT(*) AS n FROM ad_seen GROUP BY owner ORDER BY owner").all();
  expect(owners).toEqual([{ owner: "anna", n: 2 }, { owner: "ben", n: 2 }]);
});

test("exclude_ids drops the named ads for that call only and is never stored or logged", async () => {
  const w = twoUsers();
  const before = w.store.raw.prepare("SELECT COUNT(*) AS n FROM ad_status").get();
  const excluded = await w.call("anna", "search_listings", {
    immoscout_geocode: "/de/berlin/berlin", exclude_ids: [{ site: "immoscout", id: "170000001" }, { site: "kleinanzeigen", id: "170000002" }, { site: "immoscout", id: "999999999" }],
  });
  expect(excluded.data.listings.map((card: any) => card.id)).toEqual(["170000002"]);
  expect(excluded.data.excluded_count).toBe(1);
  expect((await w.call("anna", "search_listings", { immoscout_geocode: "/de/berlin/berlin" })).data.listings.map((card: any) => card.id)).toEqual(["170000001", "170000002"]);
  expect((await w.call("ben", "search_listings", { immoscout_geocode: "/de/berlin/berlin" })).data.listings.map((card: any) => card.id)).toEqual(["170000001", "170000002"]);
  expect(w.store.raw.prepare("SELECT COUNT(*) AS n FROM ad_status").get()).toEqual(before);
  const stored = JSON.stringify([...w.objects.values()].map((entry) => [...entry.ctx.storage.data]));
  expect(stored).not.toContain("999999999");
  expect(JSON.stringify(w.store.raw.prepare("SELECT * FROM ad_seen").all())).not.toContain("999999999");
  expect([...w.cache.data.keys()].join(" ") + [...w.cache.data.values()].join(" ")).not.toContain("999999999");
  expect(logged.join("\n")).not.toMatch(/999999999|170000001|exclude/);
});

test("exclude_ids is validated: site and a 6 to 12 digit ad number, no extra fields, at most the limit", async () => {
  const w = twoUsers();
  const bad = [
    [{ site: "immobilienscout", id: "170000001" }], [{ site: "immoscout", id: "17000" }], [{ site: "immoscout", id: "1700000010000" }],
    [{ site: "immoscout", id: "170000001x" }], [{ site: "immoscout", id: 170000001 }], [{ site: "immoscout", id: "170000001", note: "x" }],
    ["immoscout:170000001"], Array.from({ length: MAX_EXCLUDE_IDS + 1 }, (_, n) => ({ site: "immoscout", id: String(100000000 + n) })),
  ];
  for (const exclude_ids of bad) {
    const response = await handle(rpc(w.keys.anna, "search_listings", { immoscout_geocode: "/de/berlin/berlin", exclude_ids }), w.env, w.throttle);
    const raw = await response.text();
    expect(raw).toMatch(/isError|error/);
    expect(raw).not.toContain("170000002");
  }
  expect(w.sites.seen).toHaveLength(0);
  const most = Array.from({ length: MAX_EXCLUDE_IDS }, (_, n) => ({ site: "immoscout", id: String(170000001 + n) }));
  expect((await w.call("anna", "search_listings", { immoscout_geocode: "/de/berlin/berlin", exclude_ids: most })).data).toMatchObject({ listings: [], excluded_count: 2 });
});

test("the deprecated tools and inputs say so in their descriptions and in the server instructions", async () => {
  const { INSTRUCTIONS, findPrompt } = await import("../src/guide");
  const { inputs } = await import("../src/server");
  const source = readFileSync(join(HERE, "..", "src", "server.ts"), "utf8");
  for (const tool of ["set_listing_status", "clear_listing_status", "list_listing_statuses"]) {
    const block = source.slice(source.indexOf(`registerTool("${tool}"`), source.indexOf(`registerTool("${tool}"`) + 400);
    expect(block).toMatch(/\(deprecated\)/);
    expect(block).toContain("${DEPRECATED}");
  }
  expect(inputs.SearchInput.shape.only_new.description).toMatch(/^Deprecated/);
  expect(inputs.SearchInput.shape.exclude_ids.description).toMatch(/never stored or logged/);
  expect(INSTRUCTIONS).toMatch(/set_listing_status, list_listing_statuses, clear_listing_status, only_new and is_new are deprecated/);
  expect(INSTRUCTIONS).not.toMatch(/then set_listing_status to remember/);
  expect(findPrompt("c", "1", "2")).not.toContain("only_new");
});

test("each portal session is stored, read and listed only for its own key, and the requests carry only that key's credentials", async () => {
  const w = twoUsers();
  await connectAll(w);
  for (const who of USERS) {
    const c = creds(who);
    expect(await vaultOf(w, who, "wggesucht")).toMatchObject({ access_token: c.wgToken, user_id: c.wgUser });
    expect(await vaultOf(w, who, "kleinanzeigen")).toMatchObject({ access_token: c.kaToken, user_id: c.kaUser });
    expect(await vaultOf(w, who, "immoscout")).toMatchObject({ cookies: `SSO=${c.is24Cookie}` });
    for (const site of ["wggesucht", "kleinanzeigen", "immoscout"]) {
      await expect(unseal(SECRET, other(who), site, (await storageOf(w, who).get<string>(`vault:${site}`))!)).rejects.toThrow();
    }
    const status = await w.call(who, "account_status");
    expect(status.data.sites).toMatchObject({ wggesucht: { connected: true, user_id: c.wgUser }, kleinanzeigen: { connected: true, user_id: c.kaUser } });
    expect(status.text).not.toContain(creds(other(who)).wgUser);
  }
  w.sites.seen.length = 0;
  for (const who of USERS) {
    const wg = await w.call(who, "list_conversations", { site: "wggesucht" });
    const ka = await w.call(who, "list_conversations", { site: "kleinanzeigen" });
    const is24 = await w.call(who, "list_conversations", { site: "immoscout" });
    expect(wg.text).toContain(`Landlord of ${who}`);
    expect(ka.text).toContain(`Seller of ${who}`);
    expect(is24.text).toContain(`Agent of ${who}`);
    for (const result of [wg, ka, is24]) expect(result.text).not.toMatch(new RegExp(`of ${other(who)}|Hello ${other(who)}`));
  }
  expect(w.sites.seen.every((call) => call.who.length === 1)).toBe(true);
  expect(w.sites.seen.map((call) => call.who[0])).toEqual(["anna", "anna", "anna", "ben", "ben", "ben"]);
  expect(logged.join("\n")).not.toMatch(/wg-(anna|ben)-token|is24-(anna|ben)-cookie|h\.ey/);
});

test("a Kleinanzeigen refresh by the keepalive alarm uses and updates only that key's session", async () => {
  const w = twoUsers();
  await connectAll(w);
  w.sites.seen.length = 0;
  await (w.objects.get("anna")!.instance as any).alarm();
  expect(w.sites.kaRenewals).toEqual(["anna"]);
  expect(w.sites.seen.every((call) => call.who.length === 1 && call.who[0] === "anna")).toBe(true);
  expect(await vaultOf(w, "anna", "kleinanzeigen")).toMatchObject({ access_token: creds("anna").kaRenewed });
  expect(await vaultOf(w, "ben", "kleinanzeigen")).toMatchObject({ access_token: creds("ben").kaToken });
  expect(logged).toContain("keepalive key=anna kleinanzeigen=alive wggesucht=alive immoscout=alive");
  w.sites.seen.length = 0;
  const ka = await w.call("ben", "list_conversations", { site: "kleinanzeigen" });
  expect(ka.text).toContain("Seller of ben");
  expect(w.sites.seen.map((call) => call.headers.authorization)).not.toContain(`Bearer ${creds("anna").kaRenewed}`);
  await (w.objects.get("ben")!.instance as any).alarm();
  expect(w.sites.kaRenewals).toEqual(["anna", "ben"]);
  expect(await vaultOf(w, "ben", "kleinanzeigen")).toMatchObject({ access_token: creds("ben").kaRenewed });
});

test("logout removes one key's session for one site and leaves the other key and the other sites alone", async () => {
  const w = twoUsers();
  await connectAll(w);
  for (const site of ["wggesucht", "kleinanzeigen", "immoscout"] as const) {
    expect((await w.call("anna", "account_logout", { site })).data).toMatchObject({ site, removed: true });
    expect(await storageOf(w, "anna").get(`vault:${site}`)).toBeUndefined();
    expect(await storageOf(w, "ben").get(`vault:${site}`)).toBeDefined();
    expect((await w.call("anna", "list_conversations", { site })).text).toMatch(/not connected/);
    expect((await w.call("ben", "list_conversations", { site })).isError).toBe(false);
  }
  expect((await w.call("ben", "account_status")).data.sites).toMatchObject({ wggesucht: { connected: true }, kleinanzeigen: { connected: true }, immoscout: { connected: true } });
});

test("setup links belong to one key: guessed, reused, expired, replaced and swapped links never touch another key's account", async () => {
  const w = twoUsers();
  const annaLink = (await w.call("anna", "account_login", { site: "wggesucht" })).data.url as string;
  const benLink = (await w.call("ben", "account_login", { site: "wggesucht" })).data.url as string;
  const token = (url: string) => url.split("/account/")[1];
  const guessed = `${ORIGIN}/account/${"A".repeat(43)}`;
  expect((await w.page(guessed)).status).toBe(404);
  expect((await w.page(guessed, uploadRequest(guessed, uploads("anna").wggesucht))).status).toBe(404);
  const swapped = await w.objects.get("ben")!.instance.fetch(new Request(annaLink, { method: "POST", headers: { "X-Flatsearch-Owner": "ben" }, body: "x=y" }));
  expect(swapped.status).toBe(404);
  const cross = await w.objects.get("ben")!.instance.fetch(new Request(annaLink, { headers: { "X-Flatsearch-Owner": "anna" } }));
  expect(cross.status).toBe(500);
  const [annaDone, benDone] = await Promise.all([
    w.page(annaLink, uploadRequest(annaLink, uploads("anna").wggesucht)),
    w.page(benLink, uploadRequest(benLink, uploads("ben").wggesucht)),
  ]);
  expect([annaDone.status, benDone.status]).toEqual([200, 200]);
  expect(await vaultOf(w, "anna", "wggesucht")).toMatchObject({ access_token: creds("anna").wgToken });
  expect(await vaultOf(w, "ben", "wggesucht")).toMatchObject({ access_token: creds("ben").wgToken });
  expect((await w.page(annaLink, uploadRequest(annaLink, uploads("ben").wggesucht))).status).toBe(404);
  expect(await vaultOf(w, "anna", "wggesucht")).toMatchObject({ access_token: creds("anna").wgToken });
  const first = (await w.call("anna", "account_login", { site: "kleinanzeigen" })).data.url as string;
  const benKa = (await w.call("ben", "account_login", { site: "kleinanzeigen" })).data.url as string;
  const second = (await w.call("anna", "account_login", { site: "kleinanzeigen" })).data.url as string;
  expect((await w.page(first)).status).toBe(404);
  expect((await w.page(second)).status).toBe(200);
  expect((await w.page(benKa)).status).toBe(200);
  const later = (await w.call("ben", "account_login", { site: "immoscout" })).data.url as string;
  const row = w.store.raw.prepare("SELECT label FROM link_index WHERE key = ?").get(`setup:${await hashToken(token(later))}`);
  expect(row).toEqual({ label: "ben" });
  w.store.raw.prepare("UPDATE link_index SET expires = 1 WHERE key = ?").run(`setup:${await hashToken(token(later))}`);
  expect((await w.page(later)).status).toBe(404);
  expect(await storageOf(w, "anna").get("vault:immoscout")).toBeUndefined();
  expect(await storageOf(w, "ben").get("vault:immoscout")).toBeUndefined();
});

test("a revoked key's setup links, tickets and keepalive stop, and nothing it stored is deleted", async () => {
  const w = twoUsers();
  await connect(w, "anna", "wggesucht");
  await w.call("anna", "set_listing_status", { url: AD("170000001"), status: "contacted" });
  const link = (await w.call("anna", "account_login", { site: "kleinanzeigen" })).data.url as string;
  expect(w.objects.get("anna")!.ctx.alarmAt()).not.toBeNull();
  w.store.raw.prepare("UPDATE api_keys SET revoked = '2026-12-01T00:00:00Z' WHERE label = 'anna'").run();
  expect((await handle(rpc(w.keys.anna, "account_status"), w.env, w.throttle)).status).toBe(401);
  expect((await w.page(link)).status).toBe(404);
  w.sites.seen.length = 0;
  w.objects.get("anna")!.ctx.storage.setAlarm(null as any);
  await (w.objects.get("anna")!.instance as any).alarm();
  expect(w.sites.seen).toHaveLength(0);
  expect(w.objects.get("anna")!.ctx.alarmAt()).toBeNull();
  expect(logged).toContain("keepalive key=anna stopped: no active key");
  expect(await storageOf(w, "anna").get("vault:wggesucht")).toBeDefined();
  expect(w.store.raw.prepare("SELECT COUNT(*) AS n FROM ad_status WHERE owner = 'anna'").get()).toEqual({ n: 1 });
  expect((await w.call("ben", "account_status")).isError).toBe(false);
});

test("conversations, replies and own-ad tools use the caller's own account, and the duplicate guard is per key", async () => {
  const w = twoUsers();
  await connectAll(w);
  w.sites.seen.length = 0;
  for (const who of USERS) {
    const sent = await w.call(who, "reply_to_conversation", { site: "kleinanzeigen", id: "shared:1", text: "Hallo, ist die Wohnung noch frei?", confirm: true });
    expect(sent.isError).toBe(false);
  }
  const replies = w.sites.seen.filter((call) => call.method === "POST" && call.url.includes("gateway.kleinanzeigen.de"));
  expect(replies.map((call) => [call.who, new URL(call.url).pathname.split("/")[4]])).toEqual([[["anna"], creds("anna").kaUser], [["ben"], creds("ben").kaUser]]);
  expect((await w.call("anna", "reply_to_conversation", { site: "kleinanzeigen", id: "shared:1", text: "Hallo, ist die Wohnung noch frei?", confirm: true })).text).toMatch(/identical/);
  const photo = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(1), 0xff, 0xd9));
  w.sites.seen.length = 0;
  for (const who of USERS) {
    const uploaded = await w.call(who, "upload_ad_photo", { image_base64: photo });
    expect(uploaded.text).toContain(`${who}-photo`);
    expect(uploaded.text).not.toContain(`${other(who)}-photo`);
  }
  expect(w.sites.seen.map((call) => call.who)).toEqual([["anna"], ["ben"]]);
  w.sites.seen.length = 0;
  const edit = await w.call("ben", "edit_ad", { ad_id: "3569691808", price: 500, confirm: true });
  expect(edit.isError).toBe(true);
  expect(w.sites.seen.filter((call) => call.method !== "GET")).toEqual([]);
  expect(w.sites.seen.every((call) => call.who[0] === "ben" && call.url.includes(`/users/${creds("ben").kaUser}/`))).toBe(true);
  expectNoCrossing(w);
});

test("the commute cache is per key, and the public site cookie jar is per key", async () => {
  const w = twoUsers();
  const route = { origin: "52.5,13.3", destination: "Musterstraße 1, 10115 Berlin", dates: ["2026-12-28"] };
  const annaFirst = await w.call("anna", "commute", route);
  expect(annaFirst.isError).toBe(false);
  expect(annaFirst.data.cached).toBe(false);
  const plans = () => w.sites.seen.filter((call) => call.url.includes("api.transitous.org") && call.url.includes("/plan")).length;
  const afterAnna = plans();
  expect((await w.call("anna", "commute", route)).data.cached).toBe(true);
  expect(plans()).toBe(afterAnna);
  const benFirst = await w.call("ben", "commute", route);
  expect(benFirst.data.cached).toBe(false);
  expect(plans()).toBeGreaterThan(afterAnna);
  const many = { origins: ["52.5,13.3", "52.51,13.31", "52.52,13.32"], destination: route.destination, mode: "walk" };
  w.sites.seen.length = 0;
  const manyCalls = () => w.sites.seen.filter((call) => call.url.includes("one-to-many")).length;
  const manyFirst = await w.call("anna", "commute_many", many);
  expect(manyFirst.isError, manyFirst.text).toBe(false);
  expect((await w.call("anna", "commute_many", many)).data.results[0].cached).toBe(true);
  expect(manyCalls()).toBe(1);
  expect((await w.call("ben", "commute_many", many)).data.results[0].cached).toBe(false);
  expect(manyCalls()).toBe(2);
  expect(new Set([...w.cache.data.keys()].filter((key) => key.startsWith("commute.")))).toHaveProperty("size", 4);

  w.sites.seen.length = 0;
  await w.call("anna", "search_listings", { immoscout_geocode: "/de/berlin/berlin" });
  await w.call("ben", "search_listings", { immoscout_geocode: "/de/berlin/berlin" });
  await w.call("anna", "search_listings", { immoscout_geocode: "/de/berlin/berlin" });
  const jars = w.sites.seen.filter((call) => call.url.includes("/search/list")).map((call) => call.headers.cookie ?? null);
  expect(jars).toEqual([null, null, "jar=first"]);
});

test("diagnostic tools exist only for allowed labels and read only the caller's own session", async () => {
  const w = twoUsers({ DIAGNOSTIC_KEYS: "anna" });
  await connectAll(w);
  w.sites.seen.length = 0;
  const probe = await w.call("anna", "diagnostic_wg_session");
  expect(probe.isError).toBe(false);
  expect(w.sites.seen.length).toBeGreaterThan(0);
  expect(w.sites.seen.every((call) => call.who.length === 0 || (call.who.length === 1 && call.who[0] === "anna"))).toBe(true);
  expect(probe.text).not.toMatch(/wg-(anna|ben)-token|40002/);
  const response = await handle(rpc(w.keys.ben, "diagnostic_wg_session"), w.env, w.throttle);
  expect(await response.text()).toMatch(/not found|Tool diagnostic_wg_session/i);
});

test("interleaved concurrent requests from both keys in one process stay separate", async () => {
  const w = twoUsers();
  await connectAll(w);
  w.sites.seen.length = 0;
  w.sites.delay = true;
  const jobs: { who: Who; run: () => Promise<{ isError: boolean; text: string; data: any }> }[] = [];
  for (let round = 0; round < 4; round++) {
    for (const who of USERS) {
      jobs.push({ who, run: () => w.call(who, "list_conversations", { site: "wggesucht" }) });
      jobs.push({ who, run: () => w.call(who, "list_conversations", { site: "kleinanzeigen" }) });
      jobs.push({ who, run: () => w.call(who, "list_conversations", { site: "immoscout" }) });
      jobs.push({ who, run: () => w.call(who, "account_status") });
      jobs.push({ who, run: () => w.call(who, "set_listing_status", { url: AD(String(180000000 + round)), status: `${who}-status-${round}` }) });
    }
  }
  jobs.sort(() => Math.random() - 0.5);
  const results = await Promise.all(jobs.map(async (job) => ({ who: job.who, result: await job.run() })));
  for (const { who, result } of results) {
    expect(result.isError, result.text).toBe(false);
    expect(result.text).not.toMatch(new RegExp(`of ${other(who)}|${other(who)}-status|${creds(other(who)).wgUser}|${creds(other(who)).kaUser}`));
  }
  expectNoCrossing(w);
  for (const who of USERS) {
    const list = await w.call(who, "list_listing_statuses");
    expect(list.data.total_tracked).toBe(4);
    expect(list.data.entries.every((entry: any) => entry.status.startsWith(`${who}-status-`))).toBe(true);
    expect(await vaultOf(w, who, "wggesucht")).toMatchObject({ access_token: creds(who).wgToken });
  }
});

test("browser sign-in tickets reach only the ticket's own key, and a swapped ticket is refused by the other key's store", async () => {
  const w = twoUsers({ LOGIN_BROWSER_URL: BROWSER_ORIGIN, LOGIN_BROKER_HMAC: BROKER_HMAC });
  const brokerKey = newKey();
  addKey(w.store.raw, BROKER_LABEL, brokerKey);
  const ticketFor = async (who: Who) => {
    const link = (await w.call(who, "account_login", { site: "wggesucht" })).data.url as string;
    const form = new URLSearchParams({ method: "browser" });
    const moved = await w.page(link, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "203.0.113.30" }, body: form.toString() });
    expect(moved.status).toBe(303);
    return moved.headers.get("Location")!.split("/t/")[1];
  };
  const tickets = { anna: await ticketFor("anna"), ben: await ticketFor("ben") };
  const { createHash, createHmac } = await import("node:crypto");
  const broker = (path: string, body: Record<string, unknown>) => {
    const raw = JSON.stringify(body);
    const at = String(Math.floor(Date.now() / 1000));
    const signed = `${body.ticket}\n${body.site ?? ""}\n${at}\n${createHash("sha256").update(raw).digest("hex")}`;
    return handle(new Request(`${ORIGIN}${path}`, {
      method: "POST", body: raw,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${brokerKey}`, "X-Fs-Timestamp": at, "X-Fs-Signature": createHmac("sha256", BROKER_HMAC).update(signed).digest("hex"), "CF-Connecting-IP": "203.0.113.40" },
    }), w.env, w.throttle);
  };
  for (const who of USERS) expect((await broker(REDEEM_PATH, { ticket: tickets[who] })).status).toBe(200);
  const agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
  const [annaStored, benStored] = await Promise.all(USERS.map((who) => broker(RESULT_PATH, { ticket: tickets[who], site: "wggesucht", cookies: uploads(who).wggesucht, user_agent: agent })));
  expect([annaStored.status, benStored.status]).toEqual([200, 200]);
  expect(await vaultOf(w, "anna", "wggesucht")).toMatchObject({ access_token: creds("anna").wgToken });
  expect(await vaultOf(w, "ben", "wggesucht")).toMatchObject({ access_token: creds("ben").wgToken });
  expect((await broker(RESULT_PATH, { ticket: tickets.anna, site: "wggesucht", cookies: uploads("ben").wggesucht, user_agent: agent })).status).toBe(404);
  expect(await vaultOf(w, "anna", "wggesucht")).toMatchObject({ access_token: creds("anna").wgToken });
  const ben = w.objects.get("ben")!.instance as any;
  expect(await ben.loginRedeem("ben", await hashToken(tickets.anna))).toBeNull();
  expect(await ben.loginResult("ben", await hashToken(tickets.anna), "wggesucht", uploads("ben").wggesucht, agent)).toBeNull();
  expect(await ben.loginResult("anna", await hashToken(tickets.anna), "wggesucht", uploads("anna").wggesucht, agent)).toBeNull();
  expect(await vaultOf(w, "anna", "wggesucht")).toMatchObject({ access_token: creds("anna").wgToken });
  expect((await broker(REDEEM_PATH, { ticket: "Z".repeat(43) })).status).toBe(404);
});

test("a storage object refuses every request for a label other than the one it belongs to", async () => {
  const w = twoUsers();
  await w.call("ben", "account_status");
  const ben = w.objects.get("ben")!.instance as any;
  const forged = await ben.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "X-Flatsearch-Owner": "anna", "Content-Type": "application/json" }, body: "{}" }));
  expect(forged.status).toBe(500);
  expect(await ben.onboarding("anna")).toBeNull();
  expect(await ben.loginRedeem("anna", "0".repeat(64))).toBeNull();
  expect(logged.some((line) => line.includes("refused a request for another key label"))).toBe(true);
  const fresh = new FlatsearchSession(fakeObjectContext() as any, w.env) as any;
  expect(await fresh.loginRedeem("ben", "0".repeat(64))).toBeNull();
  expect(await fresh.onboarding("anna")).toBeNull();
  expect((await fresh.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "X-Flatsearch-Owner": "anna" }, body: "{}" }))).status).toBe(500);
});
