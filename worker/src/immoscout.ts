import type { Card, PropertyType, SearchQuery, SiteSearch, SlugStore } from "./query";
import { CaptchaRequired, Session, SiteBlocked, SiteError, type Page, type SessionOptions } from "./web";

export const NAME = "immoscout";
export const HOST = "www.immobilienscout24.de";
export const BASE = `https://${HOST}`;
export const API_HOST = "api.mobile.immobilienscout24.de";
export const API = `https://${API_HOST}`;
export const SEARCH_USER_AGENT = "ImmoScout_28.9_27.2_._";
export const EXPOSE_USER_AGENT = "ImmoScout_27.3_26.0_._";
const PAGE_SIZE = 25;
const MAX_PHOTOS = 30;
const MAX_TEXT = 40000;
const MAX_MATCHES = 25;
const PLACE_QUERY = /^[\p{L}\p{N}][\p{L}\p{N} .,()'-]*$/u;
const AD_ID = /^\d{6,12}$/;
const FLAT_TYPES: PropertyType[] = ["flat", "one_room_flat"];
const SORTING = { newest: "-firstactivation", price_asc: "price" };
const CHALLENGE = /awswaf|captcha|challenge\.js|kein roboter/i;
const BLOCK_HELP = "immobilienscout24 answered with a bot check or a block. Do not retry; this server never solves captchas. "
  + "Wait before searching this site again.";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, limit = 500): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const session = (options: SessionOptions = {}): Session =>
  new Session(NAME, API_HOST, { ...options, userAgent: SEARCH_USER_AGENT, headers: { Accept: "application/json" }, botCheck: CHALLENGE });

export function germanNumber(value: string): number | null {
  const m = /-?\d+(?:[.,]\d+)*/.exec(value.replace(/\s/g, ""));
  if (!m) return null;
  const raw = m[0];
  const normal = /,/.test(raw) ? raw.replace(/\./g, "").replace(",", ".") : /^\d{1,3}(\.\d{3})+$/.test(raw) ? raw.replace(/\./g, "") : raw;
  const parsed = Number(normal);
  return Number.isFinite(parsed) ? parsed : null;
}

const euros = (value: string): number | null => {
  const found = germanNumber(value);
  return found === null ? null : Math.round(found);
};

