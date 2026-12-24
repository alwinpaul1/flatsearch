import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { AccountService } from "../src/accounts";
import { unseal } from "../src/vault";
import { d1LinkIndex } from "../src/linkIndex";
import { fakeD1 } from "./helpers/d1";
import { memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("agents/mcp/server", () => ({ createMcpHandler: () => async () => new Response("{}") }));

const { handle } = await import("../src/index");
const { ACCESS_SECONDS, CODE_SECONDS, FINISH_SECONDS, REFRESH_GRACE_SECONDS, REFRESH_SECONDS, agentPrompt, joinData, joinExpiry, joinPage, labelFromName } = await import("../src/oauth");
const { FailedAuthThrottle, FAILURES_PER_WINDOW } = await import("../src/throttle");

const HOST = "flats.example";
const BASE = `https://${HOST}`;
const REDIRECT = "http://localhost:53124/callback";
const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const newInvite = () => `fsi_${randomBytes(15).toString("base64url")}`;
const newKey = () => `fsk_${randomBytes(32).toString("base64url")}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const SECRET = "k".repeat(40);
const cookie = (name: string, value: string, domain: string) => ({ name, value, domain, path: "/" });
const WG_COOKIES = [
  cookie("X-Access-Token", "acc", ".wg-gesucht.de"), cookie("X-Refresh-Token", "ref", ".wg-gesucht.de"),
  cookie("X-Dev-Ref-No", "dev", ".wg-gesucht.de"), cookie("X-User-Id", "4242", "www.wg-gesucht.de"),
];

interface InviteOptions { maxUses?: number | null; expires?: number | null; revoked?: number | null; label?: string | null }

function setup(path?: string, secret: string | undefined = undefined) {
  const store = fakeD1(path);
  const forwarded: Request[] = [];
  const names: string[] = [];
  const index = d1LinkIndex(store.db);
  const storages = new Map<string, ReturnType<typeof memoryStorage>>();
  const storageOf = (label: string) => storages.get(label) ?? (storages.set(label, memoryStorage()), storages.get(label) as ReturnType<typeof memoryStorage>);
  const service = (label: string) => new AccountService({
    storage: storageOf(label), index, label, secret, baseUrl: BASE, fetcher: scriptedFetch(() => ({ status: 500 })).fetcher,
  });
  const env = {
    DB: store.db, ALLOWED_HOSTS: HOST, DIAGNOSTIC_KEYS: "alwin",
    SESSIONS: {
      idFromName: (name: string) => name,
      get: (label: string) => ({
        onboarding: (owner: string) => service(owner).onboarding(),
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          if (path.startsWith("/account/")) return service(label).setupPage(request, path.slice("/account/".length));
          names.push(label);
          forwarded.push(request);
          return Response.json({ ok: true });
        },
      }),
    },
  } as any;
  const throttle = new FailedAuthThrottle();
  const addKey = (label: string, revokedAt: string | null = null) => {
    const key = newKey();
    const salt = randomBytes(16).toString("hex");
    const hash = createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex");
    store.raw.prepare("INSERT INTO api_keys (label, salt, sha256, created, revoked) VALUES (?, ?, ?, ?, ?)").run(label, salt, hash, "2026-01-01T00:00:00Z", revokedAt);
    return key;
  };
  const addInvite = (options: InviteOptions = {}) => {
    const code = newInvite();
    store.raw.prepare("INSERT INTO invites (sha256, label, max_uses, created, expires, revoked) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha(code), options.label ?? null, options.maxUses === undefined ? 1 : options.maxUses, nowSeconds(), options.expires ?? null, options.revoked ?? null);
    return code;
  };
  const send = (path: string, init: RequestInit = {}, ip = "203.0.113.7") => handle(new Request(`${BASE}${path}`, {
    ...init, headers: { "CF-Connecting-IP": ip, ...(init.headers as Record<string, string> | undefined) },
  }), env, throttle);
  const register = async (redirectUris: string[] = [REDIRECT], name = "Claude Code") => {
    const response = await send("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: redirectUris, client_name: name, token_endpoint_auth_method: "none" }) });
    return { response, body: await response.clone().json() as any };
  };
  const pkce = () => {
    const verifier = randomBytes(40).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };
  const query = (clientId: string, challenge: string, extra: Record<string, string> = {}) => new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "st-1", code_challenge: challenge, code_challenge_method: "S256",
    resource: `${BASE}/mcp`, ...extra,
  });
  const submit = (fields: URLSearchParams, name: string, invite: string, headers: Record<string, string> = {}, ip?: string) => {
    const body = new URLSearchParams(fields);
    body.delete("resource");
    body.set("name", name);
    body.set("invite_code", invite);
    return send("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", ...headers }, body: body.toString() }, ip);
  };
  const tokenCall = (fields: Record<string, string>) => send("/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  const upload = (path: string, items: unknown) => {
    const body = new FormData();
    body.set("cookies_file", new File([JSON.stringify(items)], "cookies.json", { type: "application/json" }));
    return send(path, { method: "POST", headers: { Origin: "null" }, body });
  };
  const skip = (path: string) => {
    const body = new FormData();
    body.set("cookies_file", new File([], ""));
    body.set("skip", "1");
    return send(path, { method: "POST", headers: { Origin: "null" }, body });
  };
  const follow = async (answer: Response, each: (path: string) => Promise<Response> = skip): Promise<Response> => {
    let current = answer;
    for (let hops = 0; hops < 6; hops++) {
      const location = current.headers.get("Location");
      if (current.status !== 303 || !location?.startsWith("/")) return current;
      current = location.startsWith("/account/") ? await each(location) : await send(location);
    }
    return current;
  };
  const signIn = async (name: string, invite: string) => {
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const answer = await follow(await submit(query(client.client_id, challenge), name, invite));
    const location = answer.headers.get("Location");
    if (answer.status !== 303 || !location) return { answer, client, verifier, tokens: null as any };
    const code = new URL(location).searchParams.get("code") as string;
    const exchanged = await tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: `${BASE}/mcp` });
    return { answer, client, verifier, code, tokens: await exchanged.json() as any };
  };
  const mcp = (bearer?: string, ip?: string) => send("/mcp", {
    method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
  }, ip);
  const signedIn = async (answer: Response) => {
    const html = await answer.text();
    return {
      html,
      finish: /<meta http-equiv="refresh" content="10;url=(\/authorize\/finish\/[A-Za-z0-9_-]{43})">/.exec(html)?.[1] as string,
      connect: /<a class="solid" href="(\/account\/[A-Za-z0-9_-]{43})" target="_blank" rel="noopener">/.exec(html)?.[1] as string,
    };
  };
  const labels = () => store.raw.prepare("SELECT label FROM api_keys ORDER BY id").all().map((row: any) => row.label);
  const uses = (code: string) => (store.raw.prepare("SELECT uses FROM invites WHERE sha256 = ?").get(sha(code)) as any).uses;
  return { store, env, throttle, forwarded, names, storageOf, addKey, addInvite, send, register, pkce, query, submit, upload, skip, follow, tokenCall, signIn, signedIn, mcp, labels, uses };
}

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
  }
});
afterEach(() => {
  vi.useRealTimers();
});

test("an unauthenticated call is pointed at the metadata, and the metadata describes the flow", async () => {
  const s = setup();
  const denied = await s.mcp();
  expect(denied.status).toBe(401);
  const challenge = denied.headers.get("WWW-Authenticate") as string;
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] as string;
  expect(metadataUrl).toBe(`${BASE}/.well-known/oauth-protected-resource/mcp`);
  for (const path of [new URL(metadataUrl).pathname, "/.well-known/oauth-protected-resource"]) {
    const response = await s.send(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
  }
  const server = await (await s.send("/.well-known/oauth-authorization-server")).json() as any;
  expect(server).toMatchObject({
    issuer: BASE, authorization_endpoint: `${BASE}/authorize`, token_endpoint: `${BASE}/token`, registration_endpoint: `${BASE}/register`,
    response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
    grant_types_supported: ["authorization_code", "refresh_token"], authorization_response_iss_parameter_supported: true,
  });
  expect((await s.send("/.well-known/oauth-authorization-server", { method: "POST" })).status).toBe(405);
  expect((await s.send("/.well-known/openid-configuration")).status).toBe(404);
  expect((await s.send("/token", { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "" })).status).toBe(403);
});

test("registration issues a public client and refuses unsafe redirect URIs", async () => {
  const s = setup();
  const { response, body } = await s.register([REDIRECT, "https://claude.ai/api/mcp/auth_callback", "cursor://anysphere.cursor-mcp/oauth/callback"]);
  expect(response.status).toBe(201);
  expect(body.client_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(body.token_endpoint_auth_method).toBe("none");
  expect(body.client_secret).toBeUndefined();
  const bad = [
    [], ["http://evil.example/cb"], ["javascript:alert(1)"], ["data:text/html,x"], ["https://ok.example/cb#frag"], ["https://user:pw@ok.example/cb"],
    ["not a url"], [`https://ok.example/${"x".repeat(600)}`], Array(6).fill("https://ok.example/cb"), [42],
  ];
  for (const uris of bad) {
    const refused = await s.register(uris as string[]);
    expect(refused.response.status).toBe(400);
    expect(refused.body).toEqual({ error: "invalid_redirect_uri" });
  }
  expect((await s.send("/register", { method: "POST", body: "{" })).status).toBe(400);
  expect((await s.send("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "x".repeat(20000) }) })).status).toBe(413);
  expect((await s.send("/register")).status).toBe(405);
});

test("the shared rate limiter bounds registrations per address", async () => {
  const s = setup();
  const keys: string[] = [];
  s.env.AUTH_FAILURES = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: keys.length < 2 }) };
  expect((await s.register()).response.status).toBe(201);
  expect((await s.register()).response.status).toBe(429);
  expect(keys).toEqual(["register:203.0.113.7", "register:203.0.113.7"]);
});

