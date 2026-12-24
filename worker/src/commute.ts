import { pad2 } from "./textutil";

export const PROVIDER = { name: "transitous", url: "https://api.transitous.org" };
export const ATTRIBUTION = "Transitous (https://transitous.org/sources) and OpenStreetMap contributors";
export const CACHE_SECONDS = 24 * 3600;
const TIMEZONE = "Europe/Berlin";
const TIMEOUT_MS = 25_000;
const RETRY_DEFAULT_MS = 2_000;
const RETRY_MAX_MS = 10_000;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const COORDINATES = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
const REPLACEMENT_WORDS = /\b(SEV|EV|Ersatz\w*|Schienenersatz\w*)\b/i;
const RAIL_LINE = /^(ICE|IC|EC|RE|RB|IRE|S|U)\s?\d/i;
const MOTIS_BUS_MODES = ["BUS", "COACH"];
const STREET_MODES: Record<string, string> = { WALK: "walk", BIKE: "bike" };
const DIRECT_MODES: Record<Exclude<Mode, "transit">, string> = { walk: "WALK", bike: "BIKE" };
const MODE_WORDS: Record<Exclude<Mode, "transit">, string> = { walk: "walking", bike: "cycling" };
const MAX_DIRECT_SECONDS = 7200;
const MATCH_METRES = 250;
const MAX_POLYLINE_POINTS = 20_000;
const EARTH_RADIUS_M = 6_371_000;
const CACHE_VERSION = 2;
export const MAX_ORIGINS = 10;
export const MANY_GAP_MS = 300;
const OFFSET_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, timeZoneName: "longOffset" });
const DATE_FORMAT = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" });

export type Mode = "transit" | "walk" | "bike";

export class TransitError extends Error {}

export class PlaceNotFound extends TransitError {}

export interface Place {
  query: string;
  name: string;
  latitude: number;
  longitude: number;
}

export interface Journey {
  kind: Mode;
  minutes: number;
  distance_km: number | null;
  departure: string;
  arrival: string;
  transfers: number;
  walking_m: number;
  legs: string[];
  replacement_bus: boolean | null;
}

export interface DayJourney {
  date: string;
  journey: Journey | null;
  error: string | null;
}

export type FetchJson = (path: string, params: Record<string, string>) => Promise<any>;

export interface CommuteDeps {
  fetchJson: FetchJson;
  scope?: string;
  cacheGet(key: string): Promise<Record<string, unknown> | null>;
  cachePut(key: string, value: Record<string, unknown>): Promise<void>;
  pause?(ms: number): Promise<void>;
}

export interface ManyRow {
  origin: string;
  place: Place | null;
  kind: Mode | null;
  minutes: number | null;
  distance_km: number | null;
  walking_m: number | null;
  transfers: number | null;
  departure: string | null;
  arrival: string | null;
  legs: string[];
  replacement_bus: boolean | null;
  cached: boolean;
  error: string | null;
}

export const userAgent = (version: string, contact?: string): string =>
  `flatsearch-mcp/${version}${contact?.trim() ? ` (+${contact.trim()})` : ""}`;

