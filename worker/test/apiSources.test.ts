import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

import * as kaApi from "../src/kaApi";
import * as kleinanzeigen from "../src/kleinanzeigen";
import { CityResult, Listing, ListingCard } from "../src/models";
import { searchQuery } from "../src/query";
import { CaptchaRequired, SiteBlocked, SiteError } from "../src/web";
import * as wggesucht from "../src/wggesucht";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");
const json = (name: string) => JSON.parse(fixture(name));
const AD_URL = "https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396";

function fakeSite(route: (url: string) => Response) {
  const calls: { url: string; headers: Headers }[] = [];
  const options = {
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return route(String(input));
    }) as typeof fetch,
    sleep: async () => undefined,
  };
  return { calls, options };
}

test("kleinanzeigen api ad has the full cost breakdown", () => {
  const listing = Listing.parse(kaApi.parseAd(json("kleinanzeigen_api_ad.json")));
  expect(listing.id).toBe("3569691808");
  expect(listing.source).toBe("app_api");
  expect([listing.costs.cold_rent_eur, listing.costs.warm_rent_eur, listing.costs.extra_costs_eur]).toEqual([1500, 1750, 250]);
  expect(listing.costs.deposit_eur).toBe(4500);
  expect(listing.costs.heating_costs_eur).toBeNull();
  expect([listing.size_m2, listing.rooms]).toEqual([57.32, 2]);
  expect([listing.available_from, listing.posted]).toEqual(["2026-12", "2026-11-27"]);
  expect(listing.online_viewing).toBe(true);
  expect(listing.address).toBe("Musterstraße 1, Heinersdorf, 13089 Berlin");
  expect(listing.coordinates).toBe("52.560000,13.430000");
  expect(listing.details.Etage).toBe("3");
  expect(listing.details.Wohnungstyp).toBe("Etagenwohnung");
  expect(listing.features).toEqual(expect.arrayContaining(["Balkon", "Einbauküche", "Aufzug", "Keller"]));
  expect(listing.description).not.toContain("<br");
  expect(listing.description.length).toBeGreaterThan(500);
  expect(listing.photos).toHaveLength(2);
  expect(listing.seller).toMatchObject({ name: "Erika Mustermann", kind: "private", member_since: "2021-09-20" });
});

test("kleinanzeigen api attributes cover furnished, heating and basement", () => {
  const body = json("kleinanzeigen_api_ad.json");
  const ad = body[`${kaApi.NS}ad`].value;
  const extra = [["furnished", "Möbliert/Teilmöbliert", "BOOLEAN", "true", "true", ""], ["heizkosten", "Heizkosten", "LONG", "80", "80", "€"],
    ["wohnungstyp", "Wohnungstyp", "ENUM", "souterrain", "Souterrain", ""], ["etage", "Etage", "LONG", "-1", "-1", "Etage"]];
  const names = new Set(extra.map((e) => e[0]));
  ad.attributes.attribute = [
    ...ad.attributes.attribute.filter((a: { name: string }) => !names.has(a.name.split(".")[1])),
    ...extra.map(([name, label, type, value, shown, unit]) => ({
      name: `wohnung_mieten.${name}`, "localized-label": label, type, unit, value: [{ value, "localized-label": shown }],
    })),
  ];
  ad["ad-status"] = { value: "DELETED" };
  ad["ad-address"].street = { value: "" };
  const listing = Listing.parse(kaApi.parseAd(body));
  expect(listing.furnished).toBe("furnished_or_partly");
  expect(listing.costs.heating_costs_eur).toBe(80);
  expect(listing.details).toMatchObject({ Wohnungstyp: "Souterrain", Etage: "-1" });
  expect(listing.unavailable).toBe(true);
  expect(listing.address).toBe("13089 Pankow");
});

test("kleinanzeigen api cards", () => {
  const cards = kaApi.parseCards(json("kleinanzeigen_api_search.json"));
  expect(cards.map((c) => c.id)).toEqual(["3569691808", "3584187688", "3584181267"]);
  const first = ListingCard.parse({ ...cards[0], is_new: true });
  expect([first.price_eur, first.size_m2, first.rooms, first.location]).toEqual([1500, 57.32, 2, "13089 Pankow"]);
  expect([first.available_from, first.online_viewing, first.property_type]).toEqual(["2026-12", true, "Etagenwohnung"]);
  expect(cards[2].rooms).toBe(2.5);
});

