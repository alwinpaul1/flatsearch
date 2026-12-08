import { createHash } from "node:crypto";
import { expect, test } from "vitest";

import { AccountService } from "../src/accounts";
import { is24SignInProbe, IS24_PROBE_PASSWORD } from "../src/is24SignIn";
import { AUTH_FAILED_HEADER, MAX_ATTEMPTS } from "../src/setup";
import { seal, unseal } from "../src/vault";
import { fakeJwt, memoryIndex, memoryStorage, scriptedFetch, type Answer, type Call } from "./helpers/memory";

const SECRET = "k".repeat(40);
const PASSWORD = "correct horse battery staple";
const EMAIL = "tenant@example.com";
const LOGIN = "https://login.immobilienscout24.de";
const MOBILE = "https://www.immobilienscout24.de/nachrichten-manager/api/mobile/v1";
const WEB = "https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations";
const ACCESS = fakeJwt({ exp: 1_800_003_600 });
const NOW = 1_800_000_000_000;

const widget = `<html><script nonce="x">var oktaData = {"signIn":{"stateToken":"eyJ6aXAi\\x2Dstate\\x2Dtoken\\x2Dvalue"}};</script></html>`;
const passwordStep = {
  stateHandle: "handle-2", currentAuthenticatorEnrollment: { value: { type: "password" } },
  remediation: { value: [{ name: "challenge-authenticator", value: [{ name: "credentials" }, { name: "stateHandle" }] }] },
};
const failed = { ...passwordStep, messages: { value: [{ message: "Authentifizierung fehlgeschlagen", i18n: { key: "errors.E0000004" }, class: "ERROR" }] } };
const success = { success: { name: "success-redirect", href: `${LOGIN}/login/token/redirect?stateToken=done` } };
const emailStep = {
  stateHandle: "handle-3", currentAuthenticatorEnrollment: { value: { type: "email" } },
  remediation: { value: [{ name: "challenge-authenticator", value: [{ name: "credentials" }, { name: "stateHandle" }] }] },
};

interface Script {
  answer?: (call: Call) => Answer;
  open?: Answer;
}

function okta(script: Script = {}) {
  return (call: Call): Answer => {
    if (call.url.startsWith(`${LOGIN}/oauth2/aus1227au6oBg6hGH417/v1/authorize`)) return script.open ?? { text: widget, setCookies: ["JSESSIONID=j1; Path=/; Secure"] };
    if (call.url === `${LOGIN}/idp/idx/introspect`) return { json: { stateHandle: "handle-1", remediation: { value: [{ name: "identify", value: [{ name: "identifier" }, { name: "stateHandle" }] }] } } };
    if (call.url === `${LOGIN}/idp/idx/identify`) return { json: passwordStep };
    if (call.url === `${LOGIN}/idp/idx/challenge/answer` && script.answer) return script.answer(call);
    if (call.url === `${LOGIN}/idp/idx/challenge/answer`) return call.body.credentials.passcode === PASSWORD ? { json: success } : { status: 401, json: failed };
    if (call.url.startsWith(`${LOGIN}/login/token/redirect`)) return { status: 302, headers: { Location: "immobilienscout24.de:/loginCallback?code=the-code&state=s" } };
    if (call.url === `${LOGIN}/oauth2/aus1227au6oBg6hGH417/v1/token`) return { json: { access_token: ACCESS, refresh_token: "app-refresh-1", expires_in: 3600 } };
    return { status: 500 };
  };
}

function setup(answers: (call: Call) => Answer | Error) {
  const storage = memoryStorage();
  const index = memoryIndex();
  const { fetcher, calls } = scriptedFetch(answers);
  const service = new AccountService({ storage, index, label: "me", secret: SECRET, fetcher, now: () => NOW });
  return { storage, index, service, calls };
}

const tokenOf = (url: string): string => url.split("/account/")[1];

const post = (url: string, fields: Record<string, string>): Request => new Request(url, {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(),
});

const signIn = (service: AccountService, url: string, password = PASSWORD): Promise<Response> =>
  service.setupPage(post(url, { method: "password", email: EMAIL, password }), tokenOf(url));

const stored = async (storage: ReturnType<typeof memoryStorage>) =>
  unseal<Record<string, unknown>>(SECRET, "me", "immoscout", (await storage.get<string>("vault:immoscout"))!);

const everything = (storage: ReturnType<typeof memoryStorage>, index: ReturnType<typeof memoryIndex>): string =>
  JSON.stringify([...storage.data]) + JSON.stringify([...index.data]);

