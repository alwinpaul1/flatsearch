import type { Card, PropertyType, SearchQuery, SiteSearch, SlugStore } from "./query";
import { isoDate, isoMonth, unescape } from "./textutil";
import { CaptchaRequired, Session, SiteBlocked, SiteError, type Page, type SessionOptions } from "./web";

export const NAME = "wggesucht";
export const HOST = "www.wg-gesucht.de";
export const BASE = `https://${HOST}`;
const CATEGORY_IDS: Record<PropertyType, number> = { shared_room: 0, one_room_flat: 1, flat: 2, house: 3 };
const RENT_TYPE_IDS: Record<string, number> = { temporary: 1, permanent: 2 };
const SORT_COLUMNS = { newest: 0, price_asc: 1 };
const FURNISHED_WORDS = [["teilmöbliert", "partly_furnished"], ["unmöbliert", "unfurnished"], ["möbliert", "furnished"]];
const MAX_REDIRECTS = 2;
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

export function parseList(pageHtml: string): Card[] {
  const starts = [...pageHtml.matchAll(/<a[^>]*class="wgg-list-card offer_list_item/g)].map((m) => m.index);
  const cards: Card[] = [];
  starts.forEach((start, n) => {
    const chunk = pageHtml.slice(start, starts[n + 1] ?? pageHtml.length);
    const head = chunk.slice(0, 600);
    const adId = /data-id="(\d+)"/.exec(head);
    if (!adId) return;
    const title = /aria-label="([^"]*)"/.exec(head);
    const href = /href="([^"]+)"/.exec(head);
    const cleaned = chunk.replace(/<script.*?<\/script>|<svg.*?<\/svg>/gs, "");
    const parts = unescape(cleaned.replace(/<[^>]+>/g, "|")).split("|").map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
    const joined = parts.join(" | ");
    const price = /(\d+) €/.exec(joined);
    const size = /(\d+) m²/.exec(joined);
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
      url: href ? BASE + href[1] : `${BASE}/${adId[1]}.html`,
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
  const page = pageHtml.replace(/<script.*?<\/script>|<style.*?<\/style>|<svg.*?<\/svg>/gs, "");
  const text = unescape(page.replace(/<[^>]+>/g, "\n")).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n");
  const cut = text.indexOf("Ähnliche Anzeigen");
  const main = cut > 0 ? text.slice(0, cut) : text;
  const at = main.indexOf("Angaben zum Objekt");
  const propertyFacts = at >= 0 ? main.slice(at, at + 1500) : "";
  const furnished = FURNISHED_WORDS.find(([word]) => propertyFacts.includes(word))?.[1] ?? null;
  const amount = (pattern: RegExp): number | null => {
    const m = pattern.exec(main);
    return m ? parseInt(m[1].replaceAll(".", ""), 10) : null;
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
    const segment = unescape(block.slice(block.indexOf(">") + 1).replace(/<[^>]+>/g, "\n"))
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
      cold_rent_eur: amount(/(?<![\p{L}\p{N}_])Miete:\s*([\d.]+)\s*€/u),
      warm_rent_eur: amount(/Gesamtmiete\s*:?\s*([\d.]+)\s*€/),
      extra_costs_eur: amount(/Nebenkosten:.{0,600}?\s([\d.]+)\s*€/s),
      other_costs_eur: amount(/Sonstige Kosten:\s*([\d.]+)\s*€/),
      deposit_eur: amount(/Kaution:\s*([\d.]+)\s*€/),
      buyout_eur: amount(/Ablösevereinbarung:\s*([\d.]+)\s*€/),
    },
    size_m2: decimal(/Größe\s*:\s*([\d,]+)\s*m²/), rooms: decimal(/Zimmer\s*:\s*([\d,]+)/),
    furnished,
    available_from: availableFrom ? isoDate(availableFrom[1]) : null,
    available_until: availableUntil ? isoDate(availableUntil[1]) : null,
    fixed_term: found ? Boolean(availableUntil) : null,
    sections, description,
    seller: { member_since: since ? isoMonth(since[1]) : null },
  };
}

export async function listing(web: Session, urlOrId: string): Promise<Record<string, unknown>> {
  const m = /(\d{6,})/.exec(urlOrId);
  if (!m) throw new SiteError("no wg-gesucht ad id in the given URL");
  const response = await get(web, `${BASE}/${m[1]}.html`, true);
  return parseListing(response.text, m[1], response.status);
}
