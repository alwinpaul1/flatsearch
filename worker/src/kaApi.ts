import type { Card, SearchQuery } from "./query";
import { replaceTags, unescape, visible } from "./textutil";
import { Session, SiteBlocked, SiteError, type SessionOptions } from "./web";

export const HOST = "api.kleinanzeigen.de";
export const API = `https://${HOST}/api`;
export const NS = "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}";
export const DEFAULT_APP_VERSION = "2026.44.1";
const NAME = "kleinanzeigen";
const WEB = "https://www.kleinanzeigen.de";
const APP_CREDENTIALS = "Basic YW5kcm9pZDpUYVI2MHBFdHRZ";
const FLAT_CATEGORY = 203;
const PAGE_SIZE = 25;
const MAX_PHOTOS = 30;
const MAX_DESCRIPTION = 40000;
const PREFIX = "wohnung_mieten.";
const SORT_TYPES = { newest: "DATE_DESCENDING", price_asc: "PRICE_ASCENDING" };
const POSTER_TYPES: Record<string, string> = { private: "PRIVATE", commercial: "COMMERCIAL" };
const PHOTO_SIZES = ["XXL", "extraLarge", "large"];

type Json = Record<string, unknown>;

interface Attribute {
  value: unknown;
  shown: unknown;
  label: unknown;
  unit: string;
  type: unknown;
}

export class ApiUnavailable extends SiteError {}

export function headers(version?: string): Record<string, string> {
  const app = (version ?? "").trim() || DEFAULT_APP_VERSION;
  return {
    Authorization: APP_CREDENTIALS, "User-Agent": `Kleinanzeigen/${app} (Android 14; Pixel 8)`,
    "X-ECG-USER-AGENT": `ebayk-android-app-${app}`, "X-ECG-USER-VERSION": app, Accept: "application/json",
  };
}

export const session = (options: SessionOptions = {}, version?: string): Session =>
  new Session(NAME, HOST, { ...options, userAgent: undefined, headers: headers(version) });

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const part = (value: number | null): string => (value === null ? "" : String(value));

export function searchParams(locationId: number, q: SearchQuery, page: number): Record<string, string> {
  const params: Record<string, string> = {
    categoryId: String(FLAT_CATEGORY), locationId: String(locationId), adType: "OFFERED",
    sortType: SORT_TYPES[q.sort], page: String(page), size: String(PAGE_SIZE),
  };
  if (q.radius_km) params.distance = String(q.radius_km);
  if (q.price_min !== null) params.minPrice = String(q.price_min);
  if (q.price_max !== null) params.maxPrice = String(q.price_max);
  if (q.keyword && q.keyword.trim()) params.q = q.keyword.trim();
  if (q.seller_type in POSTER_TYPES) params.posterType = POSTER_TYPES[q.seller_type];
  if (q.size_min_m2 !== null) params[`attr[${PREFIX}qm]`] = `${part(q.size_min_m2)},`;
  if (q.rooms_min !== null || q.rooms_max !== null) params[`attr[${PREFIX}zimmer]`] = `${part(q.rooms_min)},${part(q.rooms_max)}`;
  if (q.furnished !== null) params[`attr[${PREFIX}furnished]`] = q.furnished ? "true" : "false";
  return params;
}

export function unsupported(q: SearchQuery): string[] {
  const notes: string[] = [];
  if (q.lease !== "any") notes.push("kleinanzeigen has no lease-type filter; lease was ignored, check each ad");
  if (q.property_types.includes("shared_room") || q.property_types.includes("house")) {
    notes.push("kleinanzeigen search covers the flat rental category only; shared rooms and houses were not searched");
  }
  return notes;
}

function value(node: unknown, ...path: string[]): string | number | null {
  let current: unknown = node;
  for (const key of path) current = isObject(current) ? current[key] : undefined;
  if (isObject(current)) current = current.value;
  return typeof current === "string" || typeof current === "number" ? current : null;
}

function text(node: unknown, path: string[], limit = 500): string {
  const found = value(node, ...path);
  return found === null ? "" : unescape(String(found)).trim().slice(0, limit);
}

function amount(found: unknown): number | null {
  if (found === null || found === undefined || String(found).trim() === "") return null;
  const parsed = Number(found);
  return Number.isFinite(parsed) ? parsed : null;
}

function euro(found: unknown): number | null {
  const parsed = amount(found);
  return parsed === null ? null : Math.round(parsed);
}