test("the ImmoScout24 page offers the email sign-in first and the cookie upload second, with no script", async () => {
  const { service } = setup(() => ({ status: 500 }));
  const { url, instructions } = await service.login("immoscout");
  const response = await service.setupPage(new Request(url), tokenOf(url));
  const html = await response.text();
  expect(response.headers.get("Content-Security-Policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'$/);
  expect(html).not.toMatch(/<script|<img|<link|\ssrc=|style="/i);
  expect(html).toContain("prefers-color-scheme:dark");
  expect(html.indexOf('type="password"')).toBeGreaterThan(0);
  expect(html.indexOf('type="password"')).toBeLessThan(html.indexOf('name="cookies_file"'));
  expect(html).toContain('autocomplete="current-password"');
  expect(html).toContain("Recommended");
  expect(html).toContain("sends your password once");
  expect(html).toContain("never stores or logs it");
  expect(html).toContain("Passwort vergessen");
  expect(html).toContain("use the email sign-in above");
  expect(html).not.toContain("Skip for now");
  expect(instructions).toMatch(/email and password/);
  expect(instructions).toMatch(/Never paste a password/);
});

test("an email sign-in walks the login server's steps, exchanges the code with PKCE and seals only the tokens", async () => {
  const { service, storage, index, calls } = setup(okta());
  const { url } = await service.login("immoscout");
  const done = await signIn(service, url);
  const html = await done.text();
  expect(done.status).toBe(200);
  expect(html).toContain("Connected");
  expect(calls.map((c) => `${c.method} ${c.url.split("?")[0].replace(LOGIN, "")}`)).toEqual([
    "GET /oauth2/aus1227au6oBg6hGH417/v1/authorize", "POST /idp/idx/introspect", "POST /idp/idx/identify", "POST /idp/idx/challenge/answer",
    "GET /login/token/redirect", "POST /oauth2/aus1227au6oBg6hGH417/v1/token",
  ]);
  const authorize = new URL(calls[0].url).searchParams;
  expect(authorize.get("client_id")).toBe("is24-android-de");
  expect(authorize.get("redirect_uri")).toBe("immobilienscout24.de:/loginCallback");
  expect(authorize.get("prompt")).toBeNull();
  expect(calls[1].body).toEqual({ stateToken: "eyJ6aXAi-state-token-value" });
  expect(calls[2].body).toEqual({ identifier: EMAIL, stateHandle: "handle-1" });
  expect(calls[3].body).toEqual({ credentials: { passcode: PASSWORD }, stateHandle: "handle-2" });
  expect(calls[3].headers.Cookie).toBe("JSESSIONID=j1");
  const exchange = new URLSearchParams(calls[5].body as string);
  expect(exchange.get("grant_type")).toBe("authorization_code");
  expect(exchange.get("code")).toBe("the-code");
  expect(exchange.get("redirect_uri")).toBe("immobilienscout24.de:/loginCallback");
  expect(createHash("sha256").update(exchange.get("code_verifier") as string).digest("base64url")).toBe(authorize.get("code_challenge"));
  expect(calls.filter((c) => JSON.stringify(c).includes(PASSWORD)).map((c) => c.url)).toEqual([`${LOGIN}/idp/idx/challenge/answer`]);
  expect(await stored(storage)).toEqual({
    cookies: "", sso_cookies: "", user_id: "", access_token: ACCESS, refresh_token: "app-refresh-1", expires_at: 1_800_003_600, saved_at: new Date(NOW).toISOString(),
  });
  expect(everything(storage, index)).not.toContain(PASSWORD);
  expect(everything(storage, index)).not.toContain(EMAIL);
  expect(html).not.toContain(PASSWORD);
  expect([...storage.data.keys()].filter((key) => key.startsWith("pending"))).toEqual([]);
  expect((await service.status() as any).sites.immoscout).toMatchObject({
    connected: true, messaging: "read and send", first_contact: true, renewal: "app_token", sign_in: ["app_sign_in"],
  });
  expect((await service.setupPage(new Request(url), tokenOf(url))).status).toBe(404);
});

test("a wrong password is refused without storing anything, marks the answer for the throttle and never echoes the password", async () => {
  const { service, storage, index } = setup(okta());
  const { url } = await service.login("immoscout");
  const refused = await signIn(service, url, "not-the-password");
  const html = await refused.text();
  expect(refused.status).toBe(400);
  expect(refused.headers.get(AUTH_FAILED_HEADER)).toBe("1");
  expect(html).toContain("did not accept this email and password");
  expect(html).toContain('type="password"');
  expect(html).not.toContain("not-the-password");
  expect(html).not.toContain(EMAIL);
  expect(storage.data.has("vault:immoscout")).toBe(false);
  expect(everything(storage, index)).not.toContain("not-the-password");
  for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) expect((await signIn(service, url, "not-the-password")).status).toBe(400);
  expect((await signIn(service, url)).status).toBe(429);
  expect(storage.data.has("vault:immoscout")).toBe(false);
});

test("a malformed email or an empty password is refused before any request", async () => {
  const { service, calls } = setup(okta());
  const { url } = await service.login("immoscout");
  const noAddress = await service.setupPage(post(url, { method: "password", email: "not an address", password: PASSWORD }), tokenOf(url));
  expect(await noAddress.text()).toContain("Enter the email address");
  const noPassword = await service.setupPage(post(url, { method: "password", email: EMAIL, password: "" }), tokenOf(url));
  expect(await noPassword.text()).toContain("Enter your ImmoScout24 password");
  expect(noPassword.headers.has(AUTH_FAILED_HEADER)).toBe(false);
  expect(calls).toHaveLength(0);
});

test("a code by email is asked for on a second page and the waiting state holds no password", async () => {
  const { service, storage, index, calls } = setup(okta({
    answer: (call) => (call.body.credentials.passcode === PASSWORD ? { json: emailStep }
      : call.body.credentials.passcode === "123456" ? { json: success } : { status: 401, json: { ...emailStep, messages: { value: [{ i18n: { key: "api.authn.error.PASSCODE_INVALID" }, class: "ERROR" }] } } }),
  }));
  const { url } = await service.login("immoscout");
  const asked = await signIn(service, url);
  const html = await asked.text();
  expect(asked.status).toBe(200);
  expect(html).toContain("Enter the code from ImmoScout24");
  expect(html).toContain("by email");
  expect(html).toContain('autocomplete="one-time-code"');
  expect(html).not.toContain('type="password"');
  expect(everything(storage, index)).not.toContain(PASSWORD);
  expect(storage.data.has("vault:immoscout")).toBe(false);
  expect(await (await service.setupPage(new Request(url), tokenOf(url))).text()).toContain("Enter the code from ImmoScout24");

  const wrong = await service.setupPage(post(url, { method: "code", code: "000000" }), tokenOf(url));
  expect(wrong.status).toBe(400);
  expect(wrong.headers.get(AUTH_FAILED_HEADER)).toBe("1");
  expect(await wrong.text()).toContain("did not accept this code");

  const done = await service.setupPage(post(url, { method: "code", code: "123 456" }), tokenOf(url));
  expect(await done.text()).toContain("Connected");
  expect(calls.at(-3)?.body).toEqual({ credentials: { passcode: "123456" }, stateHandle: "handle-3" });
  expect(calls.at(-3)?.headers.Cookie).toBe("JSESSIONID=j1");
  expect(await stored(storage)).toMatchObject({ access_token: ACCESS, refresh_token: "app-refresh-1" });
});

test("when the login server offers a choice after the password, the email code is selected", async () => {
  const choice = {
    stateHandle: "handle-c", authenticatorEnrollments: { value: [{ id: "phone-1", type: "phone" }, { id: "mail-1", type: "email" }] },
    remediation: { value: [{ name: "select-authenticator-authenticate", value: [{ name: "authenticator", options: [
      { label: "Phone", value: { form: { value: [{ name: "id", value: "phone-1" }, { name: "methodType", options: [{ label: "SMS", value: "sms" }] }] } } },
      { label: "Email", value: { form: { value: [{ name: "id", value: "mail-1" }, { name: "methodType", value: "email" }] } } },
    ] }] }] },
  };
  const { service, calls } = setup((call) => (call.url === `${LOGIN}/idp/idx/challenge` ? { json: emailStep } : okta({ answer: () => ({ json: choice }) })(call)));
  const { url } = await service.login("immoscout");
  expect(await (await signIn(service, url)).text()).toContain("Enter the code from ImmoScout24");
  expect(calls.at(-1)?.body).toEqual({ authenticator: { id: "mail-1", methodType: "email" }, stateHandle: "handle-c" });
  const again = await service.setupPage(post(url, { restart: "1" }), tokenOf(url));
  expect(await again.text()).toContain('type="password"');
});

test("a bot check, a rate limit and an unknown step stop the sign-in with a plain reason", async () => {
  const cases: [Script, RegExp, number][] = [
    [{ open: { status: 403, text: "<html>captcha awswaf</html>" } }, /block or bot check/, 1],
    [{ open: { status: 429, json: { errorCode: "E0000047" } } }, /rate limiting/, 1],
    [{ open: { status: 302, headers: { Location: "immobilienscout24.de:/loginCallback?error=access_denied" } } }, /did not open as expected/, 1],
    [{ answer: () => ({ json: { stateHandle: "h", remediation: { value: [{ name: "select-authenticator-enroll", value: [] }] } } }) }, /cannot do \(select-authenticator-enroll\)\. Use the cookie upload/, 4],
    [{ answer: () => ({ status: 403, json: { messages: { value: [{ i18n: { key: "errors.E0000119" }, class: "ERROR" }] } } }) }, /locked this account/, 4],
  ];
  for (const [script, message, requests] of cases) {
    const { service, storage, calls } = setup(okta(script));
    const { url } = await service.login("immoscout");
    const answer = await signIn(service, url);
    const html = await answer.text();
    expect(answer.status).toBe(400);
    expect(html.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))).toMatch(message);
    expect(html).not.toContain(PASSWORD);
    expect(answer.headers.has(AUTH_FAILED_HEADER)).toBe(false);
    expect(calls).toHaveLength(requests);
    expect(storage.data.has("vault:immoscout")).toBe(false);
  }
});

