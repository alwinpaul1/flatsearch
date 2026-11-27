import { expect, test } from "vitest";

import { AccountService } from "../src/accounts";
import { LINK_TTL_SECONDS, MAX_ATTEMPTS, lookupLabel } from "../src/setup";
import { unseal } from "../src/vault";
import { fakeJwt, memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";

const SECRET = "k".repeat(40);

function setup(answers: Parameters<typeof scriptedFetch>[0] = () => ({ status: 500 })) {
  const storage = memoryStorage();
  const index = memoryIndex();
  const clock = { at: 1_000_000 };
  const { fetcher, calls } = scriptedFetch(answers);
  const service = new AccountService({ storage, index, label: "me", secret: SECRET, fetcher, now: () => clock.at });
  return { storage, index, clock, service, calls };
}

const tokenOf = (url: string): string => url.split("/account/")[1];
const post = (url: string, fields: Record<string, string>): Request =>
  new Request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://flatsearch.alwinpaul.me" }, body: new URLSearchParams(fields) });


const cookie = (name: string, value: string, domain: string) => ({ name, value, domain, path: "/" });
const WG_COOKIES = [
  cookie("X-Access-Token", "acc", ".wg-gesucht.de"), cookie("X-Refresh-Token", "ref", ".wg-gesucht.de"),
  cookie("X-Dev-Ref-No", "dev", ".wg-gesucht.de"), cookie("X-User-Id", "4242", "www.wg-gesucht.de"),
];
const jwtAccess = fakeJwt({ exp: 2_000_000_000 });
const KA_COOKIES = [cookie("access_token", jwtAccess, ".kleinanzeigen.de")];

function upload(url: string, items: unknown): Request {
  const body = new FormData();
  body.set("cookies_file", new File([JSON.stringify(items)], "cookies.json", { type: "application/json" }));
  return new Request(url, { method: "POST", headers: { Origin: "https://flatsearch.alwinpaul.me" }, body });
}

test("login mints a 32-byte link whose hash maps to the key label in the index", async () => {
  const { service, index } = setup();
  const minted = await service.login("wggesucht");
  expect(minted.url).toMatch(/^https:\/\/flatsearch\.alwinpaul\.me\/account\/[A-Za-z0-9_-]{43}$/);
  expect(minted.expires_in_seconds).toBe(LINK_TTL_SECONDS);
  expect(await lookupLabel(index, tokenOf(minted.url))).toBe("me");
  expect([...index.data.keys()].every((k) => !k.includes(tokenOf(minted.url)))).toBe(true);
});

test("login without ACCOUNT_ENC_KEY is refused", async () => {
  const service = new AccountService({ storage: memoryStorage(), index: memoryIndex(), label: "me", secret: undefined });
  await expect(service.login("wggesucht")).rejects.toThrow(/ACCOUNT_ENC_KEY/);
});

test("the page is strict upload-only: CSP, no scripts, a file input, no manual or password field", async () => {
  for (const site of ["wggesucht", "kleinanzeigen"] as const) {
    const { service } = setup();
    const { url } = await service.login(site);
    const response = await service.setupPage(new Request(url), tokenOf(url));
    const html = await response.text();
    expect(response.headers.get("Content-Security-Policy")).toMatch(/default-src 'none'/);
    expect(html).not.toMatch(/<script|src=|type="password"|<link/i);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain('name="cookies_file"');
    expect(html).toContain('type="file"');
    expect(html).not.toMatch(/name="access_token"|name="user_id"|name="dev_ref_no"/);
    expect(html).toContain("EditThisCookie");
  }
});

test("a link works once: a WG cookie upload with a user-id cookie is sealed without any network call", async () => {
  const { service, storage, index, calls } = setup();
  const { url } = await service.login("wggesucht");
  const done = await service.setupPage(upload(url, WG_COOKIES), tokenOf(url));
  expect(done.status).toBe(200);
  expect(calls).toHaveLength(0);
  const blob = await storage.get<string>("vault:wggesucht");
  expect(blob).not.toContain("acc");
  expect(await unseal(SECRET, "me", "wggesucht", blob!)).toMatchObject({ access_token: "acc", refresh_token: "ref", dev_ref_no: "dev", user_id: "4242", client_id: "wg_desktop_website" });
  expect(index.data.size).toBe(0);
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(404);
  expect((await service.setupPage(upload(url, WG_COOKIES), tokenOf(url))).status).toBe(404);
});

test("a link expires after 10 minutes", async () => {
  const { service, clock } = setup();
  const { url } = await service.login("wggesucht");
  clock.at += LINK_TTL_SECONDS * 1000 + 1;
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(404);
});

test("failed posts are capped, then the link is discarded", async () => {
  const { service } = setup();
  const { url } = await service.login("wggesucht");
  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    expect((await service.setupPage(upload(url, { not: "an array" }), tokenOf(url))).status).toBe(400);
  }
  expect((await service.setupPage(upload(url, WG_COOKIES), tokenOf(url))).status).toBe(429);
  expect((await service.setupPage(upload(url, WG_COOKIES), tokenOf(url))).status).toBe(404);
});