function attributes(ad: Json): Map<string, Attribute> {
  const listed = isObject(ad.attributes) ? ad.attributes.attribute : null;
  const found = new Map<string, Attribute>();
  for (const item of Array.isArray(listed) ? listed : []) {
    if (!isObject(item) || typeof item.name !== "string") continue;
    const first = Array.isArray(item.value) && isObject(item.value[0]) ? item.value[0] : {};
    const name = item.name.startsWith(PREFIX) ? item.name.slice(PREFIX.length) : item.name;
    found.set(name, {
      value: first.value ?? null, shown: first["localized-label"] ?? null, label: item["localized-label"] ?? null,
      unit: typeof item.unit === "string" ? item.unit : "", type: item.type,
    });
  }
  return found;
}

function publicUrl(ad: Json, adId: string): string {
  for (const link of Array.isArray(ad.link) ? ad.link : []) {
    if (isObject(link) && link.rel === "self-public-website" && typeof link.href === "string" && link.href.startsWith(`${WEB}/`)) {
      return link.href;
    }
  }
  return `${WEB}/s-anzeige/${adId}`;
}

function photos(ad: Json): string[] {
  const pictures = isObject(ad.pictures) ? ad.pictures.picture : null;
  const found: string[] = [];
  for (const picture of (Array.isArray(pictures) ? pictures : []).slice(0, MAX_PHOTOS)) {
    const links = isObject(picture) && Array.isArray(picture.link) ? picture.link.filter(isObject) : [];
    for (const size of PHOTO_SIZES) {
      const href = links.find((link) => link.rel === size)?.href;
      if (typeof href !== "string") continue;
      if (href.startsWith("https://img.kleinanzeigen.de/")) found.push(href);
      break;
    }
  }
  return found;
}

function coordinates(ad: Json): string | null {
  const latitude = amount(value(ad, "ad-address", "latitude"));
  const longitude = amount(value(ad, "ad-address", "longitude"));
  return latitude !== null && longitude !== null ? `${latitude.toFixed(6)},${longitude.toFixed(6)}` : null;
}

function plain(raw: string): string {
  const lines = raw.slice(0, MAX_DESCRIPTION * 2).replace(/<br\s*\/?>/g, "\n");
  return unescape(replaceTags(lines, " ")).replace(/[ \t]+/g, " ").trim().slice(0, MAX_DESCRIPTION);
}

function available(attribute: Attribute | undefined): string | null {
  const found = attribute && attribute.value ? String(attribute.value) : "";
  return /^\d{4}-\d{2}(-\d{2})?$/.test(found) ? found : null;
}

function viewing(attribute: Attribute | undefined): boolean | null {
  return !attribute || attribute.value === null ? null : attribute.value === "ja";
}

const area = (ad: Json): string =>
  [text(ad, ["ad-address", "zip-code"], 10), text(ad, ["ad-address", "state"], 80)].filter(Boolean).join(" ");

function streetWithArea(street: string, place: string, zip: string): string {
  if (!street) return place;
  if (!place || (zip && street.includes(zip))) return street;
  return `${street}, ${place}`;
}

export function card(ad: Json): Card | null {
  const adId = String(ad.id ?? "");
  if (!/^\d{6,12}$/.test(adId)) return null;
  const found = attributes(ad);
  return {
    site: NAME, id: adId, url: publicUrl(ad, adId), title: text(ad, ["title"], 300), location: area(ad),
    price_eur: euro(value(ad, "price", "amount")),
    size_m2: amount(found.get("qm")?.value), rooms: amount(found.get("zimmer")?.value),
    property_type: visible(String(found.get("wohnungstyp")?.shown ?? "")).slice(0, 60),
    available_from: available(found.get("verfuegbardate")),
    online_viewing: viewing(found.get("online_tour")),
  };
}

function parse(textBody: string): unknown {
  try {
    return JSON.parse(textBody);
  } catch {
    throw new ApiUnavailable("kleinanzeigen app API did not answer with JSON");
  }
}

export function parseCards(body: unknown): Card[] {
  const holder = isObject(body) ? body[`${NS}ads`] : null;
  const ads = isObject(holder) && isObject(holder.value) ? holder.value.ad : null;
  if (!Array.isArray(ads)) throw new ApiUnavailable("kleinanzeigen app API returned an unexpected search answer");
  return ads.filter(isObject).map(card).filter((c): c is Card => c !== null);
}

