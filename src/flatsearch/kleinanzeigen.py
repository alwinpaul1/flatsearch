import html
import re
from urllib.parse import quote

from . import ka_api
from .query import SearchQuery, SiteSearch
from .textutil import euro, iso_date, iso_date_or_month, number, strip_tags
from .web import Browser, SiteBlocked

NAME = "kleinanzeigen"
BASE = "https://www.kleinanzeigen.de"
FLAT_CATEGORY = 203
SORT_SEGMENTS = {"newest": "sortierung:neuste", "price_asc": "sortierung:preis"}
SELLER_SEGMENTS = {"private": "anbieter:privat", "commercial": "anbieter:gewerblich"}
_browser: Browser | None = None


def browser() -> Browser:
    global _browser
    if _browser is None:
        _browser = Browser(NAME)
    return _browser


def _range(low: float | int | None, high: float | int | None) -> str:
    return f"{'' if low is None else f'{low:g}'}%2C{'' if high is None else f'{high:g}'}"


def search_url(location_id: int, q: SearchQuery, page: int = 1) -> str:
    words = [w for w in (q.keyword or "").lower().split() if w]
    if q.furnished:
        words.append("moebliert")
    segments = ["s-wohnung-mieten", "ort"]
    if page > 1:
        segments.append(f"seite:{page}")
    if q.seller_type in SELLER_SEGMENTS:
        segments.append(SELLER_SEGMENTS[q.seller_type])
    segments.append(SORT_SEGMENTS[q.sort])
    if q.price_min is not None or q.price_max is not None:
        segments.append(f"preis:{'' if q.price_min is None else q.price_min}:{'' if q.price_max is None else q.price_max}")
    if words:
        segments.append(quote("-".join(words)))
    tail = f"{'k0' if words else ''}c{FLAT_CATEGORY}l{location_id}"
    if q.radius_km:
        tail += f"r{q.radius_km}"
    if q.size_min_m2 is not None:
        tail += f"+wohnung_mieten.qm_d:{_range(q.size_min_m2, None)}"
    if q.rooms_min is not None or q.rooms_max is not None:
        tail += f"+wohnung_mieten.zimmer_d:{_range(q.rooms_min, q.rooms_max)}"
    return f"{BASE}/{'/'.join(segments)}/{tail}"


def unsupported(q: SearchQuery) -> list[str]:
    notes = []
    if q.furnished:
        notes.append("kleinanzeigen has no furnished filter; the keyword 'moebliert' was added to the search instead")
    if q.furnished is False:
        notes.append("kleinanzeigen cannot filter for unfurnished flats; furnished=false was ignored")
    if q.lease != "any":
        notes.append("kleinanzeigen has no lease-type filter; lease was ignored, check each ad")
    if "shared_room" in q.property_types or "house" in q.property_types:
        notes.append("kleinanzeigen search covers the flat rental category only; shared rooms and houses were not searched")
    return notes


def parse_list(page_html: str) -> list[dict]:
    cards = []
    for article in re.split(r"<article ", page_html)[1:]:
        m = re.search(r'data-adid="(\d+)"\s+data-href="([^"]+)"', article)
        if not m:
            continue
        ad_id, href = m.groups()
        article = re.sub(r"<script.*?</script>", "", article[:12000], flags=re.S)
        parts = [p.strip() for p in html.unescape(re.sub(r"<[^>]+>", "|", article)).split("|") if p.strip()]
        location = next((p for p in parts if re.match(r"^\d{5} ", p)), "")
        price = next((p for p in parts if re.search(r"\d[\d.]* €", p)), "")
        facts = next((p for p in parts if "m²" in p), "")
        size = re.search(r"([\d,]+) m²", facts)
        rooms = re.search(r"([\d,]+) Zi", facts)
        title = re.search(r"<h2[^>]*>(.*?)</h2>", article, re.S) or re.search(r"<h3[^>]*>(.*?)</h3>", article, re.S)
        cards.append({
            "site": NAME, "id": ad_id, "url": BASE + href,
            "title": strip_tags(title.group(1)) if title else "",
            "location": re.sub(r"\s+", " ", location),
            "price_eur": euro(re.search(r"([\d.]+) €", price).group(1)) if price else None,
            "size_m2": number(size.group(1)) if size else None,
            "rooms": number(rooms.group(1)) if rooms else None,
            "online_viewing": True if "Online-Besichtigung" in article else None,
        })
    return cards


def search_html(location_id: int, q: SearchQuery) -> SiteSearch:
    result = SiteSearch(notes=unsupported(q))
    if not {"flat", "one_room_flat"} & set(q.property_types):
        return result
    seen: dict[str, dict] = {}
    for page in range(1, q.pages + 1):
        url = search_url(location_id, q, page)
        result.search_url = result.search_url or url
        response = browser().get(url)
        if response.status_code != 200:
            raise SiteBlocked(f"kleinanzeigen answered HTTP {response.status_code} for the search page")
        result.pages_fetched += 1
        fresh = [c for c in parse_list(response.text) if c["id"] not in seen]
        if not fresh:
            break
        seen.update({c["id"]: c for c in fresh})
    result.cards = list(seen.values())
    return result


def search_api(location_id: int, q: SearchQuery) -> SiteSearch:
    result = SiteSearch(notes=ka_api.unsupported(q), search_url=search_url(location_id, q))
    if not {"flat", "one_room_flat"} & set(q.property_types):
        return result
    seen: dict[str, dict] = {}
    for page in range(q.pages):
        found = ka_api.search_page(location_id, q, page)
        result.pages_fetched += 1
        fresh = [c for c in found if c["id"] not in seen]
        if not fresh:
            break
        seen.update({c["id"]: c for c in fresh})
    result.cards = list(seen.values())
    return result