test("a post with an unknown token is refused", async () => {
  const { service } = setup();
  await service.login("wggesucht");
  const request = new Request("https://flatsearch.alwinpaul.me/account/not-a-real-token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "a=b" });
  expect((await service.setupPage(request, "not-a-real-token")).status).toBe(404);
});

test("a new link for the same site revokes the earlier one", async () => {
  const { service } = setup();
  const first = await service.login("wggesucht");
  await service.login("wggesucht");
  expect((await service.setupPage(new Request(first.url), tokenOf(first.url))).status).toBe(404);
});

test("kleinanzeigen: the page links to the Auth0 PKCE authorize URL and the pasted callback is exchanged", async () => {
  const jwt = fakeJwt({ preferred_username: "777" });
  const { service, storage, calls } = setup(() => ({ json: { access_token: jwt, refresh_token: "r1", expires_in: 3600 } }));
  const { url } = await service.login("kleinanzeigen");
  const html = await (await service.setupPage(new Request(url), tokenOf(url))).text();
  const href = html.match(/href="([^"]+)"/)![1].replace(/&#38;/g, "&");
  const authorize = new URL(href);
  expect(authorize.origin + authorize.pathname).toBe("https://login.kleinanzeigen.de/authorize");
  expect(authorize.searchParams.get("client_id")).toBe("uV5j90myVPc2XzEOFuWUD2At17OACEGQ");
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("scope")).toBe("openid email profile offline_access");
  expect(authorize.searchParams.get("redirect_uri")).toBe("ka-login://login.kleinanzeigen.de/android/com.ebay.kleinanzeigen/callback");
  const state = authorize.searchParams.get("state")!;

  const wrong = await service.setupPage(post(url, { callback_url: "ka-login://login.kleinanzeigen.de/android/com.ebay.kleinanzeigen/callback?code=abc&state=other" }), tokenOf(url));
  expect(wrong.status).toBe(400);
  expect(calls).toHaveLength(0);

  const callback = `ka-login://login.kleinanzeigen.de/android/com.ebay.kleinanzeigen/callback?code=thecode&state=${state}`;
  const ok = await service.setupPage(post(url, { callback_url: callback }), tokenOf(url));
  expect(ok.status).toBe(200);
  expect(calls[0].url).toBe("https://login.kleinanzeigen.de/oauth/token");
  expect(calls[0].body).toMatchObject({ grant_type: "authorization_code", code: "thecode", client_id: "uV5j90myVPc2XzEOFuWUD2At17OACEGQ" });
  expect(calls[0].body.code_verifier).toBeTruthy();
  expect(await unseal(SECRET, "me", "kleinanzeigen", (await storage.get<string>("vault:kleinanzeigen"))!)).toMatchObject({ user_id: "777", refresh_token: "r1" });
});

test("kleinanzeigen: a refusal from the token endpoint is surfaced and nothing is stored", async () => {
  const { service, storage } = setup(() => ({ status: 403, text: "<html>Access Denied</html>" }));
  const { url } = await service.login("kleinanzeigen");
  const html = await (await service.setupPage(new Request(url), tokenOf(url))).text();
  const state = new URL(html.match(/href="([^"]+)"/)![1].replace(/&#38;/g, "&")).searchParams.get("state")!;
  const response = await service.setupPage(post(url, { callback_url: `ka-login://login.kleinanzeigen.de/android/com.ebay.kleinanzeigen/callback?code=c&state=${state}` }), tokenOf(url));
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("Nothing was stored");
  expect(await storage.get("vault:kleinanzeigen")).toBeUndefined();
});

