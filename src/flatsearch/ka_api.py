import html
import os
import re

from .query import SearchQuery
from .textutil import visible
from .web import Browser, SiteBlocked, SiteError

NAME = "kleinanzeigen"
WEB = "https://www.kleinanzeigen.de"
API = "https://api.kleinanzeigen.de/api"
APP_CREDENTIALS = "Basic YW5kcm9pZDpUYVI2MHBFdHRZ"
DEFAULT_APP_VERSION = "2026.44.1"
NS = "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}"
FLAT_CATEGORY = 203
PAGE_SIZE = 25
MAX_BODY_BYTES = 3 * 1024 * 1024
MAX_PHOTOS = 30
PREFIX = "wohnung_mieten."
SORT_TYPES = {"newest": "DATE_DESCENDING", "price_asc": "PRICE_ASCENDING"}
POSTER_TYPES = {"private": "PRIVATE", "commercial": "COMMERCIAL"}
PHOTO_SIZES = ("XXL", "extraLarge", "large")
_browser: Browser | None = None


class ApiUnavailable(SiteError):
    pass


def browser() -> Browser:
    global _browser
    if _browser is None:
        _browser = Browser(NAME, profile="api")
    return _browser


def headers() -> dict[str, str]:
    version = os.environ.get("FLATSEARCH_KA_APP_VERSION", "").strip() or DEFAULT_APP_VERSION
    return {
        "Authorization": APP_CREDENTIALS, "User-Agent": f"Kleinanzeigen/{version} (Android 14; Pixel 8)",
        "X-ECG-USER-AGENT": f"ebayk-android-app-{version}", "X-ECG-USER-VERSION": version, "Accept": "application/json",
    }


def _range(low, high) -> str:
    return f"{'' if low is None else f'{low:g}'},{'' if high is None else f'{high:g}'}"


def search_params(location_id: int, q: SearchQuery, page: int) -> dict[str, str]:
    params = {"categoryId": str(FLAT_CATEGORY), "locationId": str(location_id), "adType": "OFFERED",
              "sortType": SORT_TYPES[q.sort], "page": str(page), "size": str(PAGE_SIZE)}
    if q.radius_km:
        params["distance"] = str(q.radius_km)
    if q.price_min is not None:
        params["minPrice"] = str(q.price_min)
    if q.price_max is not None:
        params["maxPrice"] = str(q.price_max)
    if q.keyword and q.keyword.strip():
        params["q"] = q.keyword.strip()
    if q.seller_type in POSTER_TYPES:
        params["posterType"] = POSTER_TYPES[q.seller_type]
    if q.size_min_m2 is not None:
        params[f"attr[{PREFIX}qm]"] = _range(q.size_min_m2, None)
    if q.rooms_min is not None or q.rooms_max is not None:
        params[f"attr[{PREFIX}zimmer]"] = _range(q.rooms_min, q.rooms_max)
    if q.furnished is not None:
        params[f"attr[{PREFIX}furnished]"] = "true" if q.furnished else "false"
    return params


def unsupported(q: SearchQuery) -> list[str]:
    notes = []
    if q.lease != "any":
        notes.append("kleinanzeigen has no lease-type filter; lease was ignored, check each ad")
    if "shared_room" in q.property_types or "house" in q.property_types:
        notes.append("kleinanzeigen search covers the flat rental category only; shared rooms and houses were not searched")
    return notes


def _value(node, *path):
    for key in path:
        node = node.get(key) if isinstance(node, dict) else None
    if isinstance(node, dict):
        node = node.get("value")
    return node if isinstance(node, (str, int, float)) and not isinstance(node, bool) else None


def _text(node, *path, limit: int = 500) -> str:
    found = _value(node, *path)
    return visible(html.unescape(str(found))).strip()[:limit] if found is not None else ""


def _number(found) -> float | None:
    try:
        return float(found) if found is not None and str(found).strip() != "" else None
    except ValueError:
        return None


def _euro(found) -> int | None:
    amount = _number(found)
    return round(amount) if amount is not None else None