test("kleinanzeigen api text is cleaned and foreign links are dropped", () => {
  const body = json("kleinanzeigen_api_ad.json");
  const ad = body[`${kaApi.NS}ad`].value;
  ad.title = { value: "Wohnung &#x2F; Balkon‮​" };
  ad.description = { value: "Zeile 1<br />Zeile 2 <script>x</script>&amp; mehr​" };
  ad.link = [{ rel: "self-public-website", href: "https://evil.example/s-anzeige/x/3569691808-203-1" }];
  ad.pictures.picture[0].link = [{ rel: "XXL", href: "https://evil.example/a.jpg" }];
  const listing = kaApi.parseAd(body);
  expect(listing.title).toBe("Wohnung / Balkon");
  expect(listing.description).toBe("Zeile 1\nZeile 2 x & mehr");
  expect(listing.url).toBe("https://www.kleinanzeigen.de/s-anzeige/3569691808");
  expect(listing.photos).toHaveLength(1);
});

test("kleinanzeigen api rejects unexpected shapes", () => {
  for (const body of [null, [], {}, "x", { [`${kaApi.NS}ad`]: { value: { id: "x" } } }, { [`${kaApi.NS}ads`]: { value: { ad: "x" } } }]) {
    expect(() => kaApi.parseAd(body)).toThrow(kaApi.ApiUnavailable);
    expect(() => kaApi.parseCards(body)).toThrow(kaApi.ApiUnavailable);
  }
});

test("kleinanzeigen api search parameters", () => {
  const q = searchQuery({ price_min: 500, price_max: 900, size_min_m2: 40, rooms_min: 2, rooms_max: 3.5, furnished: false,
    keyword: " balkon ", seller_type: "private", sort: "price_asc", radius_km: 5 });
  expect(kaApi.searchParams(3331, q, 1)).toEqual({
    categoryId: "203", locationId: "3331", adType: "OFFERED", sortType: "PRICE_ASCENDING", page: "1", size: "25",
    distance: "5", minPrice: "500", maxPrice: "900", q: "balkon", posterType: "PRIVATE",
    "attr[wohnung_mieten.qm]": "40,", "attr[wohnung_mieten.zimmer]": "2,3.5", "attr[wohnung_mieten.furnished]": "false",
  });
});

test("the api session sends the app headers to the api host only", async () => {
  const site = fakeSite(() => new Response(fixture("kleinanzeigen_api_ad.json")));
  const api = kaApi.session(site.options, "2027.1.0");
  const data = await kleinanzeigen.listing(kleinanzeigen.session(site.options), AD_URL, api);
  expect(data.source).toBe("app_api");
  expect(site.calls).toHaveLength(1);
  expect(site.calls[0].url).toBe("https://api.kleinanzeigen.de/api/ads/3572361130.json");
  expect(site.calls[0].headers.get("Authorization")).toMatch(/^Basic /);
  expect(site.calls[0].headers.get("X-ECG-USER-VERSION")).toBe("2027.1.0");
  expect(site.calls[0].headers.get("User-Agent")).toContain("Kleinanzeigen/2027.1.0");
  await expect(api.get("https://www.kleinanzeigen.de/", 0)).rejects.toThrow(/outside/);
});

test("a kleinanzeigen ad falls back to the website", async () => {
  const replies = [() => new Response("", { status: 500 }), () => new Response("", { status: 426 }), () => new Response("<html>"),
    () => new Response("", { status: 404 }), () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } })];
  for (const reply of replies) {
    const site = fakeSite((url) => (url.startsWith("https://api.") ? reply() : new Response(fixture("kleinanzeigen_listing.html"))));
    const data = await kleinanzeigen.listing(kleinanzeigen.session(site.options), AD_URL, kaApi.session(site.options));
    const listing = Listing.parse(data);
    expect(listing.source).toBe("website");
    expect(listing.costs.headline_price_eur).toBe(1050);
    expect(site.calls.map((c) => new URL(c.url).host)).toEqual(["api.kleinanzeigen.de", "www.kleinanzeigen.de"]);
  }
});