def search(location_id: int, q: SearchQuery) -> SiteSearch:
    try:
        return search_api(location_id, q)
    except ka_api.ApiUnavailable as exc:
        result = search_html(location_id, q)
        result.notes.append(f"{exc}; the website was read instead, with fewer fields per card")
        return result


def _furnished(features: list[str]) -> str | None:
    joined = " ".join(features).lower()
    if "möbliert/teilmöbliert" in joined:
        return "furnished_or_partly"
    if "teilmöbliert" in joined:
        return "partly_furnished"
    if "möbliert" in joined:
        return "furnished"
    return None


def parse_listing(page_html: str, url: str, status_code: int = 200) -> dict:
    body = re.sub(r"<script.*?</script>|<style.*?</style>", "", page_html, flags=re.S)
    details = {}
    for label, value in re.findall(r'<li class="addetailslist--detail">\s*([^<]+?)\s*<span[^>]*>\s*(.*?)\s*</span>', body, re.S):
        details[html.unescape(label.strip())] = strip_tags(value)
    m = re.search(r'id="viewad-description-text"[^>]*>(.*?)</p>', body, re.S)
    description = ""
    if m:
        description = html.unescape(re.sub(r"[ \t]+", " ", re.sub(r"<br\s*/?>", "\n", re.sub(r"<(?!br)[^>]+>", " ", m.group(1))))).strip()

    def grab(pattern: str) -> str:
        mm = re.search(pattern, body, re.S)
        return html.unescape(mm.group(1)).strip() if mm else ""

    street = grab(r'id="street-address"[^>]*>(.*?)<').rstrip(",")
    locality = grab(r'id="viewad-locality"[^>]*>(.*?)<')
    ads = re.search(r"(\d+)\s*Anzeigen online", body)
    features = [strip_tags(f) for f in re.findall(r'<li class="checktag">\s*(.*?)\s*</li>', body, re.S)]
    kind = "commercial" if "Gewerblicher Nutzer" in body else ("private" if "Privater Nutzer" in body else None)
    viewing = details.get("Online-Besichtigung")
    return {
        "site": NAME, "url": url,
        "id": grab(r"Anzeigen-ID\s*</?[^>]*>\s*(\d+)") or url.rstrip("/").split("/")[-1].split("-")[0],
        "title": grab(r'id="viewad-title"[^>]*>(.*?)<'),
        "unavailable": status_code != 200 or "Anzeige ist nicht mehr verfügbar" in body,
        "address": ", ".join(x for x in (street, locality) if x),
        "costs": {
            "headline_price_eur": euro(grab(r'id="viewad-price"[^>]*>(.*?)<')),
            "cold_rent_eur": euro(details.get("Kaltmiete")), "warm_rent_eur": euro(details.get("Warmmiete")),
            "extra_costs_eur": euro(details.get("Nebenkosten")), "heating_costs_eur": euro(details.get("Heizkosten")),
            "deposit_eur": euro(details.get("Kaution / Genoss.-Anteile") or details.get("Kaution")),
        },
        "size_m2": number(details.get("Wohnfläche")), "rooms": number(details.get("Zimmer")),
        "furnished": _furnished(features),
        "available_from": iso_date_or_month(details.get("Verfügbar ab")),
        "online_viewing": None if viewing is None else viewing.lower().startswith("m"),
        "posted": iso_date(grab(r'id="viewad-extra-info"[^>]*>.*?<span>([\d.]+)</span>')),
        "features": features, "details": details, "description": description,
        "seller": {
            "name": grab(r'userprofile-vip">\s*(?:<a[^>]*>)?\s*([^<]+)<'), "kind": kind,
            "badges": [strip_tags(b) for b in re.findall(r'userbadges-profile-[a-z]+">(.*?)</span>', body, re.S)],
            "member_since": iso_date(grab(r"Aktiv seit\s*(\d\d\.\d\d\.\d{4})")),
            "ads_online": int(ads.group(1)) if ads else None,
        },
    }


def listing_html(url_or_id: str) -> dict:
    url = url_or_id if url_or_id.startswith("http") else f"{BASE}/s-anzeige/{url_or_id}"
    response = browser().get(url)
    if response.status_code not in (200, 404, 410):
        raise SiteBlocked(f"kleinanzeigen answered HTTP {response.status_code} for the ad page")
    return {**parse_listing(response.text, response.url, response.status_code), "source": "website"}


def listing(url_or_id: str) -> dict:
    found = re.search(r"/(\d{6,12})-\d+-\d+/?$", url_or_id) or re.search(r"(\d{6,12})", url_or_id)
    if found:
        try:
            data = ka_api.listing(found.group(1))
        except ka_api.ApiUnavailable:
            data = None
        if data is not None:
            return data
    return listing_html(url_or_id)


def find_locations(query: str) -> list[dict]:
    response = browser().get(f"{BASE}/s-ort-empfehlungen.json", params={"query": query})
    if response.status_code != 200:
        raise SiteBlocked(f"kleinanzeigen answered HTTP {response.status_code} for the location lookup")
    return [{"location_id": int(key.lstrip("_")), "name": name}
            for key, name in response.json().items() if key.lstrip("_").isdigit() and int(key.lstrip("_")) > 0]