export function parseAd(body: unknown): Record<string, unknown> {
  const holder = isObject(body) ? body[`${NS}ad`] : null;
  const ad = isObject(holder) ? holder.value : null;
  if (!isObject(ad) || !/^\d{6,12}$/.test(String(ad.id ?? ""))) {
    throw new ApiUnavailable("kleinanzeigen app API returned an unexpected ad answer");
  }
  const adId = String(ad.id);
  const found = attributes(ad);
  const details: Record<string, string> = {};
  const features: string[] = [];
  for (const item of found.values()) {
    const label = visible(String(item.label ?? "")).slice(0, 80);
    if (!label || item.value === null) continue;
    if (item.type === "BOOLEAN") {
      if (item.value === "true") features.push(label);
      continue;
    }
    const unit = item.unit === label ? "" : item.unit;
    details[label] = visible(`${item.shown ?? item.value} ${unit}`.trim()).slice(0, 200);
  }
  const poster = String(value(ad, "poster-type") ?? "");
  const badges = isObject(ad.userBadges) && Array.isArray(ad.userBadges.badges) ? ad.userBadges.badges.filter(isObject) : [];
  const price = euro(value(ad, "price", "amount"));
  return {
    site: NAME, id: adId, url: publicUrl(ad, adId), title: text(ad, ["title"], 300),
    unavailable: value(ad, "ad-status") !== "ACTIVE",
    address: streetWithArea(text(ad, ["ad-address", "street"]), area(ad), text(ad, ["ad-address", "zip-code"], 10)),
    coordinates: coordinates(ad),
    costs: {
      headline_price_eur: price, cold_rent_eur: price,
      warm_rent_eur: euro(found.get("warmmiete")?.value), extra_costs_eur: euro(found.get("nebenkosten")?.value),
      heating_costs_eur: euro(found.get("heizkosten")?.value), deposit_eur: euro(found.get("kaution")?.value),
    },
    size_m2: amount(found.get("qm")?.value), rooms: amount(found.get("zimmer")?.value),
    furnished: found.get("furnished")?.value === "true" ? "furnished_or_partly" : null,
    available_from: available(found.get("verfuegbardate")),
    online_viewing: viewing(found.get("online_tour")),
    posted: String(value(ad, "start-date-time") ?? "").slice(0, 10) || null,
    features, details,
    description: plain(String(value(ad, "description") ?? "")),
    photos: photos(ad),
    seller: {
      name: text(ad, ["contact-name"], 200),
      kind: poster === "PRIVATE" ? "private" : poster === "COMMERCIAL" ? "commercial" : null,
      member_since: String(value(ad, "user-since-date-time") ?? "").slice(0, 10) || null,
      badges: badges.slice(0, 10).filter((b) => String(b.level ?? "0") !== "0")
        .map((b) => `${visible(String(b.name)).slice(0, 40)}: level ${visible(String(b.level)).slice(0, 4)}`),
    },
    source: "app_api",
  };
}

async function get(api: Session, path: string, params: Record<string, string> | null, allowMissing = false): Promise<unknown> {
  const url = `${API}${path}${params ? `?${new URLSearchParams(params)}` : ""}`;
  let response;
  try {
    response = await api.get(url, 0);
  } catch (error) {
    if (error instanceof SiteError) throw new ApiUnavailable(error.message);
    throw error;
  }
  if (allowMissing && [404, 410].includes(response.status)) return null;
  if (response.status === 426) throw new ApiUnavailable("kleinanzeigen app API wants a newer app version; set KA_APP_VERSION");
  if ([403, 429].includes(response.status)) {
    throw new SiteBlocked(`kleinanzeigen app API answered HTTP ${response.status}; stop and wait before trying again`);
  }
  if (response.status !== 200) throw new ApiUnavailable(`kleinanzeigen app API answered HTTP ${response.status}`);
  return parse(response.text);
}

export async function searchPage(api: Session, locationId: number, q: SearchQuery, page: number): Promise<Card[]> {
  return parseCards(await get(api, "/ads.json", searchParams(locationId, q, page)));
}

export async function listing(api: Session, adId: string): Promise<Record<string, unknown> | null> {
  if (!/^\d{6,12}$/.test(adId)) throw new ApiUnavailable("no numeric ad id");
  const body = await get(api, `/ads/${adId}.json`, null, true);
  return body === null ? null : parseAd(body);
}