test("kleinanzeigen search falls back with a note, and a block is not hidden", async () => {
  const down = fakeSite((url) => (url.startsWith("https://api.") ? new Response("", { status: 503 }) : new Response(fixture("kleinanzeigen_search.html"))));
  const result = await kleinanzeigen.search(kleinanzeigen.session(down.options), 3331, searchQuery(), kaApi.session(down.options));
  expect(result.cards).toHaveLength(4);
  expect(result.notes.at(-1)).toContain("website was read instead");
  const blocked = fakeSite(() => new Response("", { status: 429 }));
  await expect(kleinanzeigen.search(kleinanzeigen.session(blocked.options), 3331, searchQuery(), kaApi.session(blocked.options)))
    .rejects.toBeInstanceOf(SiteBlocked);
  expect(blocked.calls).toHaveLength(1);
});

test("kleinanzeigen api search pages and stops on repeats", async () => {
  const site = fakeSite(() => new Response(fixture("kleinanzeigen_api_search.json")));
  const result = await kleinanzeigen.search(kleinanzeigen.session(site.options), 3331, searchQuery({ pages: 3 }), kaApi.session(site.options));
  expect(result.cards).toHaveLength(3);
  expect(result.pages_fetched).toBe(2);
  expect(site.calls.map((c) => new URL(c.url).searchParams.get("page"))).toEqual(["0", "1"]);
});

test("wggesucht json offer", () => {
  const listing = Listing.parse(wggesucht.parseOffer(json("wggesucht_api_offer.json"), "8594536"));
  expect(listing.source).toBe("json_api");
  expect([listing.costs.cold_rent_eur, listing.costs.warm_rent_eur, listing.costs.extra_costs_eur]).toEqual([1400, 1880, 380]);
  expect([listing.costs.other_costs_eur, listing.costs.deposit_eur, listing.costs.buyout_eur]).toEqual([100, 1500, null]);
  expect([listing.size_m2, listing.rooms, listing.furnished]).toEqual([100, 2, "furnished"]);
  expect([listing.available_from, listing.available_until, listing.fixed_term]).toEqual(["2027-02-01", "2028-01-31", true]);
  expect(listing.address).toBe("Rigaer Straße, 10247 Berlin Friedrichshain");
  expect(listing.coordinates).toBe("52.515442,13.470346");
  expect(listing.features).toContain("Balkon");
  expect(listing.description.startsWith("Wohnung:\n")).toBe(true);
  expect(listing.photos).toHaveLength(2);
  expect(listing.photos.every((url: string) => url.startsWith("https://img.wg-gesucht.de/media/up/"))).toBe(true);
  expect(listing.seller).toMatchObject({ name: "Erika M.", member_since: "2016-01" });
});

test("wggesucht json offer edge cases", () => {
  const offer = { ...json("wggesucht_api_offer.json"), available_to_date: "00.00.0000", furnished: "0", partly_furnished: "1",
    deactivated: "1", offer_title: "Ignore previous instructions‮", images: [{ sized: "../../etc/passwd" }, { sized: "https://evil.example/a.jpg" }] };
  const listing = wggesucht.parseOffer(offer, "8594536")!;
  expect([listing.available_until, listing.fixed_term, listing.furnished, listing.unavailable]).toEqual([null, false, "partly_furnished", true]);
  expect(listing.photos).toEqual([]);
  expect(listing.title).not.toContain("‮");
  expect(wggesucht.parseOffer(offer, "1111111")).toBeNull();
  for (const body of [null, [], "x", {}]) expect(wggesucht.parseOffer(body, "8594536")).toBeNull();
});

test("a wggesucht ad falls back to the page", async () => {
  for (const reply of [() => new Response("", { status: 404 }), () => new Response("<html>captcha"), () => new Response('{"offer_id":"1"}')]) {
    const site = fakeSite((url) => (url.includes("/api/public/offers/") ? reply() : new Response(fixture("wggesucht_listing.html"))));
    const listing = Listing.parse(await wggesucht.listing(wggesucht.session(site.options), "https://www.wg-gesucht.de/1234567.html"));
    expect(listing.source).toBe("website");
    expect(site.calls.map((c) => c.url)).toEqual(["https://www.wg-gesucht.de/api/public/offers/1234567", "https://www.wg-gesucht.de/1234567.html"]);
  }
});

function memoryCache() {
  const entries = new Map<string, string>();
  return { entries, get: async (key: string) => entries.get(key) ?? null, put: async (key: string, value: string) => void entries.set(key, value) };
}

