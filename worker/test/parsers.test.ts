import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import * as kleinanzeigen from "../src/kleinanzeigen";
import { Listing, ListingCard } from "../src/models";
import { searchQuery } from "../src/query";
import { adId, siteForUrl } from "../src/sites";
import * as wggesucht from "../src/wggesucht";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "fixtures");
const fixture = (name: string): string =>
  readFileSync(join(FIXTURES, name), "utf8");

describe("kleinanzeigen", () => {
  test("search cards", () => {
    const cards = kleinanzeigen.parseList(fixture("kleinanzeigen_search.html"));
    expect(cards).toHaveLength(4);
    const first = cards[0];
    expect(first.id).toBe("3572361130");
    expect(first.url.startsWith("https://www.kleinanzeigen.de/s-anzeige/")).toBe(true);
    expect(first.price_eur).toBe(1050);
    expect(first.size_m2).toBe(54);
    expect(first.rooms).toBe(2);
    expect(first.location).toBe("12049 Neukölln");
    for (const card of cards) ListingCard.parse({ ...card, is_new: true });
  });

  test("listing", () => {
    const data = kleinanzeigen.parseListing(fixture("kleinanzeigen_listing.html"),
      "https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396");
    const listing = Listing.parse(data);
    expect(listing.id).toBe("3572361130");
    expect(listing.unavailable).toBe(false);
    expect(listing.costs.headline_price_eur).toBe(1050);
    expect(listing.costs.deposit_eur).toBe(700);
    expect(listing.costs.warm_rent_eur).toBeNull();
    expect(listing.size_m2).toBe(54);
    expect(listing.rooms).toBe(2);
    expect(listing.furnished).toBe("furnished_or_partly");
    expect(listing.available_from).toBe("2026-12");
    expect(listing.fixed_term).toBeNull();
    expect(listing.online_viewing).toBe(true);
    expect(listing.posted).toBe("2026-11-15");
    expect(listing.address).toBe("12049 Berlin - Neukölln");
    expect(listing.description).toContain("Zwischenmiete");
    expect(listing.seller.kind).toBe("private");
    expect(listing.seller.member_since).toBe("2018-10-09");
    expect(listing.seller.name).toBe("Erika Mustermann");
    expect(listing.seller.badges).toContain("Freundlich");
  });

  test("missing ad is unavailable", () => {
    const data = kleinanzeigen.parseListing("<html><body></body></html>",
      "https://www.kleinanzeigen.de/s-anzeige/x/1234567890-203-1", 404);
    const listing = Listing.parse(data);
    expect(listing.unavailable).toBe(true);
    expect(listing.id).toBe("1234567890");
  });

  test("search url", () => {
    expect(kleinanzeigen.searchUrl(9409, searchQuery()))
      .toBe("https://www.kleinanzeigen.de/s-wohnung-mieten/ort/sortierung:neuste/c203l9409");
    const full = kleinanzeigen.searchUrl(3331, searchQuery({
      price_min: 300, price_max: 1500, size_min_m2: 30, rooms_min: 1, rooms_max: 2.5, furnished: true,
      keyword: "Balkon Altbau", seller_type: "private", sort: "price_asc", radius_km: 10,
    }), 2);
    expect(full).toBe("https://www.kleinanzeigen.de/s-wohnung-mieten/ort/seite:2/anbieter:privat/sortierung:preis/preis:300:1500/"
      + "balkon-altbau-moebliert/k0c203l3331r10+wohnung_mieten.qm_d:30%2C+wohnung_mieten.zimmer_d:1%2C2.5");
  });
});

