import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

import * as commute from "../src/commute";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "fixtures");
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const DAY = "2027-01-12";

function fakes(options: { failing?: boolean; empty?: boolean } = {}) {
  const calls: string[] = [];
  const cache = new Map<string, Record<string, unknown>>();
  const deps: commute.CommuteDeps = {
    fetchJson: async (path) => {
      calls.push(path);
      if (options.failing) throw new commute.TransitError("transitous: HTTP 500");
      if (path === "/api/v1/geocode") return fixture("motis_geocode.json");
      return options.empty ? { itineraries: [], direct: [] } : fixture("motis_plan.json");
    },
    cacheGet: async (key) => cache.get(key) ?? null,
    cachePut: async (key, value) => void cache.set(key, value),
  };
  return { calls, deps };
}

const run = (deps: commute.CommuteDeps) =>
  commute.commute(deps, "Schanzenstraße 10, Hamburg", "53.55231,9.993946", "08:00", "departure", [DAY]);

test("transitous answers with a summarised journey", async () => {
  const { deps, calls } = fakes();
  const result: any = await run(deps);
  expect(result.source).toBe("transitous");
  expect(result.failed_providers).toEqual([]);
  const journey = result.days[0].journey;
  expect([journey.minutes, journey.transfers, journey.walking_m]).toEqual([19, 1, 715]);
  expect(journey.replacement_bus).toBe(false);
  expect(journey.departure).toBe("2027-01-12T08:06:00+01:00");
  expect(result.origin.name).toBe("Schanzenstraße 10, 20357 Hamburg");
  expect(result.attribution).toContain("Transitous");
  expect(result.time).toBe("08:00");
  expect(calls).toEqual(["/api/v1/geocode", "/api/v5/plan"]);
});

test("a failing or empty provider raises with the reason", async () => {
  await expect(run(fakes({ failing: true }).deps)).rejects.toThrow("transitous: HTTP 500");
  await expect(run(fakes({ empty: true }).deps)).rejects.toThrow("transitous: no connection found");
});

test("answers are cached", async () => {
  const { deps, calls } = fakes();
  const first = await run(deps);
  const count = calls.length;
  const again = await run(deps);
  expect(first.cached).toBe(false);
  expect(again.cached).toBe(true);
  expect(calls).toHaveLength(count);
});

test("summarise itinerary flags a bus under a rail name", () => {
  const itinerary = fixture("motis_plan.json").itineraries[0];
  expect(commute.summariseItinerary(itinerary).replacement_bus).toBe(false);
  itinerary.legs[1].mode = "BUS";
  expect(commute.summariseItinerary(itinerary).replacement_bus).toBe(true);
  itinerary.legs[1].routeShortName = null;
  itinerary.legs[1].displayName = null;
  expect(commute.summariseItinerary(itinerary).replacement_bus).toBeNull();
});

test("replacement bus with national line names", () => {
  const bus = (name: string) => commute.isReplacementBus({ name, mode: "bus", product: "bus" });
  expect(bus("Bus SEV")).toBe(true);
  expect(bus("Bus RE 5")).toBe(true);
  expect(bus("Bus EV")).toBe(true);
  expect(bus("Bus 100")).toBe(false);
  expect(bus("Bus X5")).toBe(false);
  expect(commute.isReplacementBus({ name: "S 3", mode: "train", product: "suburban" })).toBe(false);
});

test("fastest minutes prefers regular service", () => {
  const days = [{ journey: { minutes: 30, replacement_bus: true } }, { journey: { minutes: 41, replacement_bus: false } },
    { journey: null }];
  expect(commute.fastestMinutes(days)).toBe(41);
  expect(commute.fastestMinutes([{ journey: { minutes: 30, replacement_bus: true } }])).toBe(30);
  expect(commute.fastestMinutes([{ journey: null }])).toBeNull();
});

test("next weekday skips the weekend", () => {
  expect(commute.nextWeekday("2030-01-04")).toBe("2030-01-07");
  expect(commute.nextWeekday("2030-01-07")).toBe("2030-01-08");
});

test("coordinates need no lookup", async () => {
  const place = await commute.motisPlace(async () => {
    throw new Error("no lookup expected");
  }, "52.5251, 13.3694");
  expect([place.latitude, place.longitude]).toEqual([52.5251, 13.3694]);
  expect(place.name).toBe("52.5251, 13.3694");
});

test("berlin wall time converts across daylight saving", () => {
  expect(commute.berlinToUtc("2027-01-12", "08:00").toISOString()).toBe("2027-01-12T07:00:00.000Z");
  expect(commute.berlinToUtc("2027-07-12", "08:00").toISOString()).toBe("2027-07-12T06:00:00.000Z");
  expect(commute.berlinIso(new Date("2027-07-12T06:00:00Z"))).toBe("2027-07-12T08:00:00+02:00");
});

test("user agent carries the contact when one is set", () => {
  expect(commute.userAgent("1.0", "https://example.org/project")).toBe("flatsearch-mcp/1.0 (+https://example.org/project)");
  expect(commute.userAgent("1.0")).toBe("flatsearch-mcp/1.0");
});

test("the transit API is the only host called and redirects are not followed", async () => {
  const seen: { url: string; redirect?: string }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), redirect: init?.redirect });
    return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
  }) as typeof fetch;
  const fetchJson = commute.transitFetcher("agent", fetcher);
  await expect(fetchJson("/api/v1/geocode", { text: "https://evil.example/?x=1&y=2#z @evil.example" })).rejects.toThrow("transitous: HTTP 302");
  expect(seen).toHaveLength(1);
  expect(seen[0].redirect).toBe("manual");
  const url = new URL(seen[0].url);
  expect(url.origin).toBe("https://api.transitous.org");
  expect(url.pathname).toBe("/api/v1/geocode");
  expect(url.searchParams.get("text")).toBe("https://evil.example/?x=1&y=2#z @evil.example");
});

test("a failing cache never fails the commute", async () => {
  const { deps } = fakes();
  deps.cacheGet = async () => { throw new Error("kv down"); };
  deps.cachePut = async () => { throw new Error("kv write limit"); };
  const result = await run(deps);
  expect(result.cached).toBe(false);
  expect(result.fastest_minutes).not.toBeNull();
});
