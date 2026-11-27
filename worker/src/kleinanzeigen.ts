import * as kaApi from "./kaApi";
import type { Card, SearchQuery, SiteSearch } from "./query";
import { absoluteUrl, dropElements, replaceTags, euro, isoDate, isoDateOrMonth, number, stripTags, unescape } from "./textutil";
import { Session, SiteBlocked, type SessionOptions } from "./web";

export const NAME = "kleinanzeigen";
export const HOST = "www.kleinanzeigen.de";
export const BASE = `https://${HOST}`;
const FLAT_CATEGORY = 203;
const MAX_REDIRECTS = 5;
const SORT_SEGMENTS = { newest: "sortierung:neuste", price_asc: "sortierung:preis" };
const SELLER_SEGMENTS: Record<string, string> = { private: "anbieter:privat", commercial: "anbieter:gewerblich" };

export const session = (options: SessionOptions = {}): Session => new Session(NAME, HOST, options);

const part = (value: number | null): string => (value === null ? "" : String(value));

const range = (low: number | null, high: number | null): string => `${part(low)}%2C${part(high)}`;

const quote = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function searchUrl(locationId: number, q: SearchQuery, page = 1): string {
  const words = (q.keyword ?? "").toLowerCase().split(/[\s/\\]+/).filter((word) => word && !/^\.+$/.test(word));
  if (q.furnished) words.push("moebliert");
  const segments = ["s-wohnung-mieten", "ort"];
  if (page > 1) segments.push(`seite:${page}`);
  if (q.seller_type in SELLER_SEGMENTS) segments.push(SELLER_SEGMENTS[q.seller_type]);
  segments.push(SORT_SEGMENTS[q.sort]);
  if (q.price_min !== null || q.price_max !== null) segments.push(`preis:${part(q.price_min)}:${part(q.price_max)}`);
  if (words.length) segments.push(quote(words.join("-")));
  let tail = `${words.length ? "k0" : ""}c${FLAT_CATEGORY}l${locationId}`;
  if (q.radius_km) tail += `r${q.radius_km}`;
  if (q.size_min_m2 !== null) tail += `+wohnung_mieten.qm_d:${range(q.size_min_m2, null)}`;
  if (q.rooms_min !== null || q.rooms_max !== null) tail += `+wohnung_mieten.zimmer_d:${range(q.rooms_min, q.rooms_max)}`;
  return `${BASE}/${segments.join("/")}/${tail}`;
}

export function unsupported(q: SearchQuery): string[] {
  const notes: string[] = [];
  if (q.furnished) notes.push("kleinanzeigen has no furnished filter; the keyword 'moebliert' was added to the search instead");
  if (q.furnished === false) notes.push("kleinanzeigen cannot filter for unfurnished flats; furnished=false was ignored");
  if (q.lease !== "any") notes.push("kleinanzeigen has no lease-type filter; lease was ignored, check each ad");
  if (q.property_types.includes("shared_room") || q.property_types.includes("house")) {
    notes.push("kleinanzeigen search covers the flat rental category only; shared rooms and houses were not searched");
  }
  return notes;
}

export function parseList(pageHtml: string): Card[] {
  const cards: Card[] = [];
  for (const raw of pageHtml.split("<article ").slice(1)) {
    const m = /data-adid="(\d{1,20})"\s{1,40}data-href="([^"]{1,600})"/.exec(raw.slice(0, 12000));
    const url = m ? absoluteUrl(m[2], BASE) : null;
    if (!m || !url) continue;
    const article = dropElements(raw.slice(0, 12000), ["script"]);
    const parts = unescape(replaceTags(article, "|")).split("|").map((p) => p.trim()).filter(Boolean);
    const location = parts.find((p) => /^\d{5} /.test(p)) ?? "";
    const price = /([\d.]{1,15}) €/.exec(parts.find((p) => /\d[\d.]{0,15} €/.test(p)) ?? "");
    const facts = parts.find((p) => p.includes("m²")) ?? "";
    const size = /([\d,]{1,10}) m²/.exec(facts);
    const rooms = /([\d,]{1,10}) Zi/.exec(facts);
    const title = /<h2[^>]*>(.*?)<\/h2>/s.exec(article) ?? /<h3[^>]*>(.*?)<\/h3>/s.exec(article);
    cards.push({
      site: NAME, id: m[1], url,
      title: title ? stripTags(title[1]) : "",
      location: location.replace(/\s+/g, " "),
      price_eur: price ? euro(price[1]) : null,
      size_m2: size ? number(size[1]) : null,
      rooms: rooms ? number(rooms[1]) : null,
      online_viewing: article.includes("Online-Besichtigung") ? true : null,
    });
  }
  return cards;
}