test("the sign-in page is strict: hash CSP, no script, no external asset, both colour schemes, and only the client's redirect as a form target", async () => {
  const s = setup();
  const { body: client } = await s.register([REDIRECT], "<script>alert(1)</script>");
  const response = await s.send(`/authorize?${s.query(client.client_id, s.pkce().challenge)}`);
  expect(response.status).toBe(200);
  const html = await response.text();
  const csp = response.headers.get("Content-Security-Policy") as string;
  expect(csp).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; font-src 'self'; form-action 'self' http:\/\/localhost:53124; base-uri 'none'; frame-ancestors 'none'$/);
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(html).not.toMatch(/<script|<img|<link|\ssrc=|type="password"/i);
  expect(html).toContain("&lt;script&gt;alert(1)");
  expect(html).toContain("prefers-color-scheme:dark");
  expect(html).toContain('name="invite_code"');
  expect(html).toContain('name="name"');
  expect(html).toContain('name="code_challenge"');
});

test("a broken authorization request gets an error page and is never redirected", async () => {
  const s = setup();
  const { body: client } = await s.register();
  const { challenge } = s.pkce();
  const broken: URLSearchParams[] = [
    s.query("x".repeat(43), challenge),
    s.query(client.client_id, challenge, { redirect_uri: "https://evil.example/cb" }),
    s.query(client.client_id, challenge, { redirect_uri: "http://localhost:53124/other" }),
    s.query(client.client_id, challenge, { response_type: "token" }),
    s.query(client.client_id, challenge, { code_challenge_method: "plain" }),
    s.query(client.client_id, "short"),
    s.query(client.client_id, challenge, { resource: "https://other.example/mcp" }),
  ];
  for (const params of broken) {
    const response = await s.send(`/authorize?${params}`);
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
    expect(await response.text()).toContain("This sign-in request is not valid");
  }
  const otherPort = await s.send(`/authorize?${s.query(client.client_id, challenge, { redirect_uri: "http://localhost:61000/callback" })}`);
  expect(otherPort.status).toBe(200);
  expect(otherPort.headers.get("Content-Security-Policy")).toContain("form-action 'self' http://localhost:61000;");
  expect((await s.send(`/authorize?${s.query(client.client_id, challenge)}`, { method: "DELETE" })).status).toBe(405);
});

