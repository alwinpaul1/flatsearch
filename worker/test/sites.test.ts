import { expect, test } from "vitest";

import { adRef, siteForUrl } from "../src/sites";

const REFUSED = [
  "https://evil.example/",
  "https://evil.example/s-anzeige/x/3572361130-203-3396",
  "https://kleinanzeigen.de@evil.example/s-anzeige/x/3572361130-203-3396",
  "https://www.kleinanzeigen.de:pw@evil.example/3572361130",
  "https://user@www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "https://user:pw@www.wg-gesucht.de/1234567.html",
  "http://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "http://www.wg-gesucht.de/1234567.html",
  "https://www.kleinanzeigen.de:8443/s-anzeige/x/3572361130-203-3396",
  "https://www.kleinanzeigen.de.evil.example/s-anzeige/x/3572361130-203-3396",
  "https://evilkleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "https://internal.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "https://www.kleinanzeigen.de./s-anzeige/x/3572361130-203-3396",
  "https://evil.example\\@www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "https://evil.example#@www.kleinanzeigen.de/3572361130",
  "https://evil.example?@www.wg-gesucht.de/1234567.html",
  "https://www.kleinаnzeigen.de/s-anzeige/x/3572361130-203-3396",
  "https://127.0.0.1/1234567.html",
  "https://169.254.169.254/latest/meta-data/1234567",
  "https://[::1]/1234567.html",
  "https://localhost/1234567.html",
  "https://10.0.0.1/1234567.html",
  "ftp://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "file:///etc/passwd/1234567",
  "javascript:alert(1234567)",
  "//www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  "https://www.kleinanzeigen.de/s-anzeige/no-id-here",
  `https://www.kleinanzeigen.de/s-anzeige/${"a".repeat(3000)}/3572361130-203-3396`,
  "",
];

test.each(REFUSED)("refuses %s", (url) => {
  expect(adRef(url)).toBeNull();
});

test("ads are rebuilt as canonical https URLs on the site's own host", () => {
  expect(adRef("https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396")).toEqual({
    site: "kleinanzeigen", id: "3572361130", url: "https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396",
  });
  expect(adRef("https://m.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396?utm=1#frag")?.url)
    .toBe("https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396");
  expect(adRef("https://WWW.Kleinanzeigen.DE:443/s-anzeige/3572361130")?.url).toBe("https://www.kleinanzeigen.de/s-anzeige/3572361130");
  expect(adRef("https://www.wg-gesucht.de/wohnungen-in-Berlin-Mitte.1234567.html?x=https://evil.example")).toEqual({
    site: "wggesucht", id: "1234567", url: "https://www.wg-gesucht.de/1234567.html",
  });
});

test("paths outside the ad section are replaced by the ad's own path", () => {
  expect(adRef("https://www.kleinanzeigen.de/m-einloggen.html?id=3572361130")).toBeNull();
  expect(adRef("https://www.kleinanzeigen.de/m-nachrichten/3572361130")?.url).toBe("https://www.kleinanzeigen.de/s-anzeige/3572361130");
  expect(adRef("https://www.kleinanzeigen.de/s-anzeige/../m-konto/3572361130-203-3396")?.url)
    .toBe("https://www.kleinanzeigen.de/s-anzeige/3572361130");
  expect(adRef("https://www.kleinanzeigen.de/s-anzeige/%2e%2e/m-konto/3572361130-203-3396")?.url)
    .toBe("https://www.kleinanzeigen.de/s-anzeige/3572361130");
  expect(adRef("https://www.kleinanzeigen.de/s-anzeige/a/b/c/3572361130-203-3396")?.url)
    .toBe("https://www.kleinanzeigen.de/s-anzeige/3572361130");
});

test("only exact site hosts are known", () => {
  expect(siteForUrl("https://www.kleinanzeigen.de/")).toBe("kleinanzeigen");
  expect(siteForUrl("https://kleinanzeigen.de/")).toBe("kleinanzeigen");
  expect(siteForUrl("https://www.wg-gesucht.de/")).toBe("wggesucht");
  expect(siteForUrl("https://constructor/")).toBeNull();
  expect(siteForUrl("https://__proto__/")).toBeNull();
});