describe("wggesucht", () => {
  test("search cards", () => {
    const cards = wggesucht.parseList(fixture("wggesucht_search.html"));
    expect(cards).toHaveLength(4);
    const first = cards[0];
    expect(first.id).toBe("14425315");
    expect(first.url).toBe("https://www.wg-gesucht.de/wohnungen-in-Berlin-Passauer-Strae-10789-Berlin.14425315.html");
    expect(first.price_eur).toBe(1490);
    expect(first.size_m2).toBe(65);
    expect(first.rooms).toBe(2);
    expect(first.property_type).toBe("2-Zimmer-Wohnung");
    expect(first.available_from).toBe("2026-11-27");
    expect(first.available_until).toBeNull();
    expect(first.fixed_term).toBe(false);
    expect(first.provider).toBe("Max M.");
    expect(first.online_viewing).toBe(true);
    for (const card of cards) ListingCard.parse({ ...card, is_new: false });
  });

  test("listing", () => {
    const listing = Listing.parse(wggesucht.parseListing(fixture("wggesucht_listing.html"), "14425315"));
    expect(listing.url).toBe("https://www.wg-gesucht.de/14425315.html");
    expect(listing.unavailable).toBe(false);
    expect(listing.costs.cold_rent_eur).toBe(1400);
    expect(listing.costs.warm_rent_eur).toBe(1490);
    expect(listing.costs.extra_costs_eur).toBe(90);
    expect(listing.costs.deposit_eur).toBe(1400);
    expect(listing.costs.buyout_eur).toBeNull();
    expect(listing.size_m2).toBe(65);
    expect(listing.rooms).toBe(2);
    expect(listing.furnished).toBe("furnished");
    expect(listing.available_from).toBe("2026-11-27");
    expect(listing.available_until).toBeNull();
    expect(listing.fixed_term).toBe(false);
    expect(listing.address.startsWith("Passauer Straße, 10789 Berlin")).toBe(true);
    expect(listing.description.startsWith("Schöne und komfortable Wohnung")).toBe(true);
    expect(listing.description).not.toContain("Benötigte Unterlagen");
    expect(listing.seller.member_since).toBe("2026-11");
    expect(Object.keys(listing.sections).sort()).toEqual(["costs", "property"]);
  });

  test("search url", () => {
    expect(wggesucht.searchUrl(55, searchQuery()))
      .toBe("https://www.wg-gesucht.de/wohnungen-in-Stadt.55.1+2.1.0.html?offer_filter=1&city_id=55&sort_column=0"
        + "&sort_order=0&noDeact=1&categories%5B%5D=1&categories%5B%5D=2");
    const full = wggesucht.searchUrl(8, searchQuery({
      price_max: 1500, size_min_m2: 30, rooms_max: 2, furnished: false, lease: "permanent", property_types: ["shared_room"],
    }), 1, "/wg-zimmer-in-Berlin.8.0.1");
    expect(full).toBe("https://www.wg-gesucht.de/wg-zimmer-in-Berlin.8.0.1.1.html?offer_filter=1&city_id=8&sort_column=0"
      + "&sort_order=0&noDeact=1&categories%5B%5D=0&rent_types%5B%5D=2&rMax=1500&sMin=30&rmMax=2&fur=2");
  });
});

test("unsupported filters are reported", () => {
  const q = searchQuery({ furnished: true, lease: "permanent", keyword: "balkon", seller_type: "private", radius_km: 5 });
  expect(kleinanzeigen.unsupported(q)).toHaveLength(2);
  expect(wggesucht.unsupported(q)).toHaveLength(3);
  expect(kleinanzeigen.unsupported(searchQuery())).toEqual([]);
  expect(wggesucht.unsupported(searchQuery())).toEqual([]);
});

test("ad urls map to a site and an id", () => {
  expect(siteForUrl("https://www.wg-gesucht.de/wohnungen-in-Berlin-Mitte.1234567.html")).toBe("wggesucht");
  expect(adId("wggesucht", "https://www.wg-gesucht.de/wohnungen-in-Berlin-Mitte.1234567.html")).toBe("1234567");
  expect(adId("kleinanzeigen", "https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396")).toBe("3572361130");
  expect(siteForUrl("https://example.org/ad/1234567")).toBeNull();
  expect(siteForUrl("not a url")).toBeNull();
});