def _attributes(ad: dict) -> dict[str, dict]:
    listed = ad.get("attributes", {}).get("attribute") if isinstance(ad.get("attributes"), dict) else None
    found = {}
    for item in listed if isinstance(listed, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            continue
        values = item.get("value") if isinstance(item.get("value"), list) else []
        first = values[0] if values and isinstance(values[0], dict) else {}
        found[item["name"].removeprefix(PREFIX)] = {
            "value": first.get("value"), "shown": first.get("localized-label"), "label": item.get("localized-label"),
            "unit": item.get("unit") or "", "type": item.get("type"),
        }
    return found


def _public_url(ad: dict, ad_id: str) -> str:
    links = ad.get("link") if isinstance(ad.get("link"), list) else []
    for link in links:
        href = link.get("href") if isinstance(link, dict) else None
        if isinstance(href, str) and link.get("rel") == "self-public-website" and href.startswith(WEB + "/"):
            return href
    return f"{WEB}/s-anzeige/{ad_id}"


def _photos(ad: dict) -> list[str]:
    pictures = ad.get("pictures", {}).get("picture") if isinstance(ad.get("pictures"), dict) else None
    found = []
    for picture in (pictures if isinstance(pictures, list) else [])[:MAX_PHOTOS]:
        links = picture.get("link") if isinstance(picture, dict) and isinstance(picture.get("link"), list) else []
        by_size = {link.get("rel"): link.get("href") for link in links if isinstance(link, dict)}
        href = next((by_size[size] for size in PHOTO_SIZES if isinstance(by_size.get(size), str)), None)
        if href and href.startswith("https://img.kleinanzeigen.de/"):
            found.append(href)
    return found


def _coordinates(ad: dict) -> str | None:
    latitude, longitude = _number(_value(ad, "ad-address", "latitude")), _number(_value(ad, "ad-address", "longitude"))
    return f"{latitude:.6f},{longitude:.6f}" if latitude is not None and longitude is not None else None


def _plain(text: str) -> str:
    text = re.sub(r"<br\s*/?>", "\n", text)
    text = html.unescape(re.sub(r"<[^>]+>", " ", text))
    return visible(re.sub(r"[ \t]+", " ", text)).strip()


def _available(attribute: dict | None) -> str | None:
    found = str(attribute["value"]) if attribute and attribute.get("value") else ""
    return found if re.fullmatch(r"\d{4}-\d{2}(-\d{2})?", found) else None


def _viewing(attribute: dict | None) -> bool | None:
    return None if not attribute or attribute.get("value") is None else attribute["value"] == "ja"


def card(ad: dict) -> dict | None:
    ad_id = str(ad.get("id") or "")
    if not re.fullmatch(r"\d{6,}", ad_id):
        return None
    attributes = _attributes(ad)
    location = " ".join(x for x in (_text(ad, "ad-address", "zip-code", limit=10), _text(ad, "ad-address", "state", limit=80)) if x)
    return {
        "site": NAME, "id": ad_id, "url": _public_url(ad, ad_id), "title": _text(ad, "title", limit=300),
        "location": location, "price_eur": _euro(_value(ad, "price", "amount")),
        "size_m2": _number(attributes.get("qm", {}).get("value")), "rooms": _number(attributes.get("zimmer", {}).get("value")),
        "property_type": visible(str(attributes.get("wohnungstyp", {}).get("shown") or ""))[:60],
        "available_from": _available(attributes.get("verfuegbardate")),
        "online_viewing": _viewing(attributes.get("online_tour")),
    }


def parse_cards(body) -> list[dict]:
    ads = body.get(NS + "ads", {}).get("value", {}).get("ad") if isinstance(body, dict) else None
    if not isinstance(ads, list):
        raise ApiUnavailable("kleinanzeigen app API returned an unexpected search answer")
    return [c for c in (card(ad) for ad in ads if isinstance(ad, dict)) if c]


def parse_ad(body) -> dict:
    ad = body.get(NS + "ad", {}).get("value") if isinstance(body, dict) else None
    if not isinstance(ad, dict) or not re.fullmatch(r"\d{6,}", str(ad.get("id") or "")):
        raise ApiUnavailable("kleinanzeigen app API returned an unexpected ad answer")
    ad_id = str(ad["id"])
    attributes = _attributes(ad)
    details, features = {}, []
    for item in attributes.values():
        label = visible(str(item["label"] or ""))[:80]
        if not label or item["value"] is None:
            continue
        if item["type"] == "BOOLEAN":
            if item["value"] == "true":
                features.append(label)
            continue
        unit = "" if item["unit"] == label else item["unit"]
        details[label] = visible(f"{item['shown'] or item['value']} {unit}".strip())[:200]
    street = _text(ad, "ad-address", "street")
    area = " ".join(x for x in (_text(ad, "ad-address", "zip-code", limit=10), _text(ad, "ad-address", "state", limit=80)) if x)
    poster = str(_value(ad, "poster-type") or "")
    badges = ad.get("userBadges", {}).get("badges") if isinstance(ad.get("userBadges"), dict) else None
    price = _euro(_value(ad, "price", "amount"))
    return {
        "site": NAME, "id": ad_id, "url": _public_url(ad, ad_id), "title": _text(ad, "title", limit=300),
        "unavailable": _value(ad, "ad-status") != "ACTIVE",
        "address": street or area,
        "coordinates": _coordinates(ad),
        "costs": {
            "headline_price_eur": price, "cold_rent_eur": price,
            "warm_rent_eur": _euro(attributes.get("warmmiete", {}).get("value")),
            "extra_costs_eur": _euro(attributes.get("nebenkosten", {}).get("value")),
            "heating_costs_eur": _euro(attributes.get("heizkosten", {}).get("value")),
            "deposit_eur": _euro(attributes.get("kaution", {}).get("value")),
        },
        "size_m2": _number(attributes.get("qm", {}).get("value")), "rooms": _number(attributes.get("zimmer", {}).get("value")),
        "furnished": "furnished_or_partly" if attributes.get("furnished", {}).get("value") == "true" else None,
        "available_from": _available(attributes.get("verfuegbardate")),
        "online_viewing": _viewing(attributes.get("online_tour")),
        "posted": str(_value(ad, "start-date-time") or "")[:10] or None,
        "features": features, "details": details,
        "description": _plain(str(_value(ad, "description") or ""))[:40000],
        "photos": _photos(ad),
        "seller": {
            "name": _text(ad, "contact-name", limit=200),
            "kind": {"PRIVATE": "private", "COMMERCIAL": "commercial"}.get(poster),
            "member_since": str(_value(ad, "user-since-date-time") or "")[:10] or None,
            "badges": [f"{visible(str(b.get('name')))[:40]}: level {visible(str(b.get('level')))[:4]}"
                       for b in (badges if isinstance(badges, list) else [])[:10]
                       if isinstance(b, dict) and str(b.get("level") or "0") != "0"],
        },
        "source": "app_api",
    }


def get(path: str, params: dict[str, str] | None = None, allow_missing: bool = False):
    try:
        response = browser().get(API + path, params=params, headers=headers(), allow_redirects=False)
    except SiteError as exc:
        if getattr(exc, "kind", "") == "rate_limited":
            raise
        raise ApiUnavailable(str(exc)) from exc
    if allow_missing and response.status_code in (404, 410):
        return None
    if response.status_code == 426:
        raise ApiUnavailable("kleinanzeigen app API wants a newer app version; set FLATSEARCH_KA_APP_VERSION")
    if response.status_code in (403, 429):
        raise SiteBlocked(f"kleinanzeigen app API answered HTTP {response.status_code}; stop and wait before trying again")
    if response.status_code != 200:
        raise ApiUnavailable(f"kleinanzeigen app API answered HTTP {response.status_code}")
    if len(response.content) > MAX_BODY_BYTES:
        raise ApiUnavailable("kleinanzeigen app API answer is larger than this server reads")
    try:
        return response.json()
    except ValueError as exc:
        raise ApiUnavailable("kleinanzeigen app API did not answer with JSON") from exc


def search_page(location_id: int, q: SearchQuery, page: int) -> list[dict]:
    return parse_cards(get("/ads.json", search_params(location_id, q, page)))


def listing(ad_id: str) -> dict | None:
    if not re.fullmatch(r"\d{6,12}", ad_id):
        raise ApiUnavailable("no numeric ad id")
    body = get(f"/ads/{ad_id}.json", allow_missing=True)
    return parse_ad(body) if body is not None else None