export function germanDate(value: string): string | null {
  const m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(value);
  if (!m) return value.trim() || null;
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

const decimal = (value: number | null): string => (value === null ? "" : Number.isInteger(value) ? `${value}.0` : String(value));

const range = (low: number | null, high: number | null): string | null =>
  low === null && high === null ? null : `${decimal(low)}-${decimal(high)}`;

export function searchParams(geocode: string, q: SearchQuery, page: number): URLSearchParams {
  const params = new URLSearchParams({
    searchType: "region", realestatetype: "apartmentrent", geocodes: geocode, pricetype: "calculatedtotalrent",
    sorting: SORTING[q.sort], exclusioncriteria: "swapflat", pagenumber: String(page), pagesize: String(PAGE_SIZE),
  });
  const price = range(q.price_min, q.price_max);
  if (price) params.set("price", price);
  const space = range(q.size_min_m2, null);
  if (space) params.set("livingspace", space);
  const rooms = range(q.rooms_min, q.rooms_max);
  if (rooms) params.set("numberofrooms", rooms);
  return params;
}

export const searchUrl = (geocode: string, q: SearchQuery, page = 1): string => `${API}/search/list?${searchParams(geocode, q, page)}`;

export function unsupported(q: SearchQuery): string[] {
  const notes = ["immobilienscout24 prices filter on the total rent; the card shows the price the site prints, get_listing has the breakdown",
    "immobilienscout24 has no furnished filter for flats; read furnished from get_listing",
    "cards with contact=plus_only ask the contacter to hold a MieterPlus membership; contact_listing still tries them, and immobilienscout24 rejects the send if the account is not eligible",
    "immobilienscout24 reading, replying in a conversation and first contact on a new ad all work through this server; first contact needs ImmoScout24's app sign-in, which the secure browser window or the email sign-in on the account_login page gives, and the cookie upload alone gives reading and replying"];
  if (q.furnished !== null) notes.push("furnished was ignored");
  if (q.lease !== "any") notes.push("immobilienscout24 has no lease-type filter; lease was ignored, check each ad");
  if (q.keyword) notes.push("keyword was ignored on immobilienscout24");
  if (q.seller_type !== "any") notes.push("seller_type was ignored on immobilienscout24");
  if (q.radius_km) notes.push("immobilienscout24 searches the whole region of the geocode; radius_km was ignored");
  if (q.property_types.some((t) => !FLAT_TYPES.includes(t))) notes.push("immobilienscout24 is searched for flats only; other property types were ignored");
  return notes;
}

export function validGeocode(value: string): boolean {
  return /^\/de(?:\/[a-z0-9-]{1,80}){1,4}$/.test(value);
}

function checkPage(page: Page, what: string): unknown {
  if (CHALLENGE.test(page.text.slice(0, 4000)) && !page.text.trimStart().startsWith("{")) throw new CaptchaRequired(BLOCK_HELP);
  if ([403, 429].includes(page.status)) throw new SiteBlocked(`immobilienscout24 ${what} answered HTTP ${page.status}. ${BLOCK_HELP}`);
  if (page.status !== 200) throw new SiteError(`immobilienscout24 ${what} answered HTTP ${page.status}`);
  try {
    return JSON.parse(page.text);
  } catch {
    throw new SiteBlocked(`immobilienscout24 ${what} answered with an unreadable page`);
  }
}

export function card(item: unknown): Card | null {
  if (!isObject(item) || !isObject(item.item)) return null;
  const ad = item.item;
  const id = typeof ad.id === "string" || typeof ad.id === "number" ? String(ad.id) : "";
  if (!AD_ID.test(id)) return null;
  let price: number | null = null;
  let size: number | null = null;
  let rooms: number | null = null;
  for (const attribute of list(ad.attributes)) {
    const value = isObject(attribute) ? text(attribute.value, 60) : "";
    if (/€/.test(value) && price === null) price = euros(value);
    else if (/m²/.test(value) && size === null) size = germanNumber(value);
    else if (/Zi/.test(value) && rooms === null) rooms = germanNumber(value);
  }
  const paywall = isObject(ad.paywallListing) && ad.paywallListing.isActive === true;
  return {
    site: NAME, id, url: `${BASE}/expose/${id}`, title: text(ad.title, 300),
    location: isObject(ad.address) ? text(ad.address.line, 300) : "",
    price_eur: price, size_m2: size, rooms, property_type: "", available_from: null, available_until: null, fixed_term: null,
    provider: ad.isPrivate === true ? "privat" : "", online_viewing: null, contact: paywall ? "plus_only" : null,
  };
}

export function parseCards(body: unknown): { cards: Card[]; pages: number } {
  const items = isObject(body) ? list(body.resultListItems) : [];
  const cards: Card[] = [];
  for (const item of items) {
    if (isObject(item) && item.type !== "EXPOSE_RESULT") continue;
    const found = card(item);
    if (found) cards.push(found);
  }
  const pages = isObject(body) && typeof body.numberOfPages === "number" ? body.numberOfPages : 1;
  return { cards, pages };
}

export async function search(api: Session, geocode: string, q: SearchQuery): Promise<SiteSearch> {
  if (!validGeocode(geocode)) throw new SiteError("immoscout_geocode must be a path such as /de/berlin/berlin. Find it with find_immoscout_location.");
  const notes = unsupported(q);
  if (!q.property_types.some((t) => FLAT_TYPES.includes(t))) return { cards: [], search_url: null, pages_fetched: 0, notes };
  const cards: Card[] = [];
  const seen = new Set<string>();
  let fetched = 0;
  for (let page = 1; page <= q.pages; page++) {
    const body = checkPage(await api.post(searchUrl(geocode, q, page), { supportedResultListTypes: [], userData: {} }), "search");
    fetched += 1;
    const found = parseCards(body);
    for (const c of found.cards.filter((c) => !seen.has(c.id))) {
      seen.add(c.id);
      cards.push(c);
    }
    if (page >= found.pages || !found.cards.length) break;
  }
  return { cards, search_url: `${BASE}/Suche/de${geocode.slice(3)}/wohnung-mieten`, pages_fetched: fetched, notes };
}

interface Attribute {
  label: string;
  text: string;
  type: string;
}

function attributes(sections: Json[]): Attribute[] {
  const found: Attribute[] = [];
  for (const section of sections) {
    if (section.type !== "ATTRIBUTE_LIST" && section.type !== "TOP_ATTRIBUTES") continue;
    for (const attribute of list(section.attributes)) {
      if (!isObject(attribute)) continue;
      const label = text(attribute.label, 120).replace(/:$/, "").trim();
      if (label) found.push({ label, text: text(attribute.text, 300), type: text(attribute.type, 20) });
    }
  }
  return found;
}

function pick(found: Attribute[], pattern: RegExp): string {
  return found.find((a) => a.type === "TEXT" && pattern.test(a.label))?.text ?? "";
}

function furnishing(found: Attribute[]): "furnished" | "partly_furnished" | "furnished_or_partly" | "unfurnished" | null {
  for (const a of found) {
    const words = `${a.label} ${a.text}`.toLowerCase();
    if (!/möbliert|möblierung/.test(words)) continue;
    if (/teilmöbliert|teilweise/.test(words)) return "partly_furnished";
    if (/unmöbliert|^nein$/.test(words) || a.text.toLowerCase() === "nein") return "unfurnished";
    return "furnished";
  }
  return null;
}

export function parseExpose(body: unknown, adId: string): Record<string, unknown> {
  const root = isObject(body) ? body : {};
  const sections = list(root.sections).filter(isObject);
  const header = isObject(root.header) ? root.header : {};
  const contact = isObject(root.contact) ? root.contact : {};
  const found = attributes(sections);
  const details: Record<string, string> = {};
  const features: string[] = [];
  for (const a of found) {
    if (a.type === "CHECK") features.push(a.label);
    else if (a.type === "TEXT" && a.text && !(a.label in details)) details[a.label] = a.text;
  }
  const texts: Record<string, string> = {};
  let title = "";
  let address = "";
  let coordinates: string | null = null;
  const photos: string[] = [];
  let seller = { name: "", kind: null as "private" | "commercial" | null };
  let plusTag = false;
  for (const section of sections) {
    if (section.type === "TITLE") title = text(section.title, 300);
    if (section.type === "TEXT_AREA") {
      const heading = text(section.title, 80) || "Text";
      const body = typeof section.text === "string" ? section.text.trim().slice(0, MAX_TEXT) : "";
      if (body) texts[heading] = body;
    }
    if (section.type === "MAP") {
      address = [text(section.addressLine1, 200), text(section.addressLine2, 200)].filter(Boolean).join(", ");
      const where = isObject(section.location) ? section.location : {};
      if (typeof where.lat === "number" && typeof where.lng === "number") coordinates = `${where.lat.toFixed(6)},${where.lng.toFixed(6)}`;
    }
    if (section.type === "MEDIA") {
      for (const media of list(section.media)) {
        if (isObject(media) && media.type === "PICTURE" && typeof media.fullImageUrl === "string" && photos.length < MAX_PHOTOS) photos.push(media.fullImageUrl);
      }
    }
    if (section.type === "AGENTS_INFO") {
      const company = text(section.company, 200);
      seller = { name: company || text(section.name, 200), kind: company ? "commercial" : null };
    }
    if (section.type === "PAYWALL_LISTING_TAG") plusTag = true;
  }
  const premium = contact.premiumProfileRequiredForContacting === true || contact.premiumProfileRequiredForContacting === "true";
  const highlighted = sections.find((s) => s.type === "TOP_ATTRIBUTES");
  const headline = highlighted ? list(highlighted.attributes).find((a) => isObject(a) && a.highlighted === true) : undefined;
  const available = pick(found, /^bezugsfrei ab/i);
  const description = Object.entries(texts).map(([heading, body]) => `${heading}:\n${body}`).join("\n\n");
  return {
    site: NAME, id: adId, url: `${BASE}/expose/${adId}`, title,
    unavailable: typeof header.publicationState === "string" ? header.publicationState !== "active" : false,
    address, coordinates,
    costs: {
      headline_price_eur: isObject(headline) ? euros(text(headline.text, 60)) : null,
      cold_rent_eur: euros(pick(found, /^kaltmiete/i)),
      warm_rent_eur: euros(pick(found, /^gesamtmiete/i) || pick(found, /^warmmiete/i)),
      extra_costs_eur: euros(pick(found, /^nebenkosten$/i)),
      heating_costs_eur: euros(pick(found, /^heizkosten$/i)),
      other_costs_eur: null,
      deposit_eur: euros(pick(found, /^kaution/i)),
      buyout_eur: euros(pick(found, /ablöse/i)),
    },
    size_m2: germanNumber(pick(found, /^wohnfläche/i)),
    rooms: germanNumber(pick(found, /^zimmer/i)),
    furnished: furnishing(found),
    available_from: available ? germanDate(available) : null,
    available_until: null, fixed_term: null, online_viewing: null, posted: null,
    features, details, sections: texts, description, photos, source: "app_api",
    seller: { name: seller.name, kind: seller.kind, member_since: null, ads_online: null, badges: [] },
    contact: premium || plusTag ? "plus_only" : "free",
  };
}

const gone = (adId: string): Record<string, unknown> => ({
  site: NAME, id: adId, url: `${BASE}/expose/${adId}`, title: "", unavailable: true, address: "", coordinates: null,
  costs: {}, description: "", source: "app_api", seller: {}, contact: null,
});

export async function listing(api: Session, adId: string): Promise<Record<string, unknown>> {
  if (!AD_ID.test(adId)) throw new SiteError("The ImmoScout24 ad id must be numeric.");
  const page = await api.get(`${API}/expose/${adId}`, 0, { headers: { "User-Agent": EXPOSE_USER_AGENT } });
  if ([404, 410].includes(page.status)) return gone(adId);
  return parseExpose(checkPage(page, "ad"), adId);
}

export type GeoMatch = {
  geocode: string;
  name: string;
  parent: string;
  type: string;
};

export function parseGeo(body: unknown): GeoMatch[] {
  const matches: GeoMatch[] = [];
  for (const result of isObject(body) ? list(body.results) : []) {
    if (!isObject(result)) continue;
    const geocode = text(result.geopath, 200);
    if (!validGeocode(geocode) || (result.searchType !== undefined && result.searchType !== "region")) continue;
    matches.push({ geocode, name: text(result.displayName, 120), parent: text(result.parentName, 120), type: text(result.type, 40) });
    if (matches.length >= MAX_MATCHES) break;
  }
  return matches;
}

function readGeo(cached: string | null): GeoMatch[] | null {
  if (!cached) return null;
  try {
    const found: unknown = JSON.parse(cached);
    if (!Array.isArray(found)) return null;
    const valid = found.every((m) => isObject(m) && typeof m.geocode === "string" && validGeocode(m.geocode) && typeof m.name === "string");
    return valid ? (found as GeoMatch[]).slice(0, MAX_MATCHES) : null;
  } catch {
    return null;
  }
}

export async function findLocations(api: Session, cache: SlugStore, query: string): Promise<GeoMatch[]> {
  const wanted = query.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!PLACE_QUERY.test(wanted)) throw new SiteError("immobilienscout24 location lookup takes a place name or postcode: letters, digits, spaces and . , ( ) ' - only");
  const key = `immoscout.geo.${wanted.toLowerCase()}`;
  const cached = readGeo(await cache.get(key));
  if (cached) return cached;
  const page = await api.get(`${API}/geo/autocomplete?${new URLSearchParams({ nextgen: "true", i: wanted })}`, 0);
  const matches = parseGeo(checkPage(page, "location lookup"));
  await cache.put(key, JSON.stringify(matches));
  return matches;
}
