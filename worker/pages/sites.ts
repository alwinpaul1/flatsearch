import type { SiteName } from "../src/sites";

export const EXTENSION_URL = "https://chromewebstore.google.com/detail/editthiscookie-v3/ojfebgpkimhlhcblbalbfjblapadhbol";

export const LOGIN_HOSTS: Record<SiteName, string> = { kleinanzeigen: "kleinanzeigen.de", wggesucht: "wg-gesucht.de", immoscout: "immobilienscout24.de" };

export const SITE_NAMES: Record<SiteName, string> = { kleinanzeigen: "Kleinanzeigen", wggesucht: "WG-Gesucht", immoscout: "ImmoScout24" };

export const TITLES: Record<SiteName, string> = { kleinanzeigen: "Connect Kleinanzeigen", wggesucht: "Connect WG-Gesucht", immoscout: "Connect ImmoScout24" };
