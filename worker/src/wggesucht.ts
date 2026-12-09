import type { Card, PropertyType, SearchQuery, SiteSearch, SlugStore } from "./query";
import { absoluteUrl, dropElements, replaceTags, isoDate, isoMonth, unescape } from "./textutil";
import { CaptchaRequired, Session, SiteBlocked, SiteError, type Page, type SessionOptions } from "./web";

export const NAME = "wggesucht";
export const HOST = "www.wg-gesucht.de";
export const BASE = `https://${HOST}`;
const IMAGE_BASE = "https://img.wg-gesucht.de";
const CATEGORY_IDS: Record<PropertyType, number> = { shared_room: 0, one_room_flat: 1, flat: 2, house: 3 };
const RENT_TYPE_IDS: Record<string, number> = { temporary: 1, permanent: 2 };
const SORT_COLUMNS = { newest: 0, price_asc: 1 };
const FURNISHED_WORDS = [["teilmöbliert", "partly_furnished"], ["unmöbliert", "unfurnished"], ["möbliert", "furnished"]];
const MAX_REDIRECTS = 2;
const MAX_CITIES = 25;
const CITY_QUERY = /^[\p{L}\p{N}][\p{L}\p{N} .()'-]*$/u;
const MAX_PHOTOS = 30;
const OFFER_FEATURES: Record<string, string> = {
  balcony: "Balkon", terrace: "Terrasse", garden: "Garten", shared_garden: "Gartenmitbenutzung", cellar: "Keller",
  attic: "Dachboden", bike_cellar: "Fahrradkeller", elevator: "Aufzug", dishwasher: "Spülmaschine",
  washing_machine: "Waschmaschine", bath: "Badewanne", shower: "Dusche", guest_toilet: "Gäste-WC",
  pets_allowed: "Haustiere erlaubt", underfloor_heating: "Fußbodenheizung", green_energy: "Ökostrom",
  flatshare_friendly: "WG-geeignet", offer_in_exchange: "Tauschangebot",
};
const OFFER_DETAILS: Record<string, string> = {
  floor_level: "floor_level", house_type: "house_type", rent_type: "rent_type", category: "category",
  public_transport_in_minutes: "public_transport_minutes", date_edited: "edited", district_custom: "district",
  energy_efficiency_class: "energy_class", energy_building_year: "building_year", heating: "heating",
  kitchen_availability: "kitchen", parking_option: "parking", handicap_accessible: "accessible",
  schufa_option: "schufa_requested",
};
const OFFER_TEXTS = [["freetext_property_description", "Wohnung"], ["freetext_area_description", "Lage"],
  ["freetext_flatshare", "WG-Leben"], ["freetext_other", "Sonstiges"]];
const CARD_CLASS = 'class="wgg-list-card offer_list_item';
const CARD_LEAD = 2000;
const LABEL_TRIES = 20;
const LABEL_WINDOW = 700;
const CAPTCHA_HELP = "wg-gesucht is showing a captcha or blocked this server's IP address. Do not retry; this server never "
  + "solves captchas. Wait before searching this site again.";

export const session = (options: SessionOptions = {}): Session =>
  new Session(NAME, HOST, { botCheck: /cuba|captcha/i, ...options });

async function get(web: Session, url: string, allowMissing = false): Promise<Page> {
  const response = await web.get(url, MAX_REDIRECTS);
  if (response.status === 200 || (allowMissing && [404, 410].includes(response.status))) return response;
  if ([403, 429].includes(response.status)) throw new CaptchaRequired(CAPTCHA_HELP);
  throw new SiteBlocked(`wg-gesucht answered HTTP ${response.status}`);
}

const categories = (q: SearchQuery): number[] =>
  [...new Set(q.property_types)].map((t) => CATEGORY_IDS[t]).sort((a, b) => a - b);

function queryString(cityId: number, q: SearchQuery): string {
  const pairs: [string, string | number][] = [["offer_filter", 1], ["city_id", cityId], ["sort_column", SORT_COLUMNS[q.sort]],
    ["sort_order", 0], ["noDeact", 1]];
  for (const c of categories(q)) pairs.push(["categories[]", c]);
  if (q.lease in RENT_TYPE_IDS) pairs.push(["rent_types[]", RENT_TYPE_IDS[q.lease]]);
  const ranges: [string, number | null][] = [["rMin", q.price_min], ["rMax", q.price_max], ["sMin", q.size_min_m2],
    ["rmMin", q.rooms_min], ["rmMax", q.rooms_max]];
  for (const [key, value] of ranges) if (value !== null) pairs.push([key, value]);
  if (q.furnished !== null) pairs.push(["fur", q.furnished ? 1 : 2]);
  return new URLSearchParams(pairs.map(([key, value]) => [key, String(value)])).toString();
}

export function searchUrl(cityId: number, q: SearchQuery, page = 0, prefix: string | null = null): string {
  const path = prefix || `/wohnungen-in-Stadt.${cityId}.${categories(q).join("+")}.1`;
  return `${BASE}${path}.${page}.html?${queryString(cityId, q)}`;
}

export function unsupported(q: SearchQuery): string[] {
  const notes: string[] = [];
  if (q.keyword) notes.push("wg-gesucht has no free-text search; keyword was ignored");
  if (q.seller_type !== "any") notes.push("wg-gesucht cannot filter by seller type; seller_type was ignored");
  if (q.radius_km) notes.push("wg-gesucht searches a whole city; radius_km was ignored");
  return notes;
}

function cardStarts(pageHtml: string): number[] {
  const starts: number[] = [];
  let from = 0;
  for (;;) {
    const at = pageHtml.indexOf(CARD_CLASS, from);
    if (at < 0) break;
    const lead = pageHtml.slice(Math.max(0, at - CARD_LEAD), at);
    const open = lead.lastIndexOf("<a");
    if (open >= 0 && !lead.slice(open).includes(">")) starts.push(at - lead.length + open);
    from = at + CARD_CLASS.length;
  }
  return starts;
}

export function parseList(pageHtml: string): Card[] {
  const starts = cardStarts(pageHtml);
  const cards: Card[] = [];
  starts.forEach((start, n) => {
    const chunk = pageHtml.slice(start, starts[n + 1] ?? pageHtml.length);
    const head = chunk.slice(0, 600);
    const adId = /data-id="(\d{1,20})"/.exec(head);
    if (!adId) return;
    const title = /aria-label="([^"]*)"/.exec(head);
    const href = /href="([^"]+)"/.exec(head);
    const cleaned = dropElements(chunk, ["script", "svg"]);
    const parts = unescape(replaceTags(cleaned, "|")).split("|").map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
    const joined = parts.join(" | ");
    const price = /(?<!\d)(\d{1,7}) €/.exec(joined);
    const size = /(?<!\d)(\d{1,6}) m²/.exec(joined);
    const dates = joined.split("Verfügbar:")[0].match(/\d\d\.\d\d\.\d{4}/g) ?? [];
    const kind = parts.find((p) => /^(\d+(?:[.,]\d)?-Zimmer-Wohnung|Wohnung|WG-Zimmer|Haus)$/.test(p)) ?? "";
    const rooms = /^(\d+(?:[.,]\d)?)-Zimmer-Wohnung/.exec(kind);
    const map = parts.indexOf("map");
    const pin = parts.indexOf("location_on");
    const located = map >= 0 && pin >= 0 && pin + 1 < parts.length;
    const district = located ? parts.slice(map + 1, map + 3).join(" ") : "";
    const street = located ? parts[pin + 1] : "";
    const named = /class="card-subtitle user-name" title="([^"]*)"/.exec(chunk);
    let provider = named ? unescape(named[1]).trim() : "";
    const calendar = parts.indexOf("calendar_today");
    if (!provider && calendar >= 0) {
      provider = parts.slice(calendar + 1, calendar + 6).filter((p) => !/^([\d.\s-]+|[a-z_]+|Online:.*)$/.test(p)).slice(0, 3).join(" ");
    }
    cards.push({
      site: NAME, id: adId[1],
      url: (href && absoluteUrl(href[1], BASE)) || `${BASE}/${adId[1]}.html`,
      title: title ? unescape(title[1]) : "", property_type: kind,
      location: `${district}, ${street}`.replace(/^[, ]+|[, ]+$/g, ""),
      price_eur: price ? parseInt(price[1], 10) : null,
      size_m2: size ? parseFloat(size[1]) : null,
      rooms: rooms ? parseFloat(rooms[1].replace(",", ".")) : null,
      available_from: dates.length ? isoDate(dates[0]) : null,
      available_until: dates.length > 1 ? isoDate(dates[1]) : null,
      fixed_term: dates.length > 1,
      provider,
      online_viewing: chunk.includes('alt="Online-Besichtigung"') ? true : null,
    });
  });
  return cards;
}