async function searchApi(api: Session, locationId: number, q: SearchQuery): Promise<SiteSearch> {
  const result: SiteSearch = { cards: [], search_url: searchUrl(locationId, q), pages_fetched: 0, notes: kaApi.unsupported(q) };
  if (!q.property_types.includes("flat") && !q.property_types.includes("one_room_flat")) return result;
  const seen = new Map<string, Card>();
  for (let page = 0; page < q.pages; page++) {
    const found = await kaApi.searchPage(api, locationId, q, page);
    result.pages_fetched += 1;
    const fresh = found.filter((c) => !seen.has(c.id));
    if (!fresh.length) break;
    for (const card of fresh) seen.set(card.id, card);
  }
  result.cards = [...seen.values()];
  return result;
}

export async function search(web: Session, locationId: number, q: SearchQuery, api?: Session): Promise<SiteSearch> {
  if (!api) return searchHtml(web, locationId, q);
  try {
    return await searchApi(api, locationId, q);
  } catch (error) {
    if (!(error instanceof kaApi.ApiUnavailable)) throw error;
    const result = await searchHtml(web, locationId, q);
    result.notes.push(`${error.message}; the website was read instead, with fewer fields per card`);
    return result;
  }
}

export async function searchHtml(web: Session, locationId: number, q: SearchQuery): Promise<SiteSearch> {
  const result: SiteSearch = { cards: [], search_url: null, pages_fetched: 0, notes: unsupported(q) };
  if (!q.property_types.includes("flat") && !q.property_types.includes("one_room_flat")) return result;
  const seen = new Map<string, Card>();
  for (let page = 1; page <= q.pages; page++) {
    const url = searchUrl(locationId, q, page);
    result.search_url ??= url;
    const response = await web.get(url, MAX_REDIRECTS);
    if (response.status !== 200) throw new SiteBlocked(`kleinanzeigen answered HTTP ${response.status} for the search page`);
    result.pages_fetched += 1;
    const fresh = parseList(response.text).filter((c) => !seen.has(c.id));
    if (!fresh.length) break;
    for (const card of fresh) seen.set(card.id, card);
  }
  result.cards = [...seen.values()];
  return result;
}

function furnishedLabel(features: string[]): string | null {
  const joined = features.join(" ").toLowerCase();
  if (joined.includes("möbliert/teilmöbliert")) return "furnished_or_partly";
  if (joined.includes("teilmöbliert")) return "partly_furnished";
  if (joined.includes("möbliert")) return "furnished";
  return null;
}