test("a network failure during the sign-in reports no detail and stores nothing", async () => {
  const { service, storage } = setup(() => new Error(`connect failed for ${PASSWORD}`));
  const { url } = await service.login("immoscout");
  const html = await (await signIn(service, url)).text();
  expect(html).toContain("Network failure");
  expect(html).not.toContain(PASSWORD);
  expect(storage.data.has("vault:immoscout")).toBe(false);
});

test("the email sign-in and the cookie upload are stored together, whichever comes first", async () => {
  const cookies = [{ name: "SSO", value: "web-secret", domain: ".immobilienscout24.de", path: "/" }];
  const upload = (url: string): Request => {
    const body = new FormData();
    body.set("method", "cookies");
    body.set("cookies_file", new File([JSON.stringify(cookies)], "cookies.json", { type: "application/json" }));
    return new Request(url, { method: "POST", body });
  };
  for (const order of [["cookies", "email"], ["email", "cookies"]]) {
    const { service, storage } = setup(okta());
    for (const step of order) {
      const { url } = await service.login("immoscout");
      const answer = step === "email" ? await signIn(service, url) : await service.setupPage(upload(url), tokenOf(url));
      expect(await answer.text()).toContain("Connected");
      if (step === order[0] && step === "cookies") {
        expect((await service.status() as any).sites.immoscout).toMatchObject({
          messaging: "read and reply; first contact needs the app sign-in", first_contact: false, renewal: "website_cookies", sign_in: ["website_session"],
        });
      }
    }
    expect(await stored(storage)).toMatchObject({ cookies: "SSO=web-secret", sso_cookies: "SSO=web-secret", access_token: ACCESS, refresh_token: "app-refresh-1" });
    expect((await service.status() as any).sites.immoscout).toMatchObject({
      messaging: "read and send", first_contact: true, renewal: "app_token+website_cookies", sign_in: ["app_sign_in", "website_session"],
    });
  }
});