export async function search(web: Session, slugs: SlugStore, cityId: number, q: SearchQuery): Promise<SiteSearch> {
  const result: SiteSearch = { cards: [], search_url: null, pages_fetched: 0, notes: unsupported(q) };
  const slugKey = `wggesucht.path.${cityId}.${categories(q).join("+")}`;
  let prefix = await slugs.get(slugKey);
  const seen = new Map<string, Card>();
  for (let page = 0; page < q.pages; page++) {
    const url = searchUrl(cityId, q, page, prefix);
    result.search_url ??= url;
    const response = await get(web, url);
    const finalPrefix = /^(\/.+)\.\d+\.html$/.exec(new URL(response.url).pathname);
    if (finalPrefix && finalPrefix[1] !== prefix) {
      prefix = finalPrefix[1];
      await slugs.put(slugKey, prefix);
    }
    result.pages_fetched += 1;
    const fresh = parseList(response.text).filter((c) => !seen.has(c.id));
    if (!fresh.length) break;
    for (const card of fresh) seen.set(card.id, card);
  }
  result.cards = [...seen.values()];
  return result;
}

export function parseListing(pageHtml: string, adId: string, statusCode = 200): Record<string, unknown> {
  const page = dropElements(pageHtml, ["script", "style", "svg"]);
  const text = unescape(replaceTags(page, "\n")).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n");
  const cut = text.indexOf("Ähnliche Anzeigen");
  const main = cut > 0 ? text.slice(0, cut) : text;
  const at = main.indexOf("Angaben zum Objekt");
  const propertyFacts = at >= 0 ? main.slice(at, at + 1500) : "";
  const furnished = FURNISHED_WORDS.find(([word]) => propertyFacts.includes(word))?.[1] ?? null;
  const amount = (pattern: RegExp): number | null => {
    const m = pattern.exec(main);
    return m ? parseInt(m[1].replaceAll(".", ""), 10) : null;
  };
  const amountNear = (label: string, pattern: RegExp): number | null => {
    let at = main.indexOf(label);
    for (let tries = 0; at >= 0 && tries < LABEL_TRIES; tries++) {
      const m = pattern.exec(main.slice(at, at + LABEL_WINDOW));
      if (m) return parseInt(m[1].replaceAll(".", ""), 10);
      at = main.indexOf(label, at + label.length);
    }
    return null;
  };
  const decimal = (pattern: RegExp): number | null => {
    const m = pattern.exec(main);
    return m ? parseFloat(m[1].replace(",", ".")) : null;
  };
  const address = /Adresse\s*\n\s*(.*?)\n\s*(\d{5} [^\n]*)/.exec(main);
  const since = /Mitglied seit\s*([A-Za-zäÄ]+ \d{4})/.exec(text);
  const availableFrom = /frei ab:\s*\n?\s*(\d\d\.\d\d\.\d{4})/.exec(main);
  const availableUntil = /frei bis:\s*\n?\s*(\d\d\.\d\d\.\d{4})/.exec(main);
  const title = /<title>(.*?)<\/title>/s.exec(page);
  const costsAt = main.indexOf("Kosten");
  let description = "";
  const d0 = page.indexOf('id="ad_description_text"');
  if (d0 >= 0) {
    const block = page.slice(d0, d0 + 40000);
    const segment = unescape(replaceTags(block.slice(block.indexOf(">") + 1), "\n"))
      .replace(/\n\s*\n+/g, "\n").replace(/[ \t]+/g, " ");
    description = segment.split("Benötigte Unterlagen")[0].trim();
  }
  const found = statusCode === 200;
  const sections: Record<string, string> = {};
  if (costsAt >= 0) sections.costs = main.slice(costsAt, costsAt + 1200);
  if (propertyFacts) sections.property = propertyFacts;
  return {
    site: NAME, id: adId, url: `${BASE}/${adId}.html`,
    title: title ? unescape(title[1]).trim() : "",
    unavailable: !found || main.includes("aktuell vermietet") || main.includes("momentan deaktiviert"),
    address: address ? `${address[1].trim()}, ${address[2].trim()}` : "",
    costs: {
      cold_rent_eur: amount(/(?<![\p{L}\p{N}_])Miete:\s*([\d.]{1,12})\s*€/u),
      warm_rent_eur: amount(/Gesamtmiete\s*:?\s*([\d.]{1,12})\s*€/),
      extra_costs_eur: amountNear("Nebenkosten:", /^Nebenkosten:.{0,600}?\s([\d.]{1,12})\s*€/s),
      other_costs_eur: amount(/Sonstige Kosten:\s*([\d.]{1,12})\s*€/),
      deposit_eur: amount(/Kaution:\s*([\d.]{1,12})\s*€/),
      buyout_eur: amount(/Ablösevereinbarung:\s*([\d.]{1,12})\s*€/),
    },
    size_m2: decimal(/Größe\s*:\s*([\d,]{1,10})\s*m²/), rooms: decimal(/Zimmer\s*:\s*([\d,]{1,6})/),
    furnished,
    available_from: availableFrom ? isoDate(availableFrom[1]) : null,
    available_until: availableUntil ? isoDate(availableUntil[1]) : null,
    fixed_term: found ? Boolean(availableUntil) : null,
    sections, description,
    seller: { member_since: since ? isoMonth(since[1]) : null },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function field(offer: Record<string, unknown>, key: string, limit = 300): string {
  const found = offer[key];
  if (typeof found !== "string" && typeof found !== "number") return "";
  return unescape(String(found)).trim().slice(0, limit);
}

function whole(offer: Record<string, unknown>, key: string): number | null {
  const found = field(offer, key, 12);
  return /^\d+$/.test(found) ? parseInt(found, 10) : null;
}

function positive(offer: Record<string, unknown>, key: string): number | null {
  const found = field(offer, key, 16).replace(",", ".");
  const parsed = found ? Number(found) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function day(offer: Record<string, unknown>, key: string): string | null {
  const found = isoDate(field(offer, key, 30));
  return found && !found.startsWith("0000") ? found : null;
}

export function parseOffer(offer: unknown, adId: string): Record<string, unknown> | null {
  if (!isObject(offer) || field(offer, "offer_id", 12) !== adId) return null;
  const user = isObject(offer.user_data) ? offer.user_data : {};
  const images = Array.isArray(offer.images) ? offer.images : [];
  const photos = images.slice(0, MAX_PHOTOS)
    .map((image) => (isObject(image) && typeof image.sized === "string" ? image.sized : ""))
    .filter((path) => /^media\/up\/[\w./-]+$/.test(path) && !path.includes(".."))
    .map((path) => `${IMAGE_BASE}/${path}`);
  const place = [field(offer, "postcode", 10), field(offer, "city_name", 80), field(offer, "district_custom", 80)].filter(Boolean).join(" ");
  const until = day(offer, "available_to_date");
  const latitude = positive(offer, "geo_latitude");
  const longitude = positive(offer, "geo_longitude");
  const created = field(user, "creation_date", 30);
  const commercial = !["", "0"].includes(field(user, "company_id", 12)) || field(user, "pro_user", 4) === "1";
  const furnished = field(offer, "furnished", 4) === "1" ? "furnished" : field(offer, "partly_furnished", 4) === "1" ? "partly_furnished" : null;
  const details: Record<string, string> = {};
  for (const [key, name] of Object.entries(OFFER_DETAILS)) {
    if (field(offer, key, 120)) details[name] = field(offer, key, 120);
  }
  return {
    site: NAME, id: adId, url: `${BASE}/${adId}.html`, title: field(offer, "offer_title"),
    unavailable: !["", "0"].includes(field(offer, "deactivated", 4)),
    address: [field(offer, "street", 120), place].filter(Boolean).join(", "),
    coordinates: latitude !== null && longitude !== null ? `${latitude.toFixed(6)},${longitude.toFixed(6)}` : null,
    costs: {
      cold_rent_eur: whole(offer, "rent_costs"), warm_rent_eur: whole(offer, "total_costs"),
      extra_costs_eur: whole(offer, "utility_costs"), other_costs_eur: whole(offer, "other_costs"),
      deposit_eur: whole(offer, "bond_costs"), buyout_eur: whole(offer, "equipment_costs"),
    },
    size_m2: positive(offer, "property_size"), rooms: positive(offer, "number_of_rooms"),
    furnished,
    available_from: day(offer, "available_from_date"), available_until: until, fixed_term: Boolean(until),
    online_viewing: field(offer, "online_tour", 4) === "1",
    posted: day(offer, "date_created"),
    features: Object.entries(OFFER_FEATURES).filter(([key]) => field(offer, key, 4) === "1").map(([, label]) => label),
    details,
    description: OFFER_TEXTS.filter(([key]) => field(offer, key, 20000))
      .map(([key, heading]) => `${heading}:\n${field(offer, key, 20000)}`).join("\n\n"),
    photos,
    seller: { name: field(user, "public_name", 200), kind: commercial ? "commercial" : "private",
      member_since: /^\d{4}-\d{2}/.test(created) ? created.slice(0, 7) : null },
    source: "json_api",
  };
}

async function listingJson(web: Session, adId: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await web.get(`${BASE}/api/public/offers/${adId}`, 0);
    return response.status === 200 ? parseOffer(JSON.parse(response.text), adId) : null;
  } catch (error) {
    if (error instanceof SiteError || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function listing(web: Session, urlOrId: string): Promise<Record<string, unknown>> {
  const m = /(?<!\d)(\d{6,12})(?!\d)/.exec(urlOrId.slice(0, 2048));
  if (!m) throw new SiteError("no wg-gesucht ad id in the given URL");
  const found = await listingJson(web, m[1]);
  if (found) return found;
  const response = await get(web, `${BASE}/${m[1]}.html`, true);
  return { ...parseListing(response.text, m[1], response.status), source: "website" };
}

export type CityMatch = {
  city_id: number;
  name: string;
  state: string;
  country_code: string;
};

export function parseCities(body: unknown): CityMatch[] {
  const embedded = isObject(body) && isObject(body._embedded) ? body._embedded : {};
  const cities = Array.isArray(embedded.cities) ? embedded.cities : [];
  const matches: CityMatch[] = [];
  for (const city of cities) {
    if (!isObject(city)) continue;
    const id = whole(city, "city_id");
    const name = field(city, "city_name", 120);
    if (id === null || id < 1 || !name) continue;
    const state = /\(([^()]*)\)$/.exec(field(city, "city_and_state", 240));
    matches.push({ city_id: id, name, state: state ? state[1].trim() : "", country_code: field(city, "country_code", 4).toLowerCase() });
    if (matches.length >= MAX_CITIES) break;
  }
  return matches;
}

function readCities(cached: string | null): CityMatch[] | null {
  if (!cached) return null;
  let found: unknown;
  try {
    found = JSON.parse(cached);
  } catch {
    return null;
  }
  if (!Array.isArray(found)) return null;
  const valid = found.every((m) => isObject(m) && Number.isInteger(m.city_id) && typeof m.name === "string"
    && typeof m.state === "string" && typeof m.country_code === "string");
  return valid ? (found as CityMatch[]).slice(0, MAX_CITIES) : null;
}

export async function findCities(web: Session, cache: SlugStore, query: string): Promise<CityMatch[]> {
  const wanted = query.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!CITY_QUERY.test(wanted)) throw new SiteError("wg-gesucht city lookup takes a city name: letters, digits, spaces, dots, brackets and hyphens only");
  const key = `wggesucht.cities.${wanted.toLowerCase()}`;
  const cached = readCities(await cache.get(key));
  if (cached) return cached;
  const response = await get(web, `${BASE}/api/location/cities/names/${encodeURIComponent(wanted)}`, true);
  let matches: CityMatch[] = [];
  if (response.status === 200) {
    try {
      matches = parseCities(JSON.parse(response.text));
    } catch {
      throw new SiteBlocked("wg-gesucht answered the city lookup with an unreadable page");
    }
  }
  await cache.put(key, JSON.stringify(matches));
  return matches;
}
