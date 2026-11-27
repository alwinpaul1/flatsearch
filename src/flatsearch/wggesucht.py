import html
import re
from urllib.parse import urlencode, urljoin, urlsplit

from . import store
from .query import SearchQuery, SiteSearch
from .textutil import iso_date, iso_month, visible
from .web import Browser, CaptchaRequired, SiteBlocked, SiteError

NAME = "wggesucht"
HOST = "www.wg-gesucht.de"
BASE = f"https://{HOST}"
CATEGORY_IDS = {"shared_room": 0, "one_room_flat": 1, "flat": 2, "house": 3}
RENT_TYPE_IDS = {"temporary": 1, "permanent": 2}
SORT_COLUMNS = {"newest": 0, "price_asc": 1}
FURNISHED_WORDS = (("teilmöbliert", "partly_furnished"), ("unmöbliert", "unfurnished"), ("möbliert", "furnished"))
MAX_REDIRECTS = 2
MAX_BODY_BYTES = 3 * 1024 * 1024
MAX_PHOTOS = 30
OFFER_FEATURES = {
    "balcony": "Balkon", "terrace": "Terrasse", "garden": "Garten", "shared_garden": "Gartenmitbenutzung",
    "cellar": "Keller", "attic": "Dachboden", "bike_cellar": "Fahrradkeller", "elevator": "Aufzug",
    "dishwasher": "Spülmaschine", "washing_machine": "Waschmaschine", "bath": "Badewanne", "shower": "Dusche",
    "guest_toilet": "Gäste-WC", "pets_allowed": "Haustiere erlaubt", "underfloor_heating": "Fußbodenheizung",
    "green_energy": "Ökostrom", "flatshare_friendly": "WG-geeignet", "offer_in_exchange": "Tauschangebot",
}
OFFER_DETAILS = {
    "floor_level": "floor_level", "house_type": "house_type", "rent_type": "rent_type", "category": "category",
    "public_transport_in_minutes": "public_transport_minutes", "date_edited": "edited", "district_custom": "district",
    "energy_efficiency_class": "energy_class", "energy_building_year": "building_year", "heating": "heating",
    "kitchen_availability": "kitchen", "parking_option": "parking", "handicap_accessible": "accessible",
    "schufa_option": "schufa_requested",
}
OFFER_TEXTS = (("freetext_property_description", "Wohnung"), ("freetext_area_description", "Lage"),
               ("freetext_flatshare", "WG-Leben"), ("freetext_other", "Sonstiges"))
CAPTCHA_HELP = ("wg-gesucht is showing a captcha or blocked this IP address. Do not retry. A person has to open "
                "www.wg-gesucht.de in a normal browser on the same network and wait; this server never solves captchas.")
_browser: Browser | None = None


def browser() -> Browser:
    global _browser
    if _browser is None:
        _browser = Browser(NAME)
    return _browser


def _get(url: str, allow_missing: bool = False):
    for _ in range(MAX_REDIRECTS + 1):
        response = browser().get(url, allow_redirects=False)
        if response.status_code in (301, 302, 303, 307, 308):
            target = urljoin(url, response.headers.get("Location", ""))
            if urlsplit(target).hostname != HOST or "cuba" in target or "captcha" in target.lower():
                raise CaptchaRequired(CAPTCHA_HELP)
            url = target
            continue
        if response.status_code == 200 or (allow_missing and response.status_code in (404, 410)):
            return response
        if response.status_code in (403, 429):
            raise CaptchaRequired(CAPTCHA_HELP)
        raise SiteBlocked(f"wg-gesucht answered HTTP {response.status_code}")
    raise SiteBlocked("wg-gesucht kept redirecting; the search URL may be invalid for this city_id")


def _categories(q: SearchQuery) -> list[int]:
    return sorted(CATEGORY_IDS[t] for t in set(q.property_types))


def _query_string(city_id: int, q: SearchQuery) -> str:
    pairs: list[tuple[str, str | int]] = [("offer_filter", 1), ("city_id", city_id), ("sort_column", SORT_COLUMNS[q.sort]),
                                         ("sort_order", 0), ("noDeact", 1)]
    pairs += [("categories[]", c) for c in _categories(q)]
    if q.lease in RENT_TYPE_IDS:
        pairs.append(("rent_types[]", RENT_TYPE_IDS[q.lease]))
    for key, value in (("rMin", q.price_min), ("rMax", q.price_max), ("sMin", q.size_min_m2),
                       ("rmMin", q.rooms_min), ("rmMax", q.rooms_max)):
        if value is not None:
            pairs.append((key, f"{value:g}"))
    if q.furnished is not None:
        pairs.append(("fur", 1 if q.furnished else 2))
    return urlencode(pairs)


