import * as kleinanzeigen from "./kleinanzeigen";
import * as wggesucht from "./wggesucht";

export type SiteName = "kleinanzeigen" | "wggesucht";

const HOSTS: Record<string, SiteName> = { "kleinanzeigen.de": kleinanzeigen.NAME, "wg-gesucht.de": wggesucht.NAME };
const ID_PATTERNS: Record<SiteName, RegExp[]> = {
  kleinanzeigen: [/\/(\d{6,})-\d+-\d+\/?$/, /(\d{6,})/],
  wggesucht: [/\.(\d{6,})\.html/, /(\d{6,})/],
};

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function siteForUrl(url: string): SiteName | null {
  const host = parse(url)?.hostname.toLowerCase() ?? "";
  for (const [domain, name] of Object.entries(HOSTS)) {
    if (host === domain || host.endsWith(`.${domain}`)) return name;
  }
  return null;
}

export function adId(site: SiteName, url: string): string | null {
  const path = parse(url)?.pathname ?? "";
  for (const pattern of ID_PATTERNS[site]) {
    const m = pattern.exec(path);
    if (m) return m[1];
  }
  return null;
}
