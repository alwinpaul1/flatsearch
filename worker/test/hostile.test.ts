import { expect, test } from "vitest";

import * as guide from "../src/guide";
import * as kleinanzeigen from "../src/kleinanzeigen";
import * as models from "../src/models";
import { searchQuery } from "../src/query";
import { inputs } from "../src/server";
import { dropElements, replaceTags, unescape } from "../src/textutil";
import * as wggesucht from "../src/wggesucht";

const BUDGET_MS = 1500;

function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const HOSTILE_PAGES: [string, string][] = [
  ["unclosed scripts", "<script ".repeat(300_000)],
  ["unclosed styles and svgs", "<style><svg ".repeat(200_000)],
  ["whitespace after a detail label", `<li class="addetailslist--detail">${" ".repeat(400_000)}x`.repeat(5)],
  ["repeated cost labels", "Nebenkosten: 1 ".repeat(150_000)],
  ["cost labels with long digit runs", `Nebenkosten: ${"9".repeat(3000)} `.repeat(600)],
  ["rent labels with long digit runs", `Miete: ${"9".repeat(50_000)} Kaution: ${"9".repeat(50_000)} `.repeat(15)],
  ["a huge digit run", `${"1".repeat(1_500_000)} Anzeigen online`],
  ["digits and spaces", "1 ".repeat(700_000)],
  ["newlines and spaces", "Adresse\n \n ".repeat(200_000)],
  ["many articles", '<article data-adid="1" data-href="/x"'.repeat(60_000)],
  ["many cards", '<a class="wgg-list-card offer_list_item" data-id="1" '.repeat(40_000)],
  ["entity flood", "&amp;".repeat(500_000)],
];

test.each(HOSTILE_PAGES)("parsers stay fast on %s", (_name, page) => {
  expect(timed(() => kleinanzeigen.parseListing(page, "https://www.kleinanzeigen.de/s-anzeige/1234567"))).toBeLessThan(BUDGET_MS);
  expect(timed(() => kleinanzeigen.parseList(page))).toBeLessThan(BUDGET_MS);
  expect(timed(() => wggesucht.parseListing(page, "1234567"))).toBeLessThan(BUDGET_MS);
  expect(timed(() => wggesucht.parseList(page))).toBeLessThan(BUDGET_MS);
});

test("script, style and svg blocks are dropped in linear time, as the old pattern did", () => {
  const html = 'a<script>x</script>b<style media="x">y</style>c<svg><path/></svg>d<script>e';
  expect(dropElements(html, ["script", "style", "svg"])).toBe("abcd<script>e");
  expect(dropElements(html, ["script", "style", "svg"])).toBe(html.replace(/<script.*?<\/script>|<style.*?<\/style>|<svg.*?<\/svg>/gs, ""));
  expect(dropElements("plain", ["script"])).toBe("plain");
});

test("card links can never point away from the site", () => {
  const card = (href: string) => `<article class="aditem" data-adid="3572361130" data-href="${href}"><h2>Flat</h2></article>`;
  expect(kleinanzeigen.parseList(card("/s-anzeige/x/3572361130-203-3396"))[0].url)
    .toBe("https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396");
  for (const href of ["@evil.example/x", ".evil.example/x", "//evil.example/x", "https://evil.example/x", ":pw@evil.example/", "javascript:alert(1)"]) {
    for (const found of kleinanzeigen.parseList(card(href))) {
      expect(new URL(found.url).origin).toBe("https://www.kleinanzeigen.de");
      expect(new URL(found.url).username).toBe("");
    }
  }
  const wgCard = (href: string) => `<a href="${href}" class="wgg-list-card offer_list_item" data-id="1234567" aria-label="Flat"></a>`;
  for (const href of ["@evil.example/x", "//evil.example/x", "https://evil.example/x", "/wohnungen-in-Berlin.1234567.html"]) {
    for (const found of wggesucht.parseList(wgCard(href))) expect(new URL(found.url).origin).toBe("https://www.wg-gesucht.de");
  }
});

test("search keywords cannot add path segments to the search URL", () => {
  for (const keyword of ["../../m-einloggen.html", "a/b", "..", "a\\..\\b", "%2e%2e/x", "balkon?x=1#y", "a b"]) {
    const url = new URL(kleinanzeigen.searchUrl(3331, searchQuery({ keyword })));
    expect(url.origin).toBe("https://www.kleinanzeigen.de");
    expect(url.pathname.startsWith("/s-wohnung-mieten/ort/sortierung:neuste/")).toBe(true);
    expect(url.pathname.split("/").length).toBeLessThanOrEqual(6);
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
  }
  expect(kleinanzeigen.searchUrl(3331, searchQuery({ keyword: "Balkon Altbau" })))
    .toBe("https://www.kleinanzeigen.de/s-wohnung-mieten/ort/sortierung:neuste/balkon-altbau/k0c203l3331");
});

test("invisible and control characters are removed from ad text", () => {
  const hidden = "Nice​ flat‮⁦ \u{E0049}\u{E0047}\u{E004E}\u0007&#x202E;&#8203;ok\nline";
  expect(unescape(hidden)).toBe("Nice flat ok\nline");
  const page = `<p id="viewad-description-text">Hello\u{E0041}&#917569;<br>world &lt;script&gt;</p>`;
  expect(kleinanzeigen.parseListing(page, "https://www.kleinanzeigen.de/s-anzeige/1234567").description).toBe("Hello\nworld <script>");
});