def _path(prefix: str, page: int) -> str:
    return f"{prefix}.{page}.html"


def search_url(city_id: int, q: SearchQuery, page: int = 0, prefix: str | None = None) -> str:
    prefix = prefix or f"/wohnungen-in-Stadt.{city_id}.{'+'.join(str(c) for c in _categories(q))}.1"
    return f"{BASE}{_path(prefix, page)}?{_query_string(city_id, q)}"


def unsupported(q: SearchQuery) -> list[str]:
    notes = []
    if q.keyword:
        notes.append("wg-gesucht has no free-text search; keyword was ignored")
    if q.seller_type != "any":
        notes.append("wg-gesucht cannot filter by seller type; seller_type was ignored")
    if q.radius_km:
        notes.append("wg-gesucht searches a whole city; radius_km was ignored")
    return notes


def parse_list(page_html: str) -> list[dict]:
    starts = [m.start() for m in re.finditer(r'<a[^>]*class="wgg-list-card offer_list_item', page_html)]
    cards = []
    for start, end in zip(starts, starts[1:] + [len(page_html)]):
        chunk = page_html[start:end]
        head = chunk[:600]
        ad_id = re.search(r'data-id="(\d+)"', head)
        if not ad_id:
            continue
        title = re.search(r'aria-label="([^"]*)"', head)
        href = re.search(r'href="([^"]+)"', head)
        cleaned = re.sub(r"<script.*?</script>|<svg.*?</svg>", "", chunk, flags=re.S)
        parts = [re.sub(r"\s+", " ", p).strip() for p in html.unescape(re.sub(r"<[^>]+>", "|", cleaned)).split("|")]
        parts = [p for p in parts if p]
        joined = " | ".join(parts)
        price = re.search(r"(\d+) €", joined)
        size = re.search(r"(\d+) m²", joined)
        dates = re.findall(r"\d\d\.\d\d\.\d{4}", joined.split("Verfügbar:")[0])
        kind = next((p for p in parts if re.fullmatch(r"(\d+(?:[.,]\d)?-Zimmer-Wohnung|Wohnung|WG-Zimmer|Haus)", p)), "")
        rooms = re.match(r"(\d+(?:[.,]\d)?)-Zimmer-Wohnung", kind)
        try:
            i = parts.index("map")
            district = " ".join(parts[i + 1:i + 3])
            street = parts[parts.index("location_on") + 1]
        except (ValueError, IndexError):
            district, street = "", ""
        named = re.search(r'class="card-subtitle user-name" title="([^"]*)"', chunk)
        provider = html.unescape(named.group(1)).strip() if named else ""
        if not provider and "calendar_today" in parts:
            k = parts.index("calendar_today")
            tail = [p for p in parts[k + 1:k + 6] if not re.match(r"^([\d.\s-]+|[a-z_]+|Online:.*)$", p)]
            provider = " ".join(tail[:3])
        cards.append({
            "site": NAME, "id": ad_id.group(1),
            "url": BASE + href.group(1) if href else f"{BASE}/{ad_id.group(1)}.html",
            "title": html.unescape(title.group(1)) if title else "", "property_type": kind,
            "location": f"{district}, {street}".strip(", "),
            "price_eur": int(price.group(1)) if price else None,
            "size_m2": float(size.group(1)) if size else None,
            "rooms": float(rooms.group(1).replace(",", ".")) if rooms else None,
            "available_from": iso_date(dates[0]) if dates else None,
            "available_until": iso_date(dates[1]) if len(dates) > 1 else None,
            "fixed_term": len(dates) > 1,
            "provider": provider,
            "online_viewing": True if 'alt="Online-Besichtigung"' in chunk else None,
        })
    return cards