test("a valid invite creates a label, and the token reaches that label's own session", async () => {
  const s = setup();
  const ownerKey = s.addKey("alwin");
  const invite = s.addInvite();
  const { answer, tokens } = await s.signIn("Jörg Müller", invite);
  expect(answer.status).toBe(303);
  const back = new URL(answer.headers.get("Location") as string);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("st-1");
  expect(back.searchParams.get("iss")).toBe(BASE);
  expect(tokens.token_type).toBe("Bearer");
  expect(tokens.expires_in).toBe(ACCESS_SECONDS);
  expect(tokens.access_token).toMatch(/^fso_[A-Za-z0-9_-]{43}$/);
  expect(tokens.refresh_token).toMatch(/^fsr_[A-Za-z0-9_-]{43}$/);
  expect(s.labels()).toEqual(["alwin", "jorg-muller"]);
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  expect((await s.mcp(ownerKey)).status).toBe(200);
  expect(s.names).toEqual(["jorg-muller", "alwin"]);
  expect(s.forwarded[0].headers.get("X-Flatsearch-Owner")).toBe("jorg-muller");
  expect(JSON.stringify([...s.forwarded[0].headers])).not.toContain(tokens.access_token);
  expect((await s.mcp(tokens.refresh_token)).status).toBe(401);
  const stored = JSON.stringify(s.store.raw.prepare("SELECT * FROM oauth_tokens").all()) + JSON.stringify(s.store.raw.prepare("SELECT * FROM invites").all());
  for (const secret of [tokens.access_token, tokens.refresh_token, invite]) expect(stored).not.toContain(secret);
  const text = logged.join("\n");
  expect(text).toContain("signin key=jorg-muller");
  for (const secret of [tokens.access_token, tokens.refresh_token, invite, ownerKey]) expect(text).not.toContain(secret);
});

test("fsk_ keys keep working unchanged and are still checked without the OAuth tables", async () => {
  const s = setup();
  const key = s.addKey("alwin");
  expect((await s.mcp(key)).status).toBe(200);
  expect(s.names).toEqual(["alwin"]);
  const wrong = await s.mcp(newKey());
  expect(wrong.status).toBe(401);
  expect(wrong.headers.get("WWW-Authenticate")).not.toContain("invalid_token");
  const stale = await s.mcp(`fso_${randomBytes(32).toString("base64url")}`);
  expect(stale.status).toBe(401);
  expect(stale.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
});

test("invalid, malformed, expired, used-up and revoked invites are all refused and create nothing", async () => {
  const s = setup();
  const cases: Record<string, string> = {
    unknown: newInvite(),
    malformed: "fsi_short",
    empty: "",
    expired: s.addInvite({ expires: nowSeconds() - 1 }),
    exhausted: s.addInvite({ maxUses: 0 }),
    revoked: s.addInvite({ revoked: nowSeconds() - 10 }),
  };
  for (const [kind, code] of Object.entries(cases)) {
    const { answer } = await s.signIn(`friend-${kind}`, code);
    expect(answer.status, kind).toBe(403);
    expect(answer.headers.get("Location")).toBeNull();
    expect(await answer.text()).toContain("This invite code is not valid, has expired or was already used.");
  }
  expect(s.labels()).toEqual([]);
  expect(s.store.raw.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get()).toEqual({ n: 0 });
});

test("an invite expires at its time, and a single-use invite works once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup();
  const timed = s.addInvite({ maxUses: null, expires: nowSeconds() + 3600 });
  expect((await s.signIn("early", timed)).answer.status).toBe(303);
  vi.setSystemTime(Date.now() + 3601 * 1000);
  expect((await s.signIn("late", timed)).answer.status).toBe(403);
  const single = s.addInvite();
  expect((await s.signIn("first", single)).answer.status).toBe(303);
  expect((await s.signIn("second", single)).answer.status).toBe(403);
  expect(s.labels()).toEqual(["early", "first"]);
});

test("a reusable invite gives each person a separate label and stops at its limit", async () => {
  const s = setup();
  const invite = s.addInvite({ maxUses: 2 });
  const anna = await s.signIn("Anna", invite);
  const ben = await s.signIn("Ben", invite);
  expect((await s.signIn("Cara", invite)).answer.status).toBe(403);
  await s.mcp(anna.tokens.access_token);
  await s.mcp(ben.tokens.access_token);
  expect(s.names).toEqual(["anna", "ben"]);
  expect(s.store.raw.prepare("SELECT label, invite_id FROM api_keys ORDER BY id").all()).toEqual([{ label: "anna", invite_id: 1 }, { label: "ben", invite_id: 1 }]);
});

test("a taken, revoked, reserved or empty name is refused and the invite use is given back", async () => {
  const s = setup();
  s.addKey("taken");
  s.addKey("former", "2026-02-01T00:00:00Z");
  const invite = s.addInvite();
  for (const [name, status] of [["Taken", 409], ["  TÄKEN ", 409], ["täken!", 409], ["former", 409], ["Förmer", 409], ["ALWIN", 409], ["!!!", 400]] as const) {
    const { answer } = await s.signIn(name, invite);
    expect(answer.status, name).toBe(status);
    expect(s.uses(invite)).toBe(0);
  }
  expect((await s.signIn("fresh", invite)).answer.status).toBe(303);
  expect(s.uses(invite)).toBe(1);
  expect(s.labels()).toEqual(["taken", "former", "fresh"]);
  expect(labelFromName("  Jörg & Co.  ")).toBe("jorg-co");
  expect(labelFromName("x".repeat(80))).toBe("x".repeat(32));
  expect(labelFromName("___")).toBeNull();
});

test("failed sign-ins feed the failed-auth throttle", async () => {
  const s = setup();
  const invite = s.addInvite();
  const { body: client } = await s.register();
  const fields = s.query(client.client_id, s.pkce().challenge);
  for (let n = 0; n < FAILURES_PER_WINDOW; n++) expect((await s.submit(fields, "eve", newInvite())).status).toBe(403);
  const blocked = await s.submit(fields, "eve", invite);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect((await s.mcp(s.addKey("alwin"))).status).toBe(429);
  expect(s.uses(invite)).toBe(0);
  expect((await s.follow(await s.submit(fields, "eve", invite, {}, "198.51.100.9"))).headers.get("Location")).toContain(REDIRECT);
  expect(logged.filter((line) => line.includes("blocked"))).toHaveLength(1);
});

test("a form posted from another site is refused before the invite is read", async () => {
  const s = setup();
  const invite = s.addInvite();
  const { body: client } = await s.register();
  const fields = s.query(client.client_id, s.pkce().challenge);
  expect((await s.submit(fields, "eve", invite, { Origin: "https://evil.example" })).status).toBe(403);
  expect((await s.submit(fields, "eve", invite, { "Content-Type": "text/plain" })).status).toBe(415);
  expect(s.uses(invite)).toBe(0);
  expect((await s.submit(fields, "eve", invite, { Origin: BASE })).status).toBe(303);
});