test("the route probe uses only the fixed fake address and reports steps without values", async () => {
  const { fetcher, calls } = scriptedFetch(okta());
  const report = await is24SignInProbe({ fetcher, now: () => NOW });
  expect(report.outcome).toBe("authentication_failed");
  expect(report.steps.map((step) => [step.step, step.status])).toEqual([["authorize", 200], ["introspect", 200], ["identify", 200], ["password", 401]]);
  expect(report.steps[3]).toMatchObject({ authenticator: "password", messages: ["errors.E0000004"], challenge: false });
  expect(calls[2].body.identifier).toBe("nobody@example.invalid");
  expect(JSON.stringify(report)).not.toMatch(new RegExp(`${IS24_PROBE_PASSWORD}|handle-|state-token`));
});

const appInbox = [{
  id: "conv-1", lastMessageTime: "2026-12-04T10:00:00.000Z", unreadMessagesCount: 2,
  participants: [
    { publicId: "p-realtor", userId: "900", type: "REALTOR", firstName: "Erika", lastName: "Beispiel", company: "Beispiel Immobilien" },
    { publicId: "p-me", userId: "100", type: "SEEKER", firstName: "Me", lastName: "Self" },
  ],
  reference: { type: "EXPOSE", title: "Helle Wohnung", externalId: "170000001" },
  lastMessage: { id: "m2", text: "Gern am Montag", senderId: "p-realtor" },
}, { id: "conv-2", participants: [], reference: { externalId: "x" }, unreadMessagesCount: 0 }];
const appThread = {
  conversationId: "conv-1", participants: appInbox[0].participants, reference: appInbox[0].reference, unreadMessagesCount: 0,
  messages: [
    { id: "m1", text: "Guten Tag", senderId: "p-me", creationDateTime: "2026-12-04T09:00:00.000Z", type: "TEXT", autoReply: false },
    { id: "m2", text: "Gern am Montag", senderId: "p-realtor", creationDateTime: "2026-12-04T10:00:00.000Z", type: "TEXT", autoReply: true },
  ],
};