def search(city_id: int, q: SearchQuery) -> SiteSearch:
    result = SiteSearch(notes=unsupported(q))
    slug_key = f"wggesucht.path.{city_id}.{'+'.join(str(c) for c in _categories(q))}"
    prefix = store.kv_get(slug_key)
    seen: dict[str, dict] = {}
    for page in range(q.pages):
        url = search_url(city_id, q, page, prefix)
        result.search_url = result.search_url or url
        response = _get(url)
        final_prefix = re.match(r"^(/.+)\.\d+\.html$", urlsplit(response.url).path)
        if final_prefix and final_prefix.group(1) != prefix:
            prefix = final_prefix.group(1)
            store.kv_put(slug_key, prefix)
        result.pages_fetched += 1
        fresh = [c for c in parse_list(response.text) if c["id"] not in seen]
        if not fresh:
            break
        seen.update({c["id"]: c for c in fresh})
    result.cards = list(seen.values())
    return result


def parse_listing(page_html: str, ad_id: str, status_code: int = 200) -> dict:
    page = re.sub(r"<script.*?</script>|<style.*?</style>|<svg.*?</svg>", "", page_html, flags=re.S)
    text = html.unescape(re.sub(r"<[^>]+>", "\n", page))
    text = re.sub(r"\n\s*\n+", "\n", re.sub(r"[ \t]+", " ", text))
    cut = text.find("Ähnliche Anzeigen")
    main = text[:cut] if cut > 0 else text
    i = main.find("Angaben zum Objekt")
    property_facts = main[i:i + 1500] if i >= 0 else ""
    furnished = next((label for word, label in FURNISHED_WORDS if word in property_facts), None)

    def amount(pattern: str) -> int | None:
        m = re.search(pattern, main, re.S)
        return int(m.group(1).replace(".", "")) if m else None

    def decimal(pattern: str) -> float | None:
        m = re.search(pattern, main)
        return float(m.group(1).replace(",", ".")) if m else None

    address = re.search(r"Adresse\s*\n\s*(.*?)\n\s*(\d{5} [^\n]*)", main)
    since = re.search(r"Mitglied seit\s*([A-Za-zäÄ]+ \d{4})", text)
    available_from = re.search(r"frei ab:\s*\n?\s*(\d\d\.\d\d\.\d{4})", main)
    available_until = re.search(r"frei bis:\s*\n?\s*(\d\d\.\d\d\.\d{4})", main)
    title = re.search(r"<title>(.*?)</title>", page, re.S)
    costs_at = main.find("Kosten")
    description = ""
    d0 = page.find('id="ad_description_text"')
    if d0 >= 0:
        segment = html.unescape(re.sub(r"<[^>]+>", "\n", page[d0:d0 + 40000].split(">", 1)[1]))
        segment = re.sub(r"[ \t]+", " ", re.sub(r"\n\s*\n+", "\n", segment))
        description = segment.split("Benötigte Unterlagen")[0].strip()
    found = status_code == 200
    return {
        "site": NAME, "id": ad_id, "url": f"{BASE}/{ad_id}.html",
        "title": html.unescape(title.group(1)).strip() if title else "",
        "unavailable": not found or "aktuell vermietet" in main or "momentan deaktiviert" in main,
        "address": f"{address.group(1).strip()}, {address.group(2).strip()}" if address else "",
        "costs": {
            "cold_rent_eur": amount(r"\bMiete:\s*([\d.]+)\s*€"),
            "warm_rent_eur": amount(r"Gesamtmiete\s*:?\s*([\d.]+)\s*€"),
            "extra_costs_eur": amount(r"Nebenkosten:.{0,600}?\s([\d.]+)\s*€"),
            "other_costs_eur": amount(r"Sonstige Kosten:\s*([\d.]+)\s*€"),
            "deposit_eur": amount(r"Kaution:\s*([\d.]+)\s*€"),
            "buyout_eur": amount(r"Ablösevereinbarung:\s*([\d.]+)\s*€"),
        },
        "size_m2": decimal(r"Größe\s*:\s*([\d,]+)\s*m²"), "rooms": decimal(r"Zimmer\s*:\s*([\d,]+)"),
        "furnished": furnished,
        "available_from": iso_date(available_from.group(1)) if available_from else None,
        "available_until": iso_date(available_until.group(1)) if available_until else None,
        "fixed_term": bool(available_until) if found else None,
        "sections": {k: v for k, v in (("costs", main[costs_at:costs_at + 1200] if costs_at >= 0 else ""),
                                       ("property", property_facts)) if v},
        "description": description,
        "seller": {"member_since": iso_month(since.group(1)) if since else None},
    }


def _field(offer: dict, key: str, limit: int = 300) -> str:
    found = offer.get(key)
    if found is None or isinstance(found, (dict, list, bool)):
        return ""
    return visible(html.unescape(str(found))).strip()[:limit]