test("the code is bound to PKCE, the client and its lifetime, and works once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup();
  const invite = s.addInvite({ maxUses: null });
  const start = async (name: string) => {
    const { body: client } = await s.register();
    const { verifier, challenge } = s.pkce();
    const answer = await s.follow(await s.submit(s.query(client.client_id, challenge), name, invite));
    return { client, verifier, code: new URL(answer.headers.get("Location") as string).searchParams.get("code") as string };
  };
  const exchange = (code: string, verifier: string, clientId: string, extra: Record<string, string> = {}) =>
    s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, ...extra });
  const refusedAs = async (response: Response) => {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_grant" });
  };

  const a = await start("a");
  await refusedAs(await exchange(a.code, s.pkce().verifier, a.client.client_id));
  await refusedAs(await exchange(a.code, a.verifier, a.client.client_id));

  const b = await start("b");
  const other = (await s.register()).body.client_id;
  await refusedAs(await exchange(b.code, b.verifier, other));

  const c = await start("c");
  await refusedAs(await exchange(c.code, c.verifier, c.client.client_id, { redirect_uri: "http://localhost:53124/elsewhere" }));

  const d = await start("d");
  vi.setSystemTime(Date.now() + (CODE_SECONDS + 1) * 1000);
  await refusedAs(await exchange(d.code, d.verifier, d.client.client_id));

  const e = await start("e");
  const wrongTarget = await exchange(e.code, e.verifier, e.client.client_id, { resource: "https://other.example/mcp" });
  expect(await wrongTarget.json()).toEqual({ error: "invalid_target" });
  const good = await exchange(e.code, e.verifier, e.client.client_id);
  expect(good.status).toBe(200);
  expect(good.headers.get("Cache-Control")).toBe("no-store");
  await refusedAs(await exchange(e.code, e.verifier, e.client.client_id));

  expect((await s.tokenCall({ grant_type: "password" })).status).toBe(400);
  expect((await s.send("/token")).status).toBe(405);
});

test("access tokens expire, refresh rotates, and a replaced refresh token only lasts through the grace period", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup();
  const { tokens, client } = await s.signIn("anna", s.addInvite());
  const refresh = (token: string, clientId = client.client_id) => s.tokenCall({ grant_type: "refresh_token", refresh_token: token, client_id: clientId });
  vi.setSystemTime(Date.now() + (ACCESS_SECONDS + 1) * 1000);
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  expect((await refresh(tokens.refresh_token, (await s.register()).body.client_id)).status).toBe(400);
  const second = await (await refresh(tokens.refresh_token)).json() as any;
  expect(second.access_token).not.toBe(tokens.access_token);
  expect(second.refresh_token).not.toBe(tokens.refresh_token);
  expect((await s.mcp(second.access_token)).status).toBe(200);
  expect(s.names).toEqual(["anna"]);
  expect((await refresh(tokens.refresh_token)).status).toBe(200);
  vi.setSystemTime(Date.now() + (REFRESH_GRACE_SECONDS + 1) * 1000);
  expect((await refresh(tokens.refresh_token)).status).toBe(400);
  expect((await refresh(second.refresh_token)).status).toBe(200);
  vi.setSystemTime(Date.now() + (REFRESH_SECONDS + 1) * 1000);
  expect((await refresh(second.refresh_token)).status).toBe(400);
  expect((await refresh(tokens.access_token)).status).toBe(400);
});

test("revoking a label ends its access and refresh tokens, and a later key with the same label does not revive them", async () => {
  const s = setup();
  const { tokens, client } = await s.signIn("anna", s.addInvite());
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  s.store.raw.prepare("UPDATE api_keys SET revoked = '2026-12-01T00:00:00Z' WHERE label = 'anna'").run();
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  expect((await s.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })).status).toBe(400);
  const replacement = s.addKey("anna");
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  expect((await s.mcp(replacement)).status).toBe(200);
});

test("a code issued before the label was revoked cannot be exchanged", async () => {
  const s = setup();
  const { body: client } = await s.register();
  const { verifier, challenge } = s.pkce();
  const answer = await s.follow(await s.submit(s.query(client.client_id, challenge), "anna", s.addInvite()));
  const code = new URL(answer.headers.get("Location") as string).searchParams.get("code") as string;
  s.store.raw.prepare("UPDATE api_keys SET revoked = '2026-12-01T00:00:00Z' WHERE label = 'anna'").run();
  expect((await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id })).status).toBe(400);
});

test("a label-bound invite signs in to the existing label, and never to a diagnostic label", async () => {
  const s = setup();
  s.addKey("alwin");
  s.addKey("anna");
  const again = await s.signIn("whatever", s.addInvite({ label: "anna" }));
  expect(again.answer.status).toBe(303);
  await s.mcp(again.tokens.access_token);
  expect(s.names).toEqual(["anna"]);
  expect(s.labels()).toEqual(["alwin", "anna"]);
  const owner = s.addInvite({ label: "alwin" });
  expect((await s.signIn("x", owner)).answer.status).toBe(403);
  expect(s.uses(owner)).toBe(0);
  const missing = s.addInvite({ label: "nobody" });
  expect((await s.signIn("x", missing)).answer.status).toBe(403);
});

test("an OAuth token never authenticates a label listed in DIAGNOSTIC_KEYS", async () => {
  const s = setup();
  const { tokens } = await s.signIn("anna", s.addInvite());
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  s.env.DIAGNOSTIC_KEYS = "alwin, anna";
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  expect(s.forwarded).toHaveLength(1);
});

test("clients that never signed anyone in are pruned, clients with tokens stay", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup();
  const { client } = await s.signIn("anna", s.addInvite());
  const idle = (await s.register()).body.client_id;
  vi.setSystemTime(Date.now() + 31 * 86400 * 1000);
  const fresh = (await s.register()).body.client_id;
  const ids = s.store.raw.prepare("SELECT client_id FROM oauth_clients").all().map((row: any) => row.client_id);
  expect(ids).toContain(client.client_id);
  expect(ids).toContain(fresh);
  expect(ids).not.toContain(idle);
});