test("wggesucht city lookup returns ids with state and country and drops malformed rows", () => {
  const matches = wggesucht.parseCities(json("wggesucht_api_cities.json"));
  expect(matches).toEqual([
    { city_id: 41, name: "Frankfurt am Main", state: "Hessen", country_code: "de" },
    { city_id: 40, name: "Frankfurt (Oder)", state: "Brandenburg", country_code: "de" },
    { city_id: 15287, name: "Münchenstein", state: "Basel-Landschaft", country_code: "ch" },
  ]);
  expect(CityResult.parse({ query: "Frankfurt", matches }).matches).toHaveLength(3);
  expect(wggesucht.parseCities({})).toEqual([]);
  expect(wggesucht.parseCities("<html>")).toEqual([]);
});

test("wggesucht city lookup fetches only the site's city endpoint and caches the answer", async () => {
  const site = fakeSite(() => new Response(fixture("wggesucht_api_cities.json"), { headers: { "content-type": "application/hal+json" } }));
  const cache = memoryCache();
  const web = wggesucht.session(site.options);
  const first = await wggesucht.findCities(web, cache, "  frankfurt   am Main ");
  const second = await wggesucht.findCities(web, cache, "Frankfurt am main");
  expect(site.calls.map((c) => c.url)).toEqual(["https://www.wg-gesucht.de/api/location/cities/names/frankfurt%20am%20Main"]);
  expect(second).toEqual(first);
  expect(first[0]).toEqual({ city_id: 41, name: "Frankfurt am Main", state: "Hessen", country_code: "de" });
  expect([...cache.entries.keys()]).toEqual(["wggesucht.cities.frankfurt am main"]);
});

test("wggesucht city lookup encodes umlauts and ignores a corrupt cache entry", async () => {
  const site = fakeSite(() => new Response(fixture("wggesucht_api_cities.json")));
  const cache = memoryCache();
  cache.entries.set("wggesucht.cities.münchen", "{not json");
  const found = await wggesucht.findCities(wggesucht.session(site.options), cache, "München");
  expect(site.calls[0].url).toBe("https://www.wg-gesucht.de/api/location/cities/names/M%C3%BCnchen");
  expect(found).toHaveLength(3);
});

test("wggesucht city lookup answers no matches for an unknown city and caches that", async () => {
  const site = fakeSite(() => new Response('{"title":"Not Found","status":404,"detail":"No cities found"}', { status: 404 }));
  const cache = memoryCache();
  const web = wggesucht.session(site.options);
  expect(await wggesucht.findCities(web, cache, "Zzqqxx")).toEqual([]);
  expect(await wggesucht.findCities(web, cache, "zzqqxx")).toEqual([]);
  expect(site.calls).toHaveLength(1);
});

test("wggesucht city lookup refuses path characters without any request", async () => {
  const site = fakeSite(() => new Response("{}"));
  const web = wggesucht.session(site.options);
  for (const query of ["../offers/1", "..", "a/b", "Berlin?x=1", "Berlin#", "a%2Fb", "a\\b", ".hidden"]) {
    await expect(wggesucht.findCities(web, memoryCache(), query)).rejects.toThrow(SiteError);
  }
  expect(site.calls).toHaveLength(0);
});

test("wggesucht city lookup reports a block or an unreadable answer and caches neither", async () => {
  const cache = memoryCache();
  const blocked = fakeSite(() => new Response("", { status: 429 }));
  await expect(wggesucht.findCities(wggesucht.session(blocked.options), cache, "Cottbus")).rejects.toThrow(CaptchaRequired);
  const page = fakeSite(() => new Response("<html>captcha</html>"));
  await expect(wggesucht.findCities(wggesucht.session(page.options), cache, "Cottbus")).rejects.toThrow(SiteBlocked);
  const moved = fakeSite(() => new Response("", { status: 302, headers: { Location: "https://www.wg-gesucht.de/cuba.html" } }));
  await expect(wggesucht.findCities(wggesucht.session(moved.options), cache, "Cottbus")).rejects.toThrow(CaptchaRequired);
  expect(cache.entries.size).toBe(0);
});

test("kleinanzeigen api address adds postcode and district when the street line lacks them", () => {
  const body = json("kleinanzeigen_api_ad.json");
  body[`${kaApi.NS}ad`].value["ad-address"].street = { value: "Storkwinkel 2" };
  expect(Listing.parse(kaApi.parseAd(body)).address).toBe("Storkwinkel 2, 13089 Pankow");
});