async function withState(state: Record<string, unknown>, answers: (call: Call) => Answer) {
  const context = setup(answers);
  await context.storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", { cookies: "", sso_cookies: "", user_id: "", ...state }));
  return context;
}

const TOKENS = { access_token: "app-access", refresh_token: "app-refresh", expires_at: 1_900_000_000 };

test("with only the app token, the inbox and a thread are read from the mobile messenger API", async () => {
  const { service, calls } = await withState(TOKENS, (call) => (call.url.includes("/conversations/") ? { json: appThread } : { json: appInbox }));
  const inbox = await service.listConversations("immoscout", 1, 25);
  expect(inbox.unread_total).toBe(2);
  expect(inbox.conversations[0]).toMatchObject({
    site: "immoscout", id: "conv-1", ad_id: "170000001", ad_url: "https://www.immobilienscout24.de/expose/170000001", title: "Helle Wohnung",
    counterpart: "Erika Beispiel", last_message: "Gern am Montag", last_message_at: "2026-12-04T10:00:00.000Z", unread: true, unread_count: 2,
  });
  expect(inbox.conversations[1]).toMatchObject({ id: "conv-2", ad_id: null, unread: false });
  const thread = await service.getConversation("immoscout", "conv-1");
  expect(thread.messages.map((m) => [m.from_me, m.sender, m.text, m.kind])).toEqual([
    [true, "me", "Guten Tag", "TEXT"], [false, "Erika Beispiel", "Gern am Montag", "TEXT auto_reply"],
  ]);
  expect(calls.map((c) => c.url)).toEqual([`${MOBILE}/seeker/conversations?limit=25`, `${MOBILE}/seeker/conversations/conv-1`]);
  expect(calls.every((c) => c.headers.Authorization === "Bearer app-access" && c.headers.Cookie === undefined)).toBe(true);
});

test("when the uploaded cookies have ended, reading and replying fall back to the app token", async () => {
  const { service, calls } = await withState({ ...TOKENS, cookies: "SSO=old" }, (call) => {
    if (call.url.startsWith(WEB)) return { status: 401, json: {} };
    return call.method === "POST" ? { status: 201, json: { id: "m3" } } : { json: appInbox };
  });
  expect((await service.listConversations("immoscout", 1, 5)).conversations[0].id).toBe("conv-1");
  await service.reply("immoscout", "conv-1", "Danke", true);
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    `GET ${WEB}?limit=5`, `GET ${MOBILE}/seeker/conversations?limit=5`,
    `GET ${WEB}?limit=1`, `POST ${MOBILE}/seeker/conversations/conv-1/messages?type=CONVERSATION`,
  ]);
  expect(await service.keepAlive()).toEqual({ immoscout: "alive" });
});

test("the keepalive refreshes an expired app token, and reports ended once the refresh token is refused", async () => {
  const fresh = fakeJwt({ exp: 1_800_007_200 });
  const alive = await withState({ ...TOKENS, expires_at: 1_799_999_000 }, (call) =>
    (call.url.endsWith("/v1/token") ? { json: { access_token: fresh, refresh_token: "app-refresh-2", expires_in: 3600 } } : { json: [] }));
  expect(await alive.service.keepAlive()).toEqual({ immoscout: "alive" });
  expect(new URLSearchParams(alive.calls[0].body as string).get("grant_type")).toBe("refresh_token");
  expect(alive.calls[1].headers.Authorization).toBe(`Bearer ${fresh}`);
  expect(await stored(alive.storage)).toMatchObject({ access_token: fresh, refresh_token: "app-refresh-2", expires_at: 1_800_003_600 });

  const ended = await withState({ ...TOKENS, expires_at: 1_799_999_000 }, () => ({ status: 400, json: { error: "invalid_grant" } }));
  expect(await ended.service.keepAlive()).toEqual({ immoscout: "ended" });
  await expect(ended.service.listConversations("immoscout", 1, 5)).rejects.toThrow(/app sign-in has expired.*email and password sign-in/);
});
