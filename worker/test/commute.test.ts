import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

import * as commute from "../src/commute";
import * as guide from "../src/guide";
import { CommuteManyResult, CommuteResult } from "../src/models";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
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

test("a 429 is retried once after the Retry-After delay", async () => {
  const statuses = [429, 200];
  const waits: number[] = [];
  const fetcher = (async () => {
    const status = statuses.shift()!;
    return status === 200
      ? new Response(JSON.stringify([{ lat: 1, lon: 2 }]), { status })
      : new Response(null, { status, headers: { "Retry-After": "3" } });
  }) as typeof fetch;
  const fetchJson = commute.transitFetcher("agent", fetcher, async (ms) => void waits.push(ms));
  await expect(fetchJson("/api/v1/geocode", { text: "x" })).resolves.toEqual([{ lat: 1, lon: 2 }]);
  expect(waits).toEqual([3000]);
  expect(statuses).toEqual([]);
});

test("a second 429 is reported without a further retry", async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    return new Response(null, { status: 429 });
  }) as typeof fetch;
  const fetchJson = commute.transitFetcher("agent", fetcher, async () => undefined);
  await expect(fetchJson("/api/v1/geocode", { text: "x" })).rejects.toThrow("transitous: HTTP 429");
  expect(calls).toBe(2);
});

test("a Retry-After beyond the cap is reported without a retry", async () => {
  let calls = 0;
  const waits: number[] = [];
  const fetcher = (async () => {
    calls += 1;
    return new Response("slow down", { status: 429, headers: { "Retry-After": "600" } });
  }) as typeof fetch;
  const fetchJson = commute.transitFetcher("agent", fetcher, async (ms) => void waits.push(ms));
  await expect(fetchJson("/api/v1/geocode", { text: "x" })).rejects.toThrow("transitous: HTTP 429");
  expect([calls, waits]).toEqual([1, []]);
});

test("one fetcher retries a 429 only once across its requests", async () => {
  const statuses = [429, 200, 429, 200];
  const waits: number[] = [];
  const fetcher = (async () => {
    const status = statuses.shift()!;
    return status === 200 ? new Response("[]", { status }) : new Response("slow down", { status });
  }) as typeof fetch;
  const fetchJson = commute.transitFetcher("agent", fetcher, async (ms) => void waits.push(ms));
  await expect(fetchJson("/api/v1/geocode", { text: "x" })).resolves.toEqual([]);
  await expect(fetchJson("/api/v5/plan", {})).rejects.toThrow("transitous: HTTP 429");
  expect(waits).toEqual([2000]);
  expect(statuses).toEqual([200]);
});

test("the retry delay reads seconds and HTTP dates, defaults when missing or odd, and is null beyond the cap", () => {
  const now = Date.parse("2026-10-21T07:28:00Z");
  expect(commute.retryDelayMs(null)).toBe(2000);
  expect(commute.retryDelayMs("")).toBe(2000);
  expect(commute.retryDelayMs("soon")).toBe(2000);
  expect(commute.retryDelayMs("-1")).toBe(2000);
  expect(commute.retryDelayMs("0x10")).toBe(2000);
  expect(commute.retryDelayMs("0")).toBe(0);
  expect(commute.retryDelayMs(" 4 ")).toBe(4000);
  expect(commute.retryDelayMs("10")).toBe(10000);
  expect(commute.retryDelayMs("600")).toBeNull();
  expect(commute.retryDelayMs("Wed, 21 Oct 2026 07:28:05 GMT", now)).toBe(5000);
  expect(commute.retryDelayMs("Wed, 21 Oct 2026 07:27:00 GMT", now)).toBe(0);
  expect(commute.retryDelayMs("Wed, 21 Oct 2026 08:28:00 GMT", now)).toBeNull();
});

test("a failing cache never fails the commute", async () => {
  const { deps } = fakes();
  deps.cacheGet = async () => { throw new Error("kv down"); };
  deps.cachePut = async () => { throw new Error("kv write limit"); };
  const result = await run(deps);
  expect(result.cached).toBe(false);
  expect(result.fastest_minutes).not.toBeNull();
});

const STADTHALLE = "51.761242,14.329633";
const STATION = "51.75047,14.327465";

function street(route: (path: string, params: Record<string, string>) => unknown = () => null) {
  const calls: { path: string; params: Record<string, string> }[] = [];
  const cache = new Map<string, Record<string, unknown>>();
  const pauses: number[] = [];
  const deps: commute.CommuteDeps = {
    fetchJson: async (path, params) => {
      calls.push({ path, params });
      const routed = route(path, params);
      if (routed !== null) return routed;
      if (path === "/api/v1/geocode") return fixture("motis_geocode.json");
      if (path === "/api/v1/one-to-many") return fixture("motis_one_to_many.json");
      if (params.directModes === "WALK") return fixture("motis_plan_walk.json");
      if (params.directModes === "BIKE") return fixture("motis_plan_bike.json");
      return fixture("motis_plan_tram.json");
    },
    cacheGet: async (key) => cache.get(key) ?? null,
    cachePut: async (key, value) => void cache.set(key, value),
    pause: async (ms) => void pauses.push(ms),
  };
  return { calls, cache, pauses, deps };
}

