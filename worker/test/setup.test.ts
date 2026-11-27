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

const WG_FIELDS = { access_token: "acc", refresh_token: "ref", dev_ref_no: "dev", user_id: "4242", client_id: "wg_desktop_website" };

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

test("the page is strict: CSP, no scripts, no external assets, no password field", async () => {
  const { service } = setup();
  const { url } = await service.login("wggesucht");
  const response = await service.setupPage(new Request(url), tokenOf(url));
  const html = await response.text();
  expect(response.headers.get("Content-Security-Policy")).toMatch(/default-src 'none'/);
  expect(html).not.toMatch(/<script|src=|type="password"|<link/i);
  expect(html).toContain("prefers-color-scheme:dark");
  for (const name of ["access_token", "refresh_token", "dev_ref_no", "user_id", "client_id"]) expect(html).toContain(`name="${name}"`);
});

test("a link works once: tokens are sealed, the link is consumed", async () => {
  const { service, storage, index } = setup();
  const { url } = await service.login("wggesucht");
  const done = await service.setupPage(post(url, WG_FIELDS), tokenOf(url));
  expect(done.status).toBe(200);
  const blob = await storage.get<string>("vault:wggesucht");
  expect(blob).not.toContain("acc");
  expect(await unseal(SECRET, "me", "wggesucht", blob!)).toMatchObject({ access_token: "acc", user_id: "4242" });
  expect(index.data.size).toBe(0);
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(404);
  expect((await service.setupPage(post(url, WG_FIELDS), tokenOf(url))).status).toBe(404);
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
    expect((await service.setupPage(post(url, { ...WG_FIELDS, user_id: "abc" }), tokenOf(url))).status).toBe(400);
  }
  expect((await service.setupPage(post(url, WG_FIELDS), tokenOf(url))).status).toBe(429);
  expect((await service.setupPage(post(url, WG_FIELDS), tokenOf(url))).status).toBe(404);
});

test("a cross-origin post is refused", async () => {
  const { service } = setup();
  const { url } = await service.login("wggesucht");
  const request = new Request(url, { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "a=b" });
  expect((await service.setupPage(request, tokenOf(url))).status).toBe(403);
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

test("kleinanzeigen: the page offers a token-import form with no password field and strict CSP", async () => {
  const { service } = setup();
  const { url } = await service.login("kleinanzeigen");
  const response = await service.setupPage(new Request(url), tokenOf(url));
  const html = await response.text();
  expect(response.headers.get("Content-Security-Policy")).toMatch(/default-src 'none'/);
  expect(html).not.toMatch(/<script|src=|type="password"|<link/i);
  expect(html).toContain("prefers-color-scheme:dark");
  expect(html).toContain('name="access_token"');
  expect(html).toContain('name="user_id"');
  expect(html).toContain("m-mein-profil.json");
  expect(html).toContain("ka-login://");
});

test("kleinanzeigen: pasting an access token and user id seals the session without any network call", async () => {
  const jwt = fakeJwt({ exp: 2_000_000_000 });
  const { service, storage, calls } = setup();
  const { url } = await service.login("kleinanzeigen");
  const done = await service.setupPage(post(url, { access_token: jwt, user_id: "777" }), tokenOf(url));
  expect(done.status).toBe(200);
  expect(calls).toHaveLength(0);
  const blob = await storage.get<string>("vault:kleinanzeigen");
  expect(blob).not.toContain(jwt);
  const state = await unseal(SECRET, "me", "kleinanzeigen", blob!) as Record<string, unknown>;
  expect(state).toMatchObject({ access_token: jwt, user_id: "777", expires_at: 2_000_000_000 });
  expect(state.refresh_token).toBeUndefined();
});

test("kleinanzeigen: the user id can come from the token, and a refresh token is kept when given", async () => {
  const jwt = fakeJwt({ preferred_username: "555", exp: 2_000_000_000 });
  const { service, storage } = setup();
  const { url } = await service.login("kleinanzeigen");
  const done = await service.setupPage(post(url, { access_token: jwt, refresh_token: "r9", user_id: "" }), tokenOf(url));
  expect(done.status).toBe(200);
  expect(await unseal(SECRET, "me", "kleinanzeigen", (await storage.get<string>("vault:kleinanzeigen"))!))
    .toMatchObject({ user_id: "555", refresh_token: "r9" });
});

test("kleinanzeigen: import with no access token, or a token that names no user, is refused and stores nothing", async () => {
  const { service, storage } = setup();
  const first = await service.login("kleinanzeigen");
  expect((await service.setupPage(post(first.url, { user_id: "777" }), tokenOf(first.url))).status).toBe(400);
  const second = await service.login("kleinanzeigen");
  const opaque = await service.setupPage(post(second.url, { access_token: "opaque-token-no-claims" }), tokenOf(second.url));
  expect(opaque.status).toBe(400);
  expect(await opaque.text()).toContain("user id");
  expect(await storage.get("vault:kleinanzeigen")).toBeUndefined();
});