test("the admin script creates, lists and revokes invites the Worker accepts, and revoking a label drops its tokens", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "flatsearch-keys-")), "db.sqlite");
  const s = setup(file);
  const run = (...args: string[]) => execFileSync(process.execPath, [join(HERE, "..", "scripts", "keys.mjs"), ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER: join(HERE, "helpers", "fake-wrangler.mjs"), FAKE_D1_FILE: file },
  }).trim();
  const single = run("invite", "create");
  const shared = run("invite", "create", "--uses", "0", "--expires", "0");
  expect(single).toMatch(/^fsi_[A-Za-z0-9_-]{20}$/);
  expect(s.store.raw.prepare("SELECT max_uses, expires IS NULL AS forever FROM invites ORDER BY id").all()).toEqual([{ max_uses: 1, forever: 0 }, { max_uses: null, forever: 1 }]);
  expect(JSON.stringify(s.store.raw.prepare("SELECT * FROM invites").all())).not.toContain(single.slice(4));
  const anna = await s.signIn("anna", single);
  expect(anna.answer.status).toBe(303);
  expect((await s.signIn("ben", shared)).answer.status).toBe(303);
  const listed = run("invite", "list").split("\n");
  expect(listed[0]).toContain("used up");
  expect(listed[1]).toContain("active");
  expect(run("list")).toMatch(/anna\t.*\tactive\tinvite #1/);
  expect(run("invite", "revoke", "2")).toBe("revoked invite #2");
  expect((await s.signIn("cara", shared)).answer.status).toBe(403);
  expect(() => run("invite", "create", "--label", "nobody")).toThrow();
  const bound = run("invite", "create", "--label", "anna");
  expect((await s.signIn("ignored", bound)).answer.status).toBe(303);
  expect(run("revoke", "anna")).toBe("revoked anna");
  expect((await s.mcp(anna.tokens.access_token)).status).toBe(401);
  expect(s.store.raw.prepare("SELECT COUNT(*) AS n FROM oauth_tokens t JOIN api_keys k ON k.id = t.key_id WHERE k.label = 'anna'").get()).toEqual({ n: 0 });
  const key = run("add", "dora");
  expect((await s.mcp(key)).status).toBe(200);
  expect(() => run("add", "anna")).toThrow();
  expect(() => run("add", "erin", "--rotate")).toThrow();
  const rotated = run("add", "anna", "--rotate");
  expect((await s.mcp(rotated)).status).toBe(200);
  expect(s.store.raw.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE label = 'anna'").get()).toEqual({ n: 2 });
}, 60_000);