export function parseListing(pageHtml: string, url: string, statusCode = 200): Record<string, unknown> {
  const body = dropElements(pageHtml, ["script", "style"]);
  const details: Record<string, string> = {};
  for (const m of body.matchAll(/<li class="addetailslist--detail">([^<]+)<span[^>]*>(.*?)<\/span>/gs)) {
    details[unescape(m[1].trim())] = stripTags(m[2]);
  }
  const text = /id="viewad-description-text"[^>]*>(.*?)<\/p>/s.exec(body);
  const description = text
    ? unescape(replaceTags(text[1], (tag) => (tag.startsWith("<br") ? tag : " ")).replace(/<br\s*\/?>/g, "\n").replace(/[ \t]+/g, " ")).trim()
    : "";
  const grab = (pattern: RegExp): string => {
    const m = pattern.exec(body);
    return m ? unescape(m[1]).trim() : "";
  };
  const street = grab(/id="street-address"[^>]*>(.*?)</s).replace(/,+$/, "");
  const locality = grab(/id="viewad-locality"[^>]*>(.*?)</s);
  const ads = /(?<!\d)(\d{1,6})\s{0,20}Anzeigen online/.exec(body);
  const features = [...body.matchAll(/<li class="checktag">\s*(.*?)\s*<\/li>/gs)].map((m) => stripTags(m[1]));
  const kind = body.includes("Gewerblicher Nutzer") ? "commercial" : body.includes("Privater Nutzer") ? "private" : null;
  const viewing = details["Online-Besichtigung"];
  return {
    site: NAME, url,
    id: grab(/Anzeigen-ID\s*<\/?[^>]*>\s*(\d{1,20})/s) || url.replace(/\/+$/, "").split("/").pop()!.split("-")[0],
    title: grab(/id="viewad-title"[^>]*>(.*?)</s),
    unavailable: statusCode !== 200 || body.includes("Anzeige ist nicht mehr verfügbar"),
    address: [street, locality].filter(Boolean).join(", "),
    costs: {
      headline_price_eur: euro(grab(/id="viewad-price"[^>]*>(.*?)</s)),
      cold_rent_eur: euro(details["Kaltmiete"]), warm_rent_eur: euro(details["Warmmiete"]),
      extra_costs_eur: euro(details["Nebenkosten"]), heating_costs_eur: euro(details["Heizkosten"]),
      deposit_eur: euro(details["Kaution / Genoss.-Anteile"] || details["Kaution"]),
    },
    size_m2: number(details["Wohnfläche"]), rooms: number(details["Zimmer"]),
    furnished: furnishedLabel(features),
    available_from: isoDateOrMonth(details["Verfügbar ab"]),
    online_viewing: viewing === undefined ? null : viewing.toLowerCase().startsWith("m"),
    posted: isoDate(grab(/id="viewad-extra-info"[^>]*>.*?<span>([\d.]{1,12})<\/span>/s)),
    features, details, description,
    seller: {
      name: grab(/userprofile-vip">\s*(?:<a[^>]*>)?\s*([^<]+)</s), kind,
      badges: [...body.matchAll(/userbadges-profile-[a-z]+">(.*?)<\/span>/gs)].map((m) => stripTags(m[1])),
      member_since: isoDate(grab(/Aktiv seit\s*(\d\d\.\d\d\.\d{4})/s)),
      ads_online: ads ? parseInt(ads[1], 10) : null,
    },
  };
}

export async function listing(web: Session, urlOrId: string, api?: Session): Promise<Record<string, unknown>> {
  const id = /\/(\d{6,12})-\d{1,8}-\d{1,8}\/?$/.exec(urlOrId) ?? /(?<!\d)(\d{6,12})(?!\d)/.exec(urlOrId.slice(0, 2048));
  if (api && id) {
    try {
      const data = await kaApi.listing(api, id[1]);
      if (data) return data;
    } catch (error) {
      if (!(error instanceof kaApi.ApiUnavailable)) throw error;
    }
  }
  return { ...(await listingHtml(web, urlOrId)), source: "website" };
}

export async function listingHtml(web: Session, urlOrId: string): Promise<Record<string, unknown>> {
  const url = /^\d{6,12}$/.test(urlOrId) ? `${BASE}/s-anzeige/${urlOrId}` : urlOrId;
  const response = await web.get(url, MAX_REDIRECTS);
  if (![200, 404, 410].includes(response.status)) {
    throw new SiteBlocked(`kleinanzeigen answered HTTP ${response.status} for the ad page`);
  }
  return parseListing(response.text, response.url, response.status);
}

export async function findLocations(web: Session, query: string): Promise<{ location_id: number; name: string }[]> {
  const response = await web.get(`${BASE}/s-ort-empfehlungen.json?${new URLSearchParams({ query })}`, MAX_REDIRECTS);
  if (response.status !== 200) throw new SiteBlocked(`kleinanzeigen answered HTTP ${response.status} for the location lookup`);
  let found: Record<string, string>;
  try {
    found = JSON.parse(response.text);
  } catch {
    throw new SiteBlocked("kleinanzeigen answered the location lookup with an unreadable page");
  }
  return Object.entries(found)
    .map(([key, name]) => ({ key: key.replace(/^_+/, ""), name }))
    .filter(({ key }) => /^\d+$/.test(key) && parseInt(key, 10) > 0)
    .map(({ key, name }) => ({ location_id: parseInt(key, 10), name }));
}
