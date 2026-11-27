import { expect, test } from "vitest";

import { searchQuery } from "../src/query";
import { CaptchaRequired, Session } from "../src/web";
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
