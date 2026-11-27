import { expect, test } from "vitest";

import { searchQuery } from "../src/query";
import { CaptchaRequired, MAX_PAGE_BYTES, MAX_WAITING, Session, SiteError } from "../src/web";
import * as wggesucht from "../src/wggesucht";

function fakeSite(routes: Record<string, () => Response>) {
  const order: string[] = [];
  const waits: number[] = [];
  let active = 0;
  let overlap = false;
  const options = {
    fetcher: (async (input: RequestInfo | URL) => {
      active += 1;
      overlap ||= active > 1;
      await Promise.resolve();
      const url = String(input);
      order.push(url);
      active -= 1;
      return (routes[url] ?? (() => new Response("", { status: 404 })))();
    }) as typeof fetch,
    sleep: async (ms: number) => void waits.push(ms),
  };
  return { order, waits, options, overlapped: () => overlap };
}

const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

test("pages are fetched one at a time with a human-like gap", async () => {
  const site = fakeSite({});
  const web = new Session("demo", "example.org", site.options);
  await Promise.all([1, 2, 3].map((n) => web.get(`https://example.org/${n}`, 2)));
  expect(site.order).toEqual(["https://example.org/1", "https://example.org/2", "https://example.org/3"]);
  expect(site.overlapped()).toBe(false);
  expect(site.waits).toHaveLength(2);
  for (const wait of site.waits) {
    expect(wait).toBeGreaterThan(900);
    expect(wait).toBeLessThanOrEqual(2000);
  }
});

test("same-host redirects are followed and cookies are kept", async () => {
  let cookie: string | null = null;
  const site = fakeSite({
    "https://example.org/a": () => new Response(null, { status: 301, headers: { Location: "/b", "Set-Cookie": "sid=1; Path=/" } }),
    "https://example.org/b": () => new Response("done"),
  });
  const fetcher = site.options.fetcher;
  site.options.fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    cookie = new Headers(init?.headers).get("Cookie");
    return fetcher(input, init);
  }) as typeof fetch;
  const page = await new Session("demo", "example.org", site.options).get("https://example.org/a", 2);
  expect(page).toEqual({ status: 200, url: "https://example.org/b", text: "done" });
  expect(cookie).toBe("sid=1");
  expect(site.waits).toHaveLength(0);
});

test("a redirect to a captcha or another host stops the search", async () => {
  const first = wggesucht.searchUrl(8, searchQuery());
  const site = fakeSite({ [first]: () => redirect("https://www.wg-gesucht.de/cuba.html?page=/wohnungen") });
  const slugs = { get: async () => null, put: async () => undefined };
  const failure = await wggesucht.search(wggesucht.session(site.options), slugs, 8, searchQuery({ pages: 3 })).catch((e) => e);
  expect(failure).toBeInstanceOf(CaptchaRequired);
  expect(failure.kind).toBe("captcha");
  expect(site.order).toEqual([first]);
  const away = fakeSite({ "https://example.org/a": () => redirect("https://challenge.example.net/check") });
  await expect(new Session("demo", "example.org", away.options).get("https://example.org/a", 2)).rejects.toBeInstanceOf(CaptchaRequired);
});

test("a blocked status is reported as a captcha by wg-gesucht", async () => {
  const first = wggesucht.searchUrl(8, searchQuery());
  const site = fakeSite({ [first]: () => new Response("", { status: 429 }) });
  const slugs = { get: async () => null, put: async () => undefined };
  await expect(wggesucht.search(wggesucht.session(site.options), slugs, 8, searchQuery())).rejects.toBeInstanceOf(CaptchaRequired);
});

test("only https URLs on the session's own host are ever fetched", async () => {
  const site = fakeSite({});
  const web = new Session("demo", "example.org", site.options);
  const refused = [
    "http://example.org/a", "https://example.org:8443/a", "https://example.org@evil.example/a", "https://user:pw@example.org/a",
    "https://sub.example.org/a", "https://evil.example/a", "https://127.0.0.1/a", "https://[::1]/a", "ftp://example.org/a",
    "file:///etc/passwd", "not a url",
  ];
  for (const url of refused) await expect(web.get(url, 2)).rejects.toBeInstanceOf(SiteError);
  expect(site.order).toEqual([]);
});

test("redirects that leave https, the host or the port are not followed", async () => {
  const targets = [
    "http://example.org/b", "https://example.org:8443/b", "https://evil.example/b", "//evil.example/b",
    "https://example.org@evil.example/b", "https://169.254.169.254/latest/meta-data", "http://localhost/b",
    "https://sub.example.org/b", "javascript:alert(1)", "http://[::1]/b",
  ];
  for (const target of targets) {
    const site = fakeSite({ "https://example.org/a": () => redirect(target) });
    await expect(new Session("demo", "example.org", site.options).get("https://example.org/a", 5)).rejects.toBeInstanceOf(CaptchaRequired);
    expect(site.order).toEqual(["https://example.org/a"]);
  }
});

test("endless redirects stop at the hop limit", async () => {
  const site = fakeSite({ "https://example.org/a": () => redirect("/a") });
  await expect(new Session("demo", "example.org", site.options).get("https://example.org/a", 3)).rejects.toBeInstanceOf(SiteError);
  expect(site.order).toHaveLength(4);
});

test("a page larger than the cap is refused instead of buffered", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = () => new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const site = fakeSite({ "https://example.org/big": () => new Response(body()) });
  await expect(new Session("demo", "example.org", site.options).get("https://example.org/big", 2)).rejects.toThrow(/larger/);
  expect(sent * chunk.byteLength).toBeLessThanOrEqual(MAX_PAGE_BYTES + 3 * chunk.byteLength);
});

test("the wait queue of one session is bounded", async () => {
  const site = fakeSite({});
  const web = new Session("demo", "example.org", site.options);
  const results = await Promise.allSettled(Array.from({ length: MAX_WAITING + 10 }, (_, n) => web.get(`https://example.org/${n}`, 1)));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_WAITING);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(10);
  expect((await web.get("https://example.org/again", 1)).status).toBe(404);
});

test("the cookie jar is bounded", async () => {
  let cookie = "";
  let n = 0;
  const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    cookie = new Headers(init?.headers).get("Cookie") ?? "";
    const headers = new Headers();
    for (let i = 0; i < 40; i++) headers.append("Set-Cookie", `c${n++}=v; Path=/`);
    headers.append("Set-Cookie", `huge=${"x".repeat(10_000)}`);
    return new Response("ok", { headers });
  }) as typeof fetch;
  const web = new Session("demo", "example.org", { fetcher, sleep: async () => undefined });
  for (let i = 0; i < 4; i++) await web.get("https://example.org/a", 1);
  expect(cookie.split("; ").length).toBeLessThanOrEqual(50);
  expect(cookie).not.toContain("huge=");
});