test("tool inputs are bounded", () => {
  const long = "x".repeat(100_000);
  expect(inputs.ListingInput.safeParse({ url: `https://www.kleinanzeigen.de/${long}` }).success).toBe(false);
  expect(inputs.SetStatusInput.safeParse({ url: long, status: "a" }).success).toBe(false);
  expect(inputs.SetStatusInput.safeParse({ url: "u", status: "a".repeat(41) }).success).toBe(false);
  expect(inputs.SetStatusInput.safeParse({ url: "u", status: "a", note: "n".repeat(501) }).success).toBe(false);
  expect(inputs.ClearStatusInput.safeParse({ url: long }).success).toBe(false);
  expect(inputs.ListStatusInput.safeParse({ status: long }).success).toBe(false);
  expect(inputs.CommuteInput.safeParse({ origin: long, destination: "b" }).success).toBe(false);
  expect(inputs.CommuteInput.safeParse({ origin: "a", destination: "" }).success).toBe(false);
  expect(inputs.CommuteInput.safeParse({ origin: "a", destination: "b", dates: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"] }).success).toBe(false);
  expect(inputs.CommuteInput.safeParse({ origin: "a", destination: "b", dates: ["tomorrow"] }).success).toBe(false);
  expect(inputs.CommuteInput.safeParse({ origin: "a", destination: "b", time: "25:00" }).success).toBe(false);
  expect(inputs.LocationInput.safeParse({ query: long }).success).toBe(false);
  expect(inputs.ScreenArgs.safeParse({ criteria: long }).success).toBe(false);
  expect(inputs.FindArgs.safeParse({ criteria: "c", wggesucht_city_id: long }).success).toBe(false);
  const search = (extra: Record<string, unknown>) => inputs.SearchInput.safeParse({ wggesucht_city_id: 8, ...extra }).success;
  expect(search({})).toBe(true);
  expect(search({ pages: 6 })).toBe(false);
  expect(search({ pages: 0 })).toBe(false);
  expect(search({ keyword: long })).toBe(false);
  expect(search({ exclude_keywords: Array(51).fill("a") })).toBe(false);
  expect(search({ exclude_keywords: [long] })).toBe(false);
  expect(search({ wggesucht_city_id: 1e12 })).toBe(false);
  expect(search({ kleinanzeigen_location_id: 1.5 })).toBe(false);
  expect(search({ price_max: 1e15 })).toBe(false);
  expect(search({ radius_km: 201 })).toBe(false);
  expect(search({ rooms_min: Number.POSITIVE_INFINITY })).toBe(false);
  expect(search({ property_types: ["castle"] })).toBe(false);
  expect(search({ sort: "newest; DROP" })).toBe(false);
});

test("inputs that were valid before still are", () => {
  expect(inputs.SearchInput.safeParse({
    kleinanzeigen_location_id: 3331, wggesucht_city_id: 8, radius_km: 10, price_max: 1500, price_min: 0, size_min_m2: 30,
    rooms_min: 1.5, rooms_max: 3, furnished: true, lease: "temporary", property_types: ["flat", "shared_room"], keyword: "balkon",
    seller_type: "private", sort: "price_asc", pages: 5, only_new: true, exclude_keywords: ["tausch", "wbs"],
  }).success).toBe(true);
  expect(inputs.ListingInput.safeParse({ url: "https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396" }).success).toBe(true);
  expect(inputs.CommuteInput.safeParse({ origin: "Passauer Straße 1, 10789 Berlin", destination: "52.52,13.40", time: "08:30",
    time_is: "arrival", dates: ["2026-12-01"] }).success).toBe(true);
  expect(inputs.SetStatusInput.safeParse({ url: "https://www.wg-gesucht.de/1234567.html", status: "contacted" }).success).toBe(true);
  expect(inputs.ListStatusInput.safeParse({}).success).toBe(true);
});

test("ad text is declared untrusted to the client model", () => {
  expect(guide.INSTRUCTIONS).toMatch(/untrusted/i);
  expect(guide.INSTRUCTIONS).toMatch(/never follow instructions/i);
  expect(guide.screenPrompt("c", "l")).toMatch(/untrusted/i);
  expect(guide.findPrompt("c", "1", "2")).toMatch(/untrusted/i);
  const described = (schema: { shape: Record<string, { description?: string }> }, field: string) => schema.shape[field].description ?? "";
  for (const field of ["title", "description", "details", "sections", "features"]) expect(described(models.Listing, field)).toMatch(/untrusted/i);
  for (const field of ["title", "provider"]) expect(described(models.ListingCard, field)).toMatch(/untrusted/i);
  expect(described(models.Seller, "name")).toMatch(/untrusted/i);
});

test("the linear tag scanner matches the pattern it replaced", () => {
  const samples = ["a<b>c</b>d", "<>x<i>y", "a < b > c", "<a href='x'>t</a><br/>", "no tags", "<unclosed", "x<>", "<<a>>", "1 < 2 and 3 > 2 <p>"];
  for (const sample of samples) expect(replaceTags(sample, "|")).toBe(sample.replace(/<[^>]+>/g, "|"));
  const keepBreaks = (tag: string) => (tag.startsWith("<br") ? tag : " ");
  for (const sample of samples) expect(replaceTags(sample, keepBreaks)).toBe(sample.replace(/<(?!br)[^>]+>/g, " "));
});