def _amount(offer: dict, key: str) -> int | None:
    found = _field(offer, key, 12)
    return int(found) if found.isdigit() else None


def _decimal(offer: dict, key: str) -> float | None:
    found = _field(offer, key, 12).replace(",", ".")
    try:
        return float(found) if found and float(found) > 0 else None
    except ValueError:
        return None


def _day(offer: dict, key: str) -> str | None:
    found = iso_date(_field(offer, key, 30))
    return found if found and not found.startswith("0000") else None


def parse_offer(offer, ad_id: str) -> dict | None:
    if not isinstance(offer, dict) or _field(offer, "offer_id", 12) != ad_id:
        return None
    user = offer.get("user_data") if isinstance(offer.get("user_data"), dict) else {}
    images = offer.get("images") if isinstance(offer.get("images"), list) else []
    photos = [f"{BASE}/{image['sized']}" for image in images[:MAX_PHOTOS]
              if isinstance(image, dict) and isinstance(image.get("sized"), str)
              and re.fullmatch(r"media/up/[\w./-]+", image["sized"]) and ".." not in image["sized"]]
    place = " ".join(x for x in (_field(offer, "postcode", 10), _field(offer, "city_name", 80),
                                 _field(offer, "district_custom", 80)) if x)
    until = _day(offer, "available_to_date")
    latitude, longitude = _decimal(offer, "geo_latitude"), _decimal(offer, "geo_longitude")
    created = _field(user, "creation_date", 30)
    commercial = _field(user, "company_id", 12) not in ("", "0") or _field(user, "pro_user", 4) == "1"
    furnished = ("furnished" if _field(offer, "furnished", 4) == "1"
                 else "partly_furnished" if _field(offer, "partly_furnished", 4) == "1" else None)
    return {
        "site": NAME, "id": ad_id, "url": f"{BASE}/{ad_id}.html", "title": _field(offer, "offer_title"),
        "unavailable": _field(offer, "deactivated", 4) not in ("", "0"),
        "address": ", ".join(x for x in (_field(offer, "street", 120), place) if x),
        "coordinates": f"{latitude:.6f},{longitude:.6f}" if latitude and longitude else None,
        "costs": {
            "cold_rent_eur": _amount(offer, "rent_costs"), "warm_rent_eur": _amount(offer, "total_costs"),
            "extra_costs_eur": _amount(offer, "utility_costs"), "other_costs_eur": _amount(offer, "other_costs"),
            "deposit_eur": _amount(offer, "bond_costs"), "buyout_eur": _amount(offer, "equipment_costs"),
        },
        "size_m2": _decimal(offer, "property_size"), "rooms": _decimal(offer, "number_of_rooms"),
        "furnished": furnished,
        "available_from": _day(offer, "available_from_date"), "available_until": until, "fixed_term": bool(until),
        "online_viewing": _field(offer, "online_tour", 4) == "1",
        "posted": _day(offer, "date_created"),
        "features": [label for key, label in OFFER_FEATURES.items() if _field(offer, key, 4) == "1"],
        "details": {name: _field(offer, key, 120) for key, name in OFFER_DETAILS.items() if _field(offer, key, 120)},
        "description": "\n\n".join(f"{heading}:\n{_field(offer, key, 20000)}" for key, heading in OFFER_TEXTS
                                   if _field(offer, key, 20000)),
        "photos": photos,
        "seller": {"name": _field(user, "public_name", 200), "kind": "commercial" if commercial else "private",
                   "member_since": created[:7] if re.match(r"\d{4}-\d{2}", created) else None},
        "source": "json_api",
    }


def listing_json(ad_id: str) -> dict | None:
    try:
        response = browser().get(f"{BASE}/api/public/offers/{ad_id}", headers={"Accept": "application/json"},
                                 allow_redirects=False)
        if response.status_code != 200 or len(response.content) > MAX_BODY_BYTES:
            return None
        return parse_offer(response.json(), ad_id)
    except (SiteError, ValueError):
        return None


def listing(url_or_id: str) -> dict:
    m = re.search(r"(\d{6,})", url_or_id)
    if not m:
        raise ValueError("no wg-gesucht ad id in the given URL")
    found = listing_json(m.group(1))
    if found is not None:
        return found
    response = _get(f"{BASE}/{m.group(1)}.html", allow_missing=True)
    return {**parse_listing(response.text, m.group(1), response.status_code), "source": "website"}