test("a transit journey carries its route distance from the leg paths", async () => {
  const { deps } = street();
  const result: any = await commute.commute(deps, "51.7348,14.3212", STADTHALLE, "08:00", "departure", ["2026-12-02"]);
  const journey = result.days[0].journey;
  expect(result.mode).toBe("transit");
  expect([journey.kind, journey.minutes, journey.walking_m, journey.transfers]).toEqual(["transit", 21, 529, 0]);
  expect(journey.distance_km).toBe(3.61);
  expect(result.distance_km).toBe(3.61);
  expect(result.fastest_minutes).toBe(21);
  expect(CommuteResult.parse(result).days[0].journey?.distance_km).toBe(3.61);
});

test("a transit leg without a path leaves the distance open instead of guessing", () => {
  const plan = fixture("motis_plan_tram.json");
  delete plan.itineraries[0].legs[1].legGeometry;
  expect(commute.summariseItinerary(plan.itineraries[0]).distance_km).toBeNull();
  expect(commute.summariseItinerary(fixture("motis_plan.json").itineraries[0]).distance_km).toBeNull();
});

test("an encoded path is measured along its points and a broken one is refused", () => {
  expect(commute.polylineMetres({ points: "_p~iF~ps|U_ulLnnqC_mqNvxq`@", precision: 5 })! / 1000).toBeCloseTo(788.9, 0);
  const walk = fixture("motis_plan_tram.json").itineraries[0].legs[0];
  expect(Math.abs(commute.polylineMetres(walk.legGeometry)! - walk.distance)).toBeLessThan(25);
  for (const points of ["", "_", "_p~iF", "\u0000\u0000"]) expect(commute.polylineMetres({ points, precision: 6 })).toBeNull();
  expect(commute.polylineMetres(null)).toBeNull();
});

test("walk mode asks for the routed walk only and reports minutes and metres", async () => {
  const { deps, calls } = street();
  const result: any = await commute.commute(deps, STATION, STADTHALLE, "08:00", "departure", ["2026-12-02", "2026-12-03"], "walk");
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe("/api/v5/plan");
  expect(calls[0].params).toMatchObject({ transitModes: "", directModes: "WALK", maxDirectTime: "7200", detailedLegs: "false" });
  expect(result.days).toHaveLength(1);
  const journey = result.days[0].journey;
  expect([result.mode, journey.kind, journey.minutes, journey.distance_km, journey.walking_m]).toEqual(["walk", "walk", 20, 1.43, 1429]);
  expect(journey.legs).toEqual(["walk 1429 m"]);
  expect([result.fastest_minutes, result.distance_km]).toEqual([20, 1.43]);
});

test("bike mode asks for the routed ride and counts no walking", async () => {
  const { deps, calls } = street();
  const result: any = await commute.commute(deps, STATION, STADTHALLE, "08:00", "departure", ["2026-12-02"], "bike");
  expect(calls[0].params.directModes).toBe("BIKE");
  const journey = result.days[0].journey;
  expect([journey.kind, journey.minutes, journey.distance_km, journey.walking_m, journey.transfers]).toEqual(["bike", 8, 1.9, 0, 0]);
  expect(journey.legs).toEqual(["bike 1900 m"]);
});

test("a walk with no route says so", async () => {
  const { deps } = street((path) => (path === "/api/v5/plan" ? { direct: [], itineraries: [] } : null));
  await expect(commute.commute(deps, STATION, STADTHALLE, "08:00", "departure", ["2026-12-02"], "walk"))
    .rejects.toThrow("no walking route found within 120 minutes");
});

test("each mode has its own cache entry and walk ignores the time", async () => {
  const { deps, calls, cache } = street();
  const args: [string, string, string, string, string[]] = [STATION, STADTHALLE, "08:00", "departure", ["2026-12-02"]];
  await commute.commute(deps, ...args, "transit");
  await commute.commute(deps, ...args, "walk");
  await commute.commute(deps, ...args, "bike");
  expect(cache.size).toBe(3);
  const later: any = await commute.commute(deps, STATION, STADTHALLE, "19:30", "arrival", ["2026-12-09"], "walk");
  expect(later.cached).toBe(true);
  expect(calls).toHaveLength(3);
});

