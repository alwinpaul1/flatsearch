import * as immoscout from "./immoscout";
import * as kleinanzeigen from "./kleinanzeigen";
import * as wggesucht from "./wggesucht";

export type SiteName = "kleinanzeigen" | "wggesucht" | "immoscout";

export const MAX_URL_LENGTH = 2048;
const HOSTS: Record<string, SiteName> = {
  "kleinanzeigen.de": kleinanzeigen.NAME, "www.kleinanzeigen.de": kleinanzeigen.NAME, "m.kleinanzeigen.de": kleinanzeigen.NAME,
  "wg-gesucht.de": wggesucht.NAME, "www.wg-gesucht.de": wggesucht.NAME, "m.wg-gesucht.de": wggesucht.NAME,
  "immobilienscout24.de": immoscout.NAME, "www.immobilienscout24.de": immoscout.NAME, "m.immobilienscout24.de": immoscout.NAME,
};
const ID_PATTERNS: Record<SiteName, RegExp[]> = {
  kleinanzeigen: [/\/(\d{6,12})-\d{1,8}-\d{1,8}\/?$/, /(?<!\d)(\d{6,12})(?!\d)/],
  wggesucht: [/\.(\d{6,12})\.html/, /(?<!\d)(\d{6,12})(?!\d)/],
  immoscout: [/^\/expose\/(\d{6,12})\/?$/],
};
const KLEINANZEIGEN_AD_PATH = /^\/s-anzeige\/[A-Za-z0-9%._~-]+(?:\/[A-Za-z0-9%._~-]+)?\/?$/;

export interface AdRef {
  site: SiteName;
  id: string;
  url: string;
}

function parse(url: string): URL | null {
  if (typeof url !== "string" || url.length > MAX_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
  return parsed;
}

export function siteForUrl(url: string): SiteName | null {
  const parsed = parse(url);
  return parsed && Object.hasOwn(HOSTS, parsed.hostname) ? HOSTS[parsed.hostname] : null;
}

export function adId(site: SiteName, url: string): string | null {
  const path = parse(url)?.pathname ?? "";
  for (const pattern of ID_PATTERNS[site]) {
    const m = pattern.exec(path);
    if (m) return m[1];
  }
  return null;
}

export function adRef(url: string): AdRef | null {
  const site = siteForUrl(url);
  if (!site) return null;
  const id = adId(site, url);
  if (!id) return null;
  if (site === "wggesucht") return { site, id, url: `${wggesucht.BASE}/${id}.html` };
  if (site === "immoscout") return { site, id, url: `${immoscout.BASE}/expose/${id}` };
  const path = parse(url)!.pathname;
  return { site, id, url: `${kleinanzeigen.BASE}${KLEINANZEIGEN_AD_PATH.test(path) ? path : `/s-anzeige/${id}`}` };
}
