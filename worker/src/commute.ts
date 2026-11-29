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
const OFFSET_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, timeZoneName: "longOffset" });
const DATE_FORMAT = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" });

export class TransitError extends Error {}

export class PlaceNotFound extends TransitError {}

export interface Place {
  query: string;
  name: string;
  latitude: number;
  longitude: number;
}

export interface Journey {
  minutes: number;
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
  cacheGet(key: string): Promise<Record<string, unknown> | null>;
  cachePut(key: string, value: Record<string, unknown>): Promise<void>;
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

export function summariseItinerary(itinerary: any): Journey {
  const legs: any[] = itinerary.legs;
  const start = new Date(legs[0].startTime);
  const end = new Date(legs[legs.length - 1].endTime);
  const steps: string[] = [];
  let replacement = false, unknown = false, walking = 0, rides = 0;
  for (const leg of legs) {
    if (leg.mode === "WALK") {
      const metres = Math.trunc(leg.distance || 0);
      if (metres) {
        walking += metres;
        steps.push(`walk ${metres} m`);
      }
      continue;
    }
    const label = leg.routeShortName || leg.displayName;
    const name = label || leg.mode || "?";
    rides += 1;
    if (!label) unknown = true;
    else if (isReplacementBus({ name, mode: MOTIS_BUS_MODES.includes(leg.mode) ? "bus" : "train" })) replacement = true;
    steps.push(`${name} ${leg.from?.name ?? ""} → ${leg.to?.name ?? ""}`);
  }
  return {
    minutes: Math.floor((end.getTime() - start.getTime()) / 60_000), departure: berlinIso(start), arrival: berlinIso(end),
    transfers: Math.max(rides - 1, 0), walking_m: walking, legs: steps,
    replacement_bus: replacement ? true : unknown ? null : false,
  };
}

async function motisDay(fetchJson: FetchJson, origin: Place, destination: Place, day: string, time: string,
  timeIs: string): Promise<DayJourney> {
  const params = {
    fromPlace: `${origin.latitude},${origin.longitude}`, toPlace: `${destination.latitude},${destination.longitude}`,
    time: berlinToUtc(day, time).toISOString().slice(0, 19) + "Z", arriveBy: timeIs === "arrival" ? "true" : "false",
  };
  let data: any;
  try {
    data = await fetchJson("/api/v5/plan", params);
  } catch (error) {
    if (!(error instanceof TransitError)) throw error;
    return { date: day, journey: null, error: error.message };
  }
  const walkOnly = (data.direct ?? []).filter((i: any) => i.legs?.length && i.legs.every((l: any) => l.mode === "WALK"));
  const options = [...(data.itineraries ?? []).filter((i: any) => i.legs?.length), ...walkOnly];
  const best = options.map(summariseItinerary).reduce<Journey | null>((a, b) => (a && a.minutes <= b.minutes ? a : b), null);
  return { date: day, journey: best, error: best ? null : "no connection found" };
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
  dates: string[]): Promise<Record<string, unknown>> {
  const started = Date.now();
  const start = await motisPlace(fetchJson, origin);
  const end = await motisPlace(fetchJson, destination);
  const days: DayJourney[] = [];
  for (const day of dates) days.push(await motisDay(fetchJson, start, end, day, time, timeIs));
  if (!days.some((d) => d.journey)) {
    const reason = days[0]?.error ?? "no dates";
    throw new TransitError(reason.startsWith(PROVIDER.name) ? reason : `${PROVIDER.name}: ${reason}`);
  }
  return {
    origin: start, destination: end, time: time.slice(0, 5), time_is: timeIs, days, fastest_minutes: fastestMinutes(days),
    source: PROVIDER.name, attribution: ATTRIBUTION, seconds: Math.round((Date.now() - started) / 100) / 10,
    failed_providers: [],
  };
}

export async function commute(deps: CommuteDeps, origin: string, destination: string, time: string, timeIs: string,
  dates: string[]): Promise<Record<string, unknown>> {
  const key = `commute.${await sha256Hex(JSON.stringify([PROVIDER.url, origin, destination, time, timeIs, dates]))}`;
  const cached = await deps.cacheGet(key).catch(() => null);
  if (cached) return { ...cached, cached: true };
  let result: Record<string, unknown>;
  try {
    result = await query(deps.fetchJson, origin, destination, time, timeIs, dates);
  } catch (error) {
    if (!(error instanceof TransitError)) throw error;
    const reason = error.message.startsWith(PROVIDER.name) ? error.message : `${PROVIDER.name}: ${error.message}`;
    throw new TransitError(`no transit provider could answer: ${reason}`);
  }
  if ((result.days as DayJourney[]).every((d) => d.journey)) await deps.cachePut(key, result).catch(() => undefined);
  return { ...result, cached: false };
}