test("several origins on foot take one routing request and keep their order", async () => {
  const { deps, calls } = street();
  const origins = [STATION, "51.7448,14.3212", "51.7702,14.3401"];
  const result: any = await commute.commuteMany(deps, origins, STADTHALLE, "08:00", "departure", "2026-12-02", "walk");
  expect(calls.map((c) => c.path)).toEqual(["/api/v1/one-to-many"]);
  expect(calls[0].params).toEqual({
    one: "51.761242;14.329633", many: "51.75047;14.327465,51.7448;14.3212,51.7702;14.3401", mode: "WALK", max: "7200",
    maxMatchingDistance: "250", arriveBy: "true", withDistance: "true",
  });
  expect(result.results.map((r: any) => [r.origin, r.kind, r.minutes, r.distance_km, r.walking_m, r.error])).toEqual([
    [STATION, "walk", 20, 1.43, 1430, null], ["51.7448,14.3212", "walk", 34, 2.44, 2442, null], ["51.7702,14.3401", "walk", 21, 1.45, 1450, null],
  ]);
  expect(result.results[0].legs).toEqual(["walk 1430 m"]);
  expect(CommuteManyResult.parse(result).results).toHaveLength(3);
  const again: any = await commute.commuteMany(deps, origins, STADTHALLE, "09:00", "arrival", "2026-12-05", "walk");
  expect(again.results.every((r: any) => r.cached)).toBe(true);
  expect(calls).toHaveLength(1);
});

test("an origin that cannot be found or routed carries an error and the others are answered", async () => {
  const { deps, calls, cache } = street((path, params) => {
    if (path === "/api/v1/geocode") return params.text === "Nirgendwo 1" ? [] : fixture("motis_geocode.json");
    if (path === "/api/v1/one-to-many") return [{ duration: 1185, distance: 1430.4 }, {}];
    return null;
  });
  const result: any = await commute.commuteMany(deps, [STATION, "Nirgendwo 1", "51.9,14.9"], "Stadthalle Cottbus", "08:00", "departure", "2026-12-02", "bike");
  expect(result.results.map((r: any) => [r.minutes, r.error])).toEqual([
    [20, null], [null, "no place found for 'Nirgendwo 1'"], [null, "no cycling route found within 120 minutes"],
  ]);
  expect(result.results[0].walking_m).toBe(0);
  expect(calls.filter((c) => c.path === "/api/v1/one-to-many")[0].params.many).toBe("51.75047;14.327465,51.9;14.9");
  expect(cache.size).toBe(0);
});

test("several origins by transit look the destination up once, pace the requests and reuse cached answers", async () => {
  const { deps, calls, pauses } = street();
  const origins = ["51.7348,14.3212", "51.7448,14.3212", "51.7348,14.3212", " "];
  const result: any = await commute.commuteMany(deps, origins, "Stadthalle Cottbus", "08:00", "departure", "2026-12-02");
  expect(result.results).toHaveLength(2);
  expect(calls.map((c) => c.path)).toEqual(["/api/v1/geocode", "/api/v5/plan", "/api/v5/plan"]);
  expect(pauses).toEqual([commute.MANY_GAP_MS]);
  expect(result.results[0]).toMatchObject({ kind: "transit", minutes: 21, distance_km: 3.61, walking_m: 529, transfers: 0, cached: false, error: null });
  expect(result.destination.name).toBe("Schanzenstraße 10, 20357 Hamburg");
  const single: any = await commute.commute(deps, "51.7348,14.3212", "Stadthalle Cottbus", "08:00", "departure", ["2026-12-02"]);
  expect(single.cached).toBe(true);
  const again: any = await commute.commuteMany(deps, origins, "Stadthalle Cottbus", "08:00", "departure", "2026-12-02");
  expect(again.results.map((r: any) => r.cached)).toEqual([true, true]);
  expect(pauses).toHaveLength(1);
});

test("a failed street routing request fails the whole multi-origin call with the reason", async () => {
  const { deps } = street((path) => {
    if (path === "/api/v1/one-to-many") throw new commute.TransitError("transitous: HTTP 500");
    return null;
  });
  await expect(commute.commuteMany(deps, [STATION], STADTHALLE, "08:00", "departure", "2026-12-02", "walk")).rejects.toThrow("transitous: HTTP 500");
  await expect(commute.commuteMany(deps, [" "], STADTHALLE, "08:00", "departure", "2026-12-02", "walk")).rejects.toThrow("at least one origin");
});

test("the guidance tells agents to route every distance instead of estimating it", () => {
  expect(guide.INSTRUCTIONS).toMatch(/commute_many/);
  expect(guide.INSTRUCTIONS).toMatch(/Never report a straight-line distance/);
  expect(guide.findPrompt("c", "1", "2")).toMatch(/commute_many/);
  expect(guide.screenPrompt("c", "l")).toMatch(/straight-line/);
});

test("a transit search that is faster on foot answers with the same minutes as walk mode", async () => {
  const { deps } = street((path, params) => (path === "/api/v5/plan" && !params.directModes ? fixture("motis_plan_walk.json") : null));
  const result: any = await commute.commute(deps, STATION, STADTHALLE, "08:00", "departure", ["2026-12-02"]);
  expect([result.mode, result.days[0].journey.kind, result.fastest_minutes, result.distance_km]).toEqual(["transit", "walk", 20, 1.43]);
});