test("kleinanzeigen: an uploaded cookie export is accepted and user_id is fetched from the profile endpoint", async () => {
  const profileCalls: string[] = [];
  const { service, storage, calls } = setup((call) => {
    profileCalls.push(call.url);
    return { json: { userId: "777" } };
  });
  const { url } = await service.login("kleinanzeigen");
  const done = await service.setupPage(upload(url, KA_COOKIES), tokenOf(url));
  expect(done.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://www.kleinanzeigen.de/m-mein-profil.json");
  expect(calls[0].headers.Cookie).toContain(`access_token=${jwtAccess}`);
  const blob = await storage.get<string>("vault:kleinanzeigen");
  expect(blob).not.toContain(jwtAccess);
  expect(await unseal(SECRET, "me", "kleinanzeigen", blob!)).toMatchObject({ access_token: jwtAccess, user_id: "777", expires_at: 2_000_000_000 });
});

test("kleinanzeigen: an invalid or expired uploaded session is refused and nothing is stored", async () => {
  const { service, storage } = setup(() => ({ status: 401, json: {} }));
  const { url } = await service.login("kleinanzeigen");
  const response = await service.setupPage(upload(url, KA_COOKIES), tokenOf(url));
  expect(response.status).toBe(400);
  expect(await response.text()).toMatch(/not valid|expired/i);
  expect(await storage.get("vault:kleinanzeigen")).toBeUndefined();
});

test("kleinanzeigen: a file without an access_token cookie is refused by name, nothing stored", async () => {
  const { service, storage, calls } = setup();
  const { url } = await service.login("kleinanzeigen");
  const response = await service.setupPage(upload(url, [cookie("other", "x", ".kleinanzeigen.de")]), tokenOf(url));
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("access_token");
  expect(calls).toHaveLength(0);
  expect(await storage.get("vault:kleinanzeigen")).toBeUndefined();
});

test("kleinanzeigen: cookies for another domain are ignored", async () => {
  const { service, storage } = setup(() => ({ json: { userId: "777" } }));
  const { url } = await service.login("kleinanzeigen");
  const response = await service.setupPage(upload(url, [cookie("access_token", jwtAccess, ".example.com")]), tokenOf(url));
  expect(response.status).toBe(400);
  expect(await storage.get("vault:kleinanzeigen")).toBeUndefined();
});

test("wggesucht: a user id carried inside the access token is used without any network call", async () => {
  const { service, storage, calls } = setup();
  const { url } = await service.login("wggesucht");
  const withJwt = WG_COOKIES.filter((c) => c.name !== "X-User-Id").concat(cookie("X-Access-Token", fakeJwt({ user_id: "4242" }), ".wg-gesucht.de"));
  const done = await service.setupPage(upload(url, withJwt), tokenOf(url));
  expect(done.status).toBe(200);
  expect(calls).toHaveLength(0);
  expect(await unseal(SECRET, "me", "wggesucht", (await storage.get<string>("vault:wggesucht"))!)).toMatchObject({ user_id: "4242" });
});

test("wggesucht: an alternate user-id cookie name is matched case-insensitively", async () => {
  const { service, storage } = setup();
  const { url } = await service.login("wggesucht");
  const alt = WG_COOKIES.filter((c) => c.name !== "X-User-Id").concat(cookie("userId", "9999", "www.wg-gesucht.de"));
  expect((await service.setupPage(upload(url, alt), tokenOf(url))).status).toBe(200);
  expect(await unseal(SECRET, "me", "wggesucht", (await storage.get<string>("vault:wggesucht"))!)).toMatchObject({ user_id: "9999" });
});

test("wggesucht: when the id is nowhere, the page lists the cookie names found and stores nothing", async () => {
  const { service, storage, calls } = setup();
  const { url } = await service.login("wggesucht");
  const distinctive = [cookie("X-Access-Token", "ZZSECRETTOKENZZ", ".wg-gesucht.de"), cookie("X-Refresh-Token", "ref", ".wg-gesucht.de"), cookie("X-Dev-Ref-No", "dev", ".wg-gesucht.de")];
  const response = await service.setupPage(upload(url, distinctive), tokenOf(url));
  expect(response.status).toBe(400);
  const html = await response.text();
  expect(html).toContain("Cookies in your file:");
  expect(html).toContain("X-Access-Token");
  expect(html).not.toContain("ZZSECRETTOKENZZ");
  expect(calls).toHaveLength(0);
  expect(await storage.get("vault:wggesucht")).toBeUndefined();
});

test("wggesucht: a file missing a token cookie is refused by name and makes no network call", async () => {
  const { service, storage, calls } = setup();
  const { url } = await service.login("wggesucht");
  const missing = WG_COOKIES.filter((c) => c.name !== "X-Refresh-Token");
  const response = await service.setupPage(upload(url, missing), tokenOf(url));
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("X-Refresh-Token");
  expect(calls).toHaveLength(0);
  expect(await storage.get("vault:wggesucht")).toBeUndefined();
});

test("a non-array or non-cookie upload is rejected and nothing is stored", async () => {
  const { service, storage } = setup();
  for (const payload of [{ not: "array" }, [1, 2, 3], ["x"], [{ foo: "bar" }]]) {
    const { url } = await service.login("wggesucht");
    const response = await service.setupPage(upload(url, payload), tokenOf(url));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("cookie export");
  }
  expect(await storage.get("vault:wggesucht")).toBeUndefined();
});

test("an oversize upload is rejected", async () => {
  const { service } = setup();
  const { url } = await service.login("wggesucht");
  const huge = [cookie("X-Access-Token", "a".repeat(300 * 1024), ".wg-gesucht.de")];
  const response = await service.setupPage(upload(url, huge), tokenOf(url));
  expect(response.status).toBe(413);
});