test("with account storage configured, the client gets its code at once and the site steps run beside it for the new label", async () => {
  const s = setup(undefined, SECRET);
  const { body: client } = await s.register();
  const { verifier, challenge } = s.pkce();
  const accepted = await s.submit(s.query(client.client_id, challenge), "Anna", s.addInvite());
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get("Location")).toBeNull();
  expect(accepted.headers.get("Content-Security-Policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'$/);
  expect(accepted.headers.get("Cache-Control")).toBe("no-store");
  const { html, finish: finishPath, connect: first } = await s.signedIn(accepted);
  expect(finishPath).toMatch(/^\/authorize\/finish\/[A-Za-z0-9_-]{43}$/);
  expect(first).toMatch(/^\/account\/[A-Za-z0-9_-]{43}$/);
  expect(html).toContain("signed in as <b>anna</b>");
  expect(html).toContain("goes back to Claude Code");
  expect(html).not.toMatch(/<script|<img|<link|<form|\ssrc=/i);

  const done = await s.send(finishPath);
  expect(done.status).toBe(303);
  const back = new URL(done.headers.get("Location") as string);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("st-1");
  expect((await s.send(finishPath)).status).toBe(400);
  const tokens = await (await s.tokenCall({ grant_type: "authorization_code", code: back.searchParams.get("code") as string, code_verifier: verifier, client_id: client.client_id })).json() as any;
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  expect(s.names).toEqual(["anna"]);
  expect([...s.storageOf("anna").data.keys()].filter((key) => key.startsWith("pending:"))).toHaveLength(3);

  const kaPage = await s.send(first);
  const kaHtml = await kaPage.text();
  expect(kaPage.status).toBe(200);
  expect(kaPage.headers.get("Content-Security-Policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'$/);
  expect(kaHtml).toContain("Connect Kleinanzeigen");
  expect(kaHtml).toContain("Step 1 of 3");
  expect(kaHtml).toContain("https://chromewebstore.google.com/detail/editthiscookie-v3/ojfebgpkimhlhcblbalbfjblapadhbol");
  expect(kaHtml).toContain("Skip for now");
  expect(kaHtml).toContain("prefers-color-scheme:dark");
  expect(kaHtml).not.toMatch(/<script|<img|<link|\ssrc=|type="password"/i);

  const bad = await s.upload(first, [cookie("other", "x", ".kleinanzeigen.de")]);
  expect(bad.status).toBe(400);
  expect(await bad.text()).toContain("Skip for now");

  const skipped = await s.skip(first);
  expect(skipped.status).toBe(303);
  const second = skipped.headers.get("Location") as string;
  expect(second).toMatch(/^\/account\/[A-Za-z0-9_-]{43}$/);
  expect(second).not.toBe(first);
  expect((await s.send(first)).status).toBe(404);
  expect(await (await s.send(second)).text()).toContain("Step 2 of 3");

  const uploaded = await s.upload(second, WG_COOKIES);
  expect(uploaded.status).toBe(303);
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  const third = uploaded.headers.get("Location") as string;
  const is24Html = await (await s.send(third)).text();
  expect(is24Html).toContain("Connect ImmoScout24");
  expect(is24Html).toContain("Step 3 of 3");
  expect(is24Html).toContain('type="password"');
  expect(is24Html).toContain("Skip for now");
  expect(is24Html).not.toMatch(/<script|<img|<link|\ssrc=/i);
  const last = await s.skip(third);
  expect(last.status).toBe(303);
  expect(last.headers.get("Location")).toBe("/account/done");
  const allSet = await s.send("/account/done");
  expect(allSet.status).toBe(200);
  expect(allSet.headers.get("Location")).toBeNull();
  const allSetHtml = await allSet.text();
  expect(allSetHtml).toContain("All set");
  expect(allSetHtml).toContain("go back to your agent");
  expect(allSetHtml).not.toMatch(/<script|<a |<form|http-equiv/i);
  expect((await s.send("/account/done", { method: "POST", headers: { Origin: "null" }, body: new FormData() })).status).toBe(405);

  const vault = s.storageOf("anna").data;
  expect(vault.has("vault:kleinanzeigen")).toBe(false);
  const state = await unseal<{ user_id: string }>(SECRET, "anna", "wggesucht", vault.get("vault:wggesucht") as string);
  expect(state.user_id).toBe("4242");
  await expect(unseal(SECRET, "ben", "wggesucht", vault.get("vault:wggesucht") as string)).rejects.toThrow();
  expect([...vault.keys()].filter((key) => key.startsWith("pending"))).toEqual([]);
});

test("the sign-in finishes without any site step, and account_login works afterwards", async () => {
  const s = setup(undefined, SECRET);
  const { body: client } = await s.register();
  const { verifier, challenge } = s.pkce();
  const { finish, connect } = await s.signedIn(await s.submit(s.query(client.client_id, challenge), "Ben", s.addInvite()));
  const back = new URL((await s.send(finish)).headers.get("Location") as string);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  const exchanged = await s.tokenCall({ grant_type: "authorization_code", code: back.searchParams.get("code") as string, code_verifier: verifier, client_id: client.client_id });
  expect(exchanged.status).toBe(200);
  const seen: string[] = [];
  const end = await s.follow(new Response(null, { status: 303, headers: { Location: connect } }), (path) => (seen.push(path), path === "/account/done" ? s.send(path) : s.skip(path)));
  expect(seen).toHaveLength(4);
  expect(seen[3]).toBe("/account/done");
  expect(end.status).toBe(200);
  expect([...s.storageOf("ben").data.keys()]).toEqual([]);
  const later = await new AccountService({ storage: s.storageOf("ben"), index: memoryIndex(), label: "ben", secret: SECRET, baseUrl: BASE }).login("wggesucht");
  expect(later.url).toMatch(/\/account\/[A-Za-z0-9_-]{43}$/);
  expect(later.expires_in_seconds).toBe(600);
});

test("a label-bound sign-in only offers the sites that are not connected yet, and none when all are connected", async () => {
  const s = setup(undefined, SECRET);
  s.addKey("anna");
  s.storageOf("anna").data.set("vault:kleinanzeigen", "sealed");
  s.storageOf("anna").data.set("vault:immoscout", "sealed");
  const { body: client } = await s.register();
  const { connect: only } = await s.signedIn(await s.submit(s.query(client.client_id, s.pkce().challenge), "x", s.addInvite({ label: "anna" })));
  const html = await (await s.send(only)).text();
  expect(html).toContain("Connect WG-Gesucht");
  expect(html).toContain("Step 1 of 1");
  expect((await s.skip(only)).headers.get("Location")).toBe("/account/done");
  s.storageOf("anna").data.set("vault:wggesucht", "sealed");
  const direct = await s.submit(s.query(client.client_id, s.pkce().challenge), "x", s.addInvite({ label: "anna" }));
  expect(direct.status).toBe(303);
  expect(direct.headers.get("Location")).toMatch(/^\/authorize\/finish\/[A-Za-z0-9_-]{43}$/);
});

test("the finish step expires and ends with the label", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup();
  const { body: client } = await s.register();
  const late = await s.submit(s.query(client.client_id, s.pkce().challenge), "late", s.addInvite());
  vi.setSystemTime(Date.now() + (FINISH_SECONDS + 1) * 1000);
  const expired = await s.send(late.headers.get("Location") as string);
  expect(expired.status).toBe(400);
  expect(expired.headers.get("Location")).toBeNull();
  const gone = await s.submit(s.query(client.client_id, s.pkce().challenge), "gone", s.addInvite());
  s.store.raw.prepare("UPDATE api_keys SET revoked = '2026-12-01T00:00:00Z' WHERE label = 'gone'").run();
  expect((await s.send(gone.headers.get("Location") as string)).status).toBe(400);
  expect((await s.send("/authorize/finish/short")).status).toBe(400);
});

test("hostile client, state and name values are escaped on the sign-in page", async () => {
  const s = setup();
  const hostile = `x"><img src=x onerror=alert(1)></b><script>alert(2)</script>'&`;
  const { body: client } = await s.register([REDIRECT], hostile);
  const response = await s.submit(s.query(client.client_id, s.pkce().challenge, { state: hostile }), hostile, "fsi_nope");
  expect(response.status).toBe(403);
  const html = await response.text();
  const escaped = "x&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&lt;/b&gt;&lt;script&gt;alert(2)&lt;/script&gt;&#39;&amp;";
  expect(html).toContain(`<p>for <b>${escaped}</b></p>`);
  const inert = html.replace(/="[^"]*"/g, '=""');
  expect(inert).not.toMatch(/<script|<img|<link|<[a-z][^<>]*\s(?:src|style|on[a-z]+)=/i);
  expect(inert.match(/<input/g)).toHaveLength(8);
  for (const field of [/name="state" value="([^"]*)"/, /id="name"[^>]* value="([^"]*)"/]) {
    const value = field.exec(html)?.[1] as string;
    expect(value).toContain("x&quot;>");
    expect(value.replace(/&quot;/g, '"').replace(/&amp;/g, "&")).toBe(hostile);
  }
  expect(response.headers.get("Content-Security-Policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; font-src 'self'; form-action 'self' http:\/\/localhost:53124; base-uri 'none'; frame-ancestors 'none'$/);
});

const inviteCookieOf = (response: Response) => (response.headers.get("Set-Cookie") ?? "").split(";")[0];

test("a join link shows how to add the server and stores the invite in a cookie without using it", async () => {
  const s = setup();
  const expires = nowSeconds() + 7 * 86400;
  const invite = s.addInvite({ expires });
  const response = await s.send(`/join/${invite}`);
  expect(response.status).toBe(200);
  const html = await response.text();
  const server = `${BASE}/mcp/i/${invite}`;
  const text = (value: string) => value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;");
  for (const command of [
    `claude mcp add --transport http flatsearch ${server}`, server, `codex mcp add flatsearch --url ${server}`, "codex mcp login flatsearch",
    agentPrompt(server), `npx -y mcp-remote ${server}`, invite,
  ]) expect(html, command).toContain(`<code data-copy-text>${text(command)}</code>`);
  for (const part of [
    `<link rel="stylesheet" href="/join/assets/join.css">`, `<script type="module" src="/join/assets/join.js"></script></body></html>`,
    "Add custom connector", "Expires in 7 days", `<time datetime="${new Date(expires * 1000).toISOString().slice(0, 10)}">`,
    "Only if the sign-in page asks", "Keep the address and code private",
  ]) expect(html, part).toContain(part);
  expect(html).not.toContain("join-data");
  expect(html).not.toMatch(/EditThisCookie|chromewebstore|<img|<style|\sstyle=|javascript:|\son[a-z]+=|https?:\/\/(?!flats\.example)/i);
  expect(html.match(/<script/g)).toHaveLength(1);
  expect(html.match(/<link/g)).toHaveLength(1);
  expect(response.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  expect(response.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Set-Cookie")).toBe(`__Secure-fs_invite=${invite}; Max-Age=3600; Path=/authorize; HttpOnly; Secure; SameSite=Lax`);
  expect(s.uses(invite)).toBe(0);
  expect(logged.join("\n")).not.toContain(invite);

  const soon = s.addInvite({ expires: nowSeconds() + 120 });
  const maxAge = Number(/Max-Age=(\d+)/.exec((await s.send(`/join/${soon}`)).headers.get("Set-Cookie") as string)?.[1]);
  expect(maxAge).toBeGreaterThan(100);
  expect(maxAge).toBeLessThanOrEqual(120);
  expect((await (await s.send(`/join/${s.addInvite({ maxUses: null })}`)).text())).not.toMatch(/Expires|<time/);
});

test("a hostile address in the join page cannot open a tag, and the expiry reads in whole days", async () => {
  const hostile = joinData("https://x.example/mcp/i/</script><script>alert(1)</script><!--&\u2028", "fsi_code", null, 0);
  const body = await (await joinPage(hostile)).text();
  expect(body.match(/<script/g)).toHaveLength(1);
  expect(body.match(/<\/script>/g)).toHaveLength(1);
  expect(body).not.toContain("<script>alert");
  expect(body).toContain("&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
  const noon = Date.UTC(2026, 11, 9, 12) / 1000;
  expect(joinExpiry(noon + 3600, noon)).toEqual({ iso: "2026-12-09", label: "Expires today", date: "9 December 2026" });
  expect(joinExpiry(noon + 86400, noon).label).toBe("Expires tomorrow");
  expect(joinExpiry(noon + 23 * 86400, noon)).toEqual({ iso: "2027-01-01", label: "Expires in 23 days", date: "1 January 2027" });
});

test("a join link that is malformed, unknown, used up, expired or revoked shows an error and sets no cookie", async () => {
  const s = setup();
  const used = s.addInvite();
  s.store.raw.prepare("UPDATE invites SET uses = 1 WHERE sha256 = ?").run(sha(used));
  const links = ["xyz", "", "fsi_short", "assets/missing.js", `${newInvite()}/more`, newInvite(), used, s.addInvite({ expires: nowSeconds() - 5 }), s.addInvite({ revoked: nowSeconds() })];
  for (const code of links) {
    const response = await s.send(`/join/${code}`);
    expect(response.status, code).toBe(404);
    expect(await response.text()).toContain("This invite link is not valid");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  }
  const posted = await s.send(`/join/${s.addInvite()}`, { method: "POST" });
  expect(posted.status).toBe(405);
  expect(posted.headers.get("Allow")).toBe("GET");
  expect(logged.join("\n")).not.toContain("fsi_");
});

test("repeated dead join links feed the failed-auth throttle, and a malformed one does not", async () => {
  const s = setup();
  const invite = s.addInvite();
  for (let n = 0; n < FAILURES_PER_WINDOW + 5; n++) expect((await s.send("/join/garbage")).status).toBe(404);
  expect((await s.send(`/join/${invite}`)).status).toBe(200);
  for (let n = 0; n < FAILURES_PER_WINDOW; n++) expect((await s.send(`/join/${newInvite()}`)).status).toBe(404);
  const blocked = await s.send(`/join/${invite}`);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect((await s.send(`/join/${invite}`, {}, "198.51.100.9")).status).toBe(200);
});

test("the sign-in page drops the code field for a browser that opened a join link", async () => {
  const s = setup();
  const invite = s.addInvite();
  const { body: client } = await s.register();
  const path = `/authorize?${s.query(client.client_id, s.pkce().challenge)}`;
  const plain = await (await s.send(path)).text();
  expect(plain).toContain('name="invite_code"');
  const cookie = inviteCookieOf(await s.send(`/join/${invite}`));
  const linked = await (await s.send(path, { headers: { Cookie: `other=1; ${cookie}` } })).text();
  expect(linked).toContain("Invite accepted");
  expect(linked).not.toContain('name="invite_code"');
  expect(linked).not.toContain(invite);
  expect(linked).toContain('name="name"');
  for (const dead of [`__Secure-fs_invite=${newInvite()}`, "__Secure-fs_invite=nonsense", `fs_invite=${invite}`]) {
    expect(await (await s.send(path, { headers: { Cookie: dead } })).text(), dead).toContain('name="invite_code"');
  }
  expect(s.uses(invite)).toBe(0);
});

test("a join link signs in with only a name, is spent by that, and then fails as a link and as a cookie", async () => {
  const s = setup();
  const invite = s.addInvite();
  const cookie = inviteCookieOf(await s.send(`/join/${invite}`));
  const { body: client } = await s.register();
  const { verifier, challenge } = s.pkce();
  const fields = s.query(client.client_id, challenge);

  const unnamed = await s.submit(fields, "!!!", "", { Cookie: cookie });
  expect(unnamed.status).toBe(400);
  expect(await unnamed.text()).not.toContain('name="invite_code"');
  expect(s.uses(invite)).toBe(0);

  const accepted = await s.submit(fields, "Friend One", "", { Cookie: cookie });
  expect(accepted.status).toBe(303);
  expect(accepted.headers.get("Set-Cookie")).toBe("__Secure-fs_invite=; Max-Age=0; Path=/authorize; HttpOnly; Secure; SameSite=Lax");
  expect(s.uses(invite)).toBe(1);
  const back = await s.follow(accepted);
  const code = new URL(back.headers.get("Location") as string).searchParams.get("code") as string;
  const tokens = await (await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT })).json() as any;
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  expect(s.names).toEqual(["friend-one"]);

  expect((await s.send(`/join/${invite}`)).status).toBe(404);
  const again = s.query((await s.register()).body.client_id, s.pkce().challenge);
  const page = await s.send(`/authorize?${again}`, { headers: { Cookie: cookie } });
  expect(await page.text()).toContain('name="invite_code"');
  const refused = await s.submit(again, "Friend Two", "", { Cookie: cookie });
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain('name="invite_code"');
  expect(s.labels()).toEqual(["friend-one"]);
  expect(logged.join("\n")).not.toContain(invite);
});

test("a typed invite code wins over the join cookie, and a sign-in with neither is refused", async () => {
  const s = setup();
  const linked = s.addInvite();
  const typed = s.addInvite();
  const cookie = inviteCookieOf(await s.send(`/join/${linked}`));
  const { body: client } = await s.register();
  const fields = s.query(client.client_id, s.pkce().challenge);
  expect((await s.submit(fields, "nobody", "")).status).toBe(403);
  const accepted = await s.submit(fields, "typed", typed, { Cookie: cookie });
  expect(accepted.status).toBe(303);
  expect(accepted.headers.get("Set-Cookie")).toBeNull();
  expect([s.uses(linked), s.uses(typed)]).toEqual([0, 1]);
});

test("an invite address answers 401 with metadata whose resource is exactly that address", async () => {
  const s = setup();
  const invite = s.addInvite();
  const route = `/mcp/i/${invite}`;
  const refused = await s.send(route, { method: "POST", body: "{}" });
  expect(refused.status).toBe(401);
  expect(refused.headers.get("WWW-Authenticate")).toBe(`Bearer realm="flatsearch", resource_metadata="${BASE}/.well-known/oauth-protected-resource${route}"`);
  const described = await s.send(`/.well-known/oauth-protected-resource${route}`);
  expect(described.status).toBe(200);
  expect(await described.json()).toMatchObject({ resource: `${BASE}${route}`, authorization_servers: [BASE] });
  expect((await (await s.send("/.well-known/oauth-protected-resource/mcp")).json() as any).resource).toBe(`${BASE}/mcp`);
  const dead = `/mcp/i/${newInvite()}`;
  expect((await s.send(dead, { method: "POST", body: "{}" })).headers.get("WWW-Authenticate")).toContain(`oauth-protected-resource${dead}"`);
  for (const path of ["/mcp/i/", "/mcp/i/nonsense", `/mcp/i/${invite}/more`, `/mcp/${invite}`, "/mcp/"]) {
    expect((await s.send(path, { method: "POST", body: "{}" })).status, path).toBe(404);
    expect((await s.send(`/.well-known/oauth-protected-resource${path}`)).status, path).toBe(404);
  }
  expect(s.uses(invite)).toBe(0);
  expect(logged.join("\n")).not.toContain(invite);
});

test("an invite address signs in with only a name in a browser that never opened the join link, and the token works on both addresses", async () => {
  const s = setup();
  const invite = s.addInvite();
  const route = `/mcp/i/${invite}`;
  const { body: client } = await s.register();
  const { verifier, challenge } = s.pkce();
  const fields = s.query(client.client_id, challenge, { resource: `${BASE}${route}` });
  const shown = await s.send(`/authorize?${fields}`);
  expect(shown.status).toBe(200);
  const html = await shown.text();
  expect(html).toContain("Invite accepted");
  expect(html).not.toContain('name="invite_code"');
  expect(html).toContain('name="name"');
  expect(html).toContain(`<input type="hidden" name="resource" value="${BASE}${route}">`);
  expect(s.uses(invite)).toBe(0);

  const body = new URLSearchParams(fields);
  body.set("name", "Other Browser");
  const accepted = await s.send("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" }, body: body.toString() });
  expect(accepted.status).toBe(303);
  expect(accepted.headers.get("Set-Cookie")).toBeNull();
  expect(s.uses(invite)).toBe(1);
  const back = await s.follow(accepted);
  const code = new URL(back.headers.get("Location") as string).searchParams.get("code") as string;
  const exchanged = await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: `${BASE}${route}` });
  expect(exchanged.status).toBe(200);
  const tokens = await exchanged.json() as any;
  const call = (path: string, bearer: string) => s.send(path, { method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}', headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` } });
  expect((await call(route, tokens.access_token)).status).toBe(200);
  expect((await call("/mcp", tokens.access_token)).status).toBe(200);
  expect(s.names).toEqual(["other-browser", "other-browser"]);
  expect(s.forwarded.map((request) => new URL(request.url).pathname)).toEqual(["/mcp", "/mcp"]);

  expect((await s.send(`/join/${invite}`)).status).toBe(404);
  const renewed = await s.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id, resource: `${BASE}${route}` });
  expect(renewed.status).toBe(200);
  expect((await call(route, (await renewed.json() as any).access_token)).status).toBe(200);
  const stale = await call(route, `fso_${randomBytes(32).toString("base64url")}`);
  expect(stale.status).toBe(401);
  expect(stale.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  expect(logged.join("\n")).not.toContain(invite);
});

test("a spent or unknown invite in the address falls back to the cookie and then to the code field", async () => {
  const s = setup();
  const spent = s.addInvite();
  expect((await s.signIn("first", spent)).tokens.access_token).toBeTruthy();
  const { body: client } = await s.register();
  for (const dead of [spent, newInvite()]) {
    const fields = s.query(client.client_id, s.pkce().challenge, { resource: `${BASE}/mcp/i/${dead}` });
    expect(await (await s.send(`/authorize?${fields}`)).text(), dead).toContain('name="invite_code"');
    const body = new URLSearchParams(fields);
    body.set("name", "second");
    const refused = await s.send("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" }, body: body.toString() });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('name="invite_code"');
  }
  const fresh = s.addInvite();
  const cookie = inviteCookieOf(await s.send(`/join/${fresh}`));
  const fields = s.query(client.client_id, s.pkce().challenge, { resource: `${BASE}/mcp/i/${spent}` });
  expect(await (await s.send(`/authorize?${fields}`, { headers: { Cookie: cookie } })).text()).not.toContain('name="invite_code"');
  const body = new URLSearchParams(fields);
  body.set("name", "second");
  const viaCookie = await s.send("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", Cookie: cookie }, body: body.toString() });
  expect(viaCookie.status).toBe(303);
  expect(viaCookie.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect([s.uses(spent), s.uses(fresh)]).toEqual([1, 1]);

  const typed = s.addInvite();
  const other = s.addInvite();
  const mixed = s.query(client.client_id, s.pkce().challenge, { resource: `${BASE}/mcp/i/${other}` });
  const typedBody = new URLSearchParams(mixed);
  typedBody.set("name", "third");
  typedBody.set("invite_code", typed);
  expect((await s.send("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" }, body: typedBody.toString() })).status).toBe(303);
  expect([s.uses(typed), s.uses(other)]).toEqual([1, 0]);
  expect(s.labels()).toEqual(["first", "second", "third"]);
});

test("a resource on another host or with a query is still refused", async () => {
  const s = setup();
  const invite = s.addInvite();
  const { body: client } = await s.register();
  for (const resource of [`https://elsewhere.example/mcp/i/${invite}`, `${BASE}/mcp?invite=${invite}`, `${BASE}/mcp/i/short`, `${BASE}/other`]) {
    const answer = await s.send(`/authorize?${s.query(client.client_id, s.pkce().challenge, { resource })}`);
    expect(answer.status, resource).toBe(400);
    expect((await s.tokenCall({ grant_type: "refresh_token", refresh_token: "x", client_id: client.client_id, resource })).status, resource).toBe(400);
  }
});