export function retryDelayMs(retryAfter: string | null, now: number = Date.now()): number | null {
  const value = retryAfter?.trim() ?? "";
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : HTTP_DATE.test(value) ? Date.parse(value) - now : NaN;
  if (Number.isNaN(ms)) return RETRY_DEFAULT_MS;
  return ms > RETRY_MAX_MS ? null : Math.max(ms, 0);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function transitFetcher(agent: string, fetcher: typeof fetch = (input, init) => fetch(input, init),
  wait: (ms: number) => Promise<void> = sleep): FetchJson {
  let retried = false;
  return async (path, params) => {
    const send = async (): Promise<Response> => {
      try {
        return await fetcher(`${PROVIDER.url}${path}?${new URLSearchParams(params)}`, {
          headers: { "User-Agent": agent, Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        throw new TransitError(`${PROVIDER.name}: unreachable or timed out`);
      }
    };
    let response = await send();
    const delay = response.status === 429 && !retried ? retryDelayMs(response.headers.get("Retry-After")) : null;
    if (delay !== null) {
      retried = true;
      await response.body?.cancel().catch(() => undefined);
      await wait(delay);
      response = await send();
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new TransitError(`${PROVIDER.name}: HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new TransitError(`${PROVIDER.name}: unreadable answer`);
    }
  };
}

function offsetMinutes(instant: Date): number {
  const label = OFFSET_FORMAT.formatToParts(instant).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d\d):(\d\d)/.exec(label);
  return m ? (m[1] === "-" ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) : 0;
}

export function berlinToUtc(date: string, time: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second = 0] = time.split(":").map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const guess = new Date(wall - offsetMinutes(new Date(wall)) * 60_000);
  return new Date(wall - offsetMinutes(guess) * 60_000);
}

export function berlinIso(instant: Date): string {
  const offset = offsetMinutes(instant);
  const shifted = new Date(instant.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const sign = offset < 0 ? "-" : "+";
  return `${shifted}${sign}${pad2(Math.floor(Math.abs(offset) / 60))}:${pad2(Math.abs(offset) % 60)}`;
}

export function nextWeekday(today?: string): string {
  const [year, month, day] = (today ?? DATE_FORMAT.format(new Date())).split("-").map(Number);
  const cursor = new Date(Date.UTC(year, month - 1, day + 1));
  while ([0, 6].includes(cursor.getUTCDay())) cursor.setUTCDate(cursor.getUTCDate() + 1);
  return cursor.toISOString().slice(0, 10);
}

function coordinates(query: string): Place | null {
  const m = COORDINATES.exec(query);
  return m ? { query, name: query.trim(), latitude: parseFloat(m[1]), longitude: parseFloat(m[2]) } : null;
}

export async function motisPlace(fetchJson: FetchJson, query: string): Promise<Place> {
  const fixed = coordinates(query);
  if (fixed) return fixed;
  const hits = await fetchJson("/api/v1/geocode", { text: query });
  if (!Array.isArray(hits) || !hits.length) throw new PlaceNotFound(`no place found for '${query}'`);
  const hit = hits[0];
  const area = (hit.areas ?? []).find((a: any) => a.default)?.name ?? "";
  const street = [hit.street, hit.houseNumber].filter(Boolean).join(" ");
  const label = [street || hit.name, [hit.zip, area].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return { query, name: label || query, latitude: hit.lat, longitude: hit.lon };
}

export function isReplacementBus(line: { name?: string | null; mode?: string; product?: string }): boolean {
  if (line.mode !== "bus" && line.product !== "bus") return false;
  const name = (line.name ?? "").replace(/^Bus\s+/i, "");
  return RAIL_LINE.test(name) || REPLACEMENT_WORDS.test(line.name ?? "");
}

const radians = (degrees: number): number => (degrees * Math.PI) / 180;

function metresBetween(a: [number, number], b: [number, number]): number {
  const dLat = radians(b[0] - a[0]);
  const dLon = radians(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a[0])) * Math.cos(radians(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function polylineMetres(geometry: any): number | null {
  const text = typeof geometry?.points === "string" ? geometry.points : "";
  if (!text) return null;
  const factor = 10 ** (Number.isInteger(geometry.precision) && geometry.precision >= 1 && geometry.precision <= 7 ? geometry.precision : 6);
  let at = 0;
  const next = (): number | null => {
    let value = 0;
    for (let scale = 1; ; scale *= 32) {
      if (at >= text.length) return null;
      const chunk = text.charCodeAt(at++) - 63;
      if (chunk < 0 || chunk > 63) return null;
      value += (chunk & 31) * scale;
      if (chunk < 32) break;
    }
    return value % 2 ? -(value + 1) / 2 : value / 2;
  };
  let latitude = 0, longitude = 0, total = 0, points = 0;
  let previous: [number, number] | null = null;
  while (at < text.length) {
    const dLat = next();
    const dLon = next();
    if (dLat === null || dLon === null || ++points > MAX_POLYLINE_POINTS) return null;
    latitude += dLat;
    longitude += dLon;
    const point: [number, number] = [latitude / factor, longitude / factor];
    if (Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180) return null;
    if (previous) total += metresBetween(previous, point);
    previous = point;
  }
  return points >= 2 ? total : null;
}

const kilometres = (metres: number): number => Math.round(metres / 10) / 100;

export function summariseItinerary(itinerary: any): Journey {
  const legs: any[] = itinerary.legs;
  const start = new Date(legs[0].startTime);
  const end = new Date(legs[legs.length - 1].endTime);
  const steps: string[] = [];
  let replacement = false, unknown = false, walking = 0, rides = 0, cycled = false, total = 0, measured = true;
  for (const leg of legs) {
    const street = STREET_MODES[leg.mode];
    if (street) {
      const metres = Math.trunc(leg.distance || 0);
      if (metres) {
        if (street === "walk") walking += metres;
        else cycled = true;
        total += metres;
        steps.push(`${street} ${metres} m`);
      }
      continue;
    }
    const label = leg.routeShortName || leg.displayName;
    const name = label || leg.mode || "?";
    rides += 1;
    const ridden = typeof leg.distance === "number" && leg.distance > 0 ? leg.distance : polylineMetres(leg.legGeometry);
    if (ridden === null) measured = false;
    else total += ridden;
    if (!label) unknown = true;
    else if (isReplacementBus({ name, mode: MOTIS_BUS_MODES.includes(leg.mode) ? "bus" : "train" })) replacement = true;
    steps.push(`${name} ${leg.from?.name ?? ""} → ${leg.to?.name ?? ""}`);
  }
  return {
    kind: rides ? "transit" : cycled ? "bike" : "walk",
    minutes: Math.floor((end.getTime() - start.getTime()) / 60_000),
    distance_km: measured ? kilometres(total) : null,
    departure: berlinIso(start), arrival: berlinIso(end),
    transfers: Math.max(rides - 1, 0), walking_m: walking, legs: steps,
    replacement_bus: replacement ? true : unknown ? null : false,
  };
}

const wholeMinutes = (seconds: number): number => Math.max(1, Math.ceil(seconds / 60));

async function motisDay(fetchJson: FetchJson, origin: Place, destination: Place, day: string, time: string,
  timeIs: string, mode: Mode): Promise<DayJourney> {
  const params: Record<string, string> = {
    fromPlace: `${origin.latitude},${origin.longitude}`, toPlace: `${destination.latitude},${destination.longitude}`,
    time: berlinToUtc(day, time).toISOString().slice(0, 19) + "Z", arriveBy: timeIs === "arrival" ? "true" : "false",
  };
  if (mode !== "transit") {
    Object.assign(params, { transitModes: "", directModes: DIRECT_MODES[mode], maxDirectTime: String(MAX_DIRECT_SECONDS), detailedLegs: "false" });
  }
  let data: any;
  try {
    data = await fetchJson("/api/v5/plan", params);
  } catch (error) {
    if (!(error instanceof TransitError)) throw error;
    return { date: day, journey: null, error: error.message };
  }
  const wanted = mode === "transit" ? "WALK" : DIRECT_MODES[mode];
  const direct = (data.direct ?? []).filter((i: any) => i.legs?.length && i.legs.every((l: any) => l.mode === wanted));
  const summarise = (itinerary: any): Journey => {
    const journey = summariseItinerary(itinerary);
    return journey.kind !== "transit" && typeof itinerary.duration === "number" ? { ...journey, minutes: wholeMinutes(itinerary.duration) } : journey;
  };
  const options: any[] = mode === "transit" ? [...(data.itineraries ?? []).filter((i: any) => i.legs?.length), ...direct] : direct;
  const best = options.map(summarise).reduce<Journey | null>((a, b) => (a && a.minutes <= b.minutes ? a : b), null);
  const none = mode === "transit" ? "no connection found" : `no ${MODE_WORDS[mode]} route found within ${MAX_DIRECT_SECONDS / 60} minutes`;
  return { date: day, journey: best, error: best ? null : none };
}

export function fastestMinutes(days: { journey: { minutes: number; replacement_bus: boolean | null } | null }[]): number | null {
  const journeys = days.flatMap((d) => (d.journey ? [d.journey] : []));
  const regular = journeys.filter((j) => !j.replacement_bus);
  const pool = (regular.length ? regular : journeys).map((j) => j.minutes);
  return pool.length ? Math.min(...pool) : null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function query(fetchJson: FetchJson, origin: string, destination: string, time: string, timeIs: string,
  dates: string[], mode: Mode): Promise<Record<string, unknown>> {
  const started = Date.now();
  const start = await motisPlace(fetchJson, origin);
  const end = await motisPlace(fetchJson, destination);
  const days: DayJourney[] = [];
  for (const day of mode === "transit" ? dates : dates.slice(0, 1)) days.push(await motisDay(fetchJson, start, end, day, time, timeIs, mode));
  if (!days.some((d) => d.journey)) {
    const reason = days[0]?.error ?? "no dates";
    throw new TransitError(reason.startsWith(PROVIDER.name) ? reason : `${PROVIDER.name}: ${reason}`);
  }
  const fastest = fastestMinutes(days);
  const best = days.find((d) => d.journey?.minutes === fastest && !d.journey.replacement_bus) ?? days.find((d) => d.journey?.minutes === fastest);
  return {
    origin: start, destination: end, mode, time: time.slice(0, 5), time_is: timeIs, days, fastest_minutes: fastest,
    distance_km: best?.journey?.distance_km ?? null,
    source: PROVIDER.name, attribution: ATTRIBUTION, seconds: Math.round((Date.now() - started) / 100) / 10,
    failed_providers: [],
  };
}

const unanswered = (error: TransitError): TransitError => {
  const reason = error.message.startsWith(PROVIDER.name) ? error.message : `${PROVIDER.name}: ${error.message}`;
  return new TransitError(`no transit provider could answer: ${reason}`);
};

const scoped = (deps: CommuteDeps): { scope: string }[] => (deps.scope === undefined ? [] : [{ scope: deps.scope }]);

export async function commute(deps: CommuteDeps, origin: string, destination: string, time: string, timeIs: string,
  dates: string[], mode: Mode = "transit"): Promise<Record<string, unknown>> {
  const timed = mode === "transit" ? [time, timeIs, dates] : [];
  const key = `commute.${await sha256Hex(JSON.stringify([CACHE_VERSION, PROVIDER.url, ...scoped(deps), mode, origin, destination, ...timed]))}`;
  const cached = await deps.cacheGet(key).catch(() => null);
  if (cached) return { ...cached, cached: true };
  let result: Record<string, unknown>;
  try {
    result = await query(deps.fetchJson, origin, destination, time, timeIs, dates, mode);
  } catch (error) {
    if (!(error instanceof TransitError)) throw error;
    throw unanswered(error);
  }
  if ((result.days as DayJourney[]).every((d) => d.journey)) await deps.cachePut(key, result).catch(() => undefined);
  return { ...result, cached: false };
}

const emptyRow = (origin: string, place: Place | null, error: string): ManyRow => ({
  origin, place, kind: null, minutes: null, distance_km: null, walking_m: null, transfers: null, departure: null, arrival: null,
  legs: [], replacement_bus: null, cached: false, error,
});

function sharedLookups(fetchJson: FetchJson): FetchJson {
  const lookups = new Map<string, Promise<any>>();
  return (path, params) => {
    if (path !== "/api/v1/geocode") return fetchJson(path, params);
    const key = JSON.stringify(params);
    let found = lookups.get(key);
    if (!found) {
      found = fetchJson(path, params);
      lookups.set(key, found);
    }
    return found;
  };
}

async function streetRows(fetchJson: FetchJson, origins: string[], destination: Place, mode: Exclude<Mode, "transit">): Promise<ManyRow[]> {
  const rows: ManyRow[] = [];
  for (const origin of origins) {
    try {
      rows.push(emptyRow(origin, await motisPlace(fetchJson, origin), ""));
    } catch (error) {
      if (!(error instanceof TransitError)) throw error;
      rows.push(emptyRow(origin, null, error.message));
    }
  }
  const located = rows.filter((row) => row.place);
  if (!located.length) return rows;
  const found = await fetchJson("/api/v1/one-to-many", {
    one: `${destination.latitude};${destination.longitude}`,
    many: located.map((row) => `${row.place!.latitude};${row.place!.longitude}`).join(","),
    mode: DIRECT_MODES[mode], max: String(MAX_DIRECT_SECONDS), maxMatchingDistance: String(MATCH_METRES),
    arriveBy: "true", withDistance: "true",
  });
  if (!Array.isArray(found) || found.length !== located.length) throw new TransitError(`${PROVIDER.name}: unreadable answer`);
  located.forEach((row, n) => {
    const seconds = found[n]?.duration;
    const metres = found[n]?.distance;
    if (typeof seconds !== "number" || seconds < 0) {
      row.error = `no ${MODE_WORDS[mode]} route found within ${MAX_DIRECT_SECONDS / 60} minutes`;
      return;
    }
    const known = typeof metres === "number" && metres >= 0;
    Object.assign(row, {
      kind: mode, minutes: wholeMinutes(seconds), distance_km: known ? kilometres(metres) : null,
      walking_m: mode === "walk" && known ? Math.round(metres) : mode === "walk" ? null : 0, transfers: 0,
      legs: known ? [`${mode} ${Math.round(metres)} m`] : [], replacement_bus: false, error: null,
    });
  });
  return rows;
}

function journeyRow(origin: string, answer: Record<string, unknown>): ManyRow {
  const days = answer.days as DayJourney[];
  const journey = (days.find((d) => d.journey?.minutes === answer.fastest_minutes) ?? days.find((d) => d.journey))?.journey;
  if (!journey) return emptyRow(origin, answer.origin as Place, days[0]?.error ?? "no connection found");
  return {
    origin, place: answer.origin as Place, kind: journey.kind, minutes: journey.minutes, distance_km: journey.distance_km,
    walking_m: journey.walking_m, transfers: journey.transfers, departure: journey.departure, arrival: journey.arrival,
    legs: journey.legs, replacement_bus: journey.replacement_bus, cached: answer.cached === true, error: null,
  };
}

export async function commuteMany(deps: CommuteDeps, origins: string[], destination: string, time: string, timeIs: string,
  date: string, mode: Mode = "transit"): Promise<Record<string, unknown>> {
  const wanted = [...new Set(origins.map((o) => o.trim()).filter(Boolean))].slice(0, MAX_ORIGINS);
  if (!wanted.length) throw new TransitError("give at least one origin");
  const shared: CommuteDeps = { ...deps, fetchJson: sharedLookups(deps.fetchJson) };
  const frame = { mode, time: time.slice(0, 5), time_is: timeIs, date, source: PROVIDER.name, attribution: ATTRIBUTION };
  if (mode !== "transit") {
    const key = `commute.many.${await sha256Hex(JSON.stringify([CACHE_VERSION, PROVIDER.url, ...scoped(deps), mode, wanted, destination]))}`;
    const cached = await deps.cacheGet(key).catch(() => null);
    if (cached) return { ...cached, ...frame, results: (cached.results as ManyRow[]).map((row) => ({ ...row, cached: true })) };
    let answer: { destination: Place; results: ManyRow[] };
    try {
      const end = await motisPlace(shared.fetchJson, destination);
      answer = { destination: end, results: await streetRows(shared.fetchJson, wanted, end, mode) };
    } catch (error) {
      if (!(error instanceof TransitError)) throw error;
      throw unanswered(error);
    }
    if (answer.results.every((row) => !row.error)) await deps.cachePut(key, answer).catch(() => undefined);
    return { ...answer, ...frame };
  }
  let end: Place;
  try {
    end = await motisPlace(shared.fetchJson, destination);
  } catch (error) {
    if (!(error instanceof TransitError)) throw error;
    throw unanswered(error);
  }
  const results: ManyRow[] = [];
  for (const origin of wanted) {
    let row: ManyRow;
    try {
      row = journeyRow(origin, await commute(shared, origin, destination, time, timeIs, [date], mode));
    } catch (error) {
      if (!(error instanceof TransitError)) throw error;
      row = emptyRow(origin, null, error.message);
    }
    if (results.length && !row.cached) await (deps.pause ?? sleep)(MANY_GAP_MS);
    results.push(row);
  }
  return { destination: end, results, ...frame };
}
