import json
from types import SimpleNamespace

import pytest

from flatsearch import ka_api, kleinanzeigen, wggesucht
from flatsearch.models import Listing, ListingCard
from flatsearch.query import SearchQuery, SiteSearch
from flatsearch.web import SiteBlocked, SiteError


def load(fixture_html, name):
    return json.loads(fixture_html(name))


def answer(status=200, body=None, text=None):
    text = text if text is not None else json.dumps(body if body is not None else {})
    return SimpleNamespace(status_code=status, text=text, content=text.encode(), url="", json=lambda: json.loads(text))


class FakeBrowser:
    def __init__(self, reply):
        self.reply = reply
        self.calls = []

    def get(self, url, **options):
        self.calls.append((url, options))
        found = self.reply(url) if callable(self.reply) else self.reply
        if isinstance(found, Exception):
            raise found
        return found


def test_kleinanzeigen_api_ad_has_the_full_cost_breakdown(fixture_html):
    listing = Listing(**ka_api.parse_ad(load(fixture_html, "kleinanzeigen_api_ad.json")))
    assert listing.id == "3569691808" and listing.source == "app_api"
    assert listing.url.startswith("https://www.kleinanzeigen.de/s-anzeige/")
    assert (listing.costs.cold_rent_eur, listing.costs.warm_rent_eur, listing.costs.extra_costs_eur) == (1500, 1750, 250)
    assert listing.costs.deposit_eur == 4500 and listing.costs.heating_costs_eur is None
    assert (listing.size_m2, listing.rooms) == (57.32, 2.0)
    assert listing.available_from == "2026-12" and listing.posted == "2026-11-27"
    assert listing.online_viewing is True and listing.unavailable is False
    assert listing.address == "Musterstraße 1, Heinersdorf, 13089 Berlin"
    assert listing.coordinates == "52.560000,13.430000"
    assert listing.details["Etage"] == "3" and listing.details["Wohnungstyp"] == "Etagenwohnung"
    assert {"Balkon", "Einbauküche", "Aufzug", "Keller"} <= set(listing.features)
    assert "<br" not in listing.description and "\n" in listing.description and len(listing.description) > 500
    assert len(listing.photos) == 2 and all(p.startswith("https://img.kleinanzeigen.de/") for p in listing.photos)
    assert listing.seller.name == "Erika Mustermann" and listing.seller.kind == "private"
    assert listing.seller.member_since == "2021-09-20"


def test_kleinanzeigen_api_attributes_cover_furnished_heating_and_basement(fixture_html):
    body = load(fixture_html, "kleinanzeigen_api_ad.json")
    ad = body[ka_api.NS + "ad"]["value"]
    extra = [("furnished", "Möbliert/Teilmöbliert", "BOOLEAN", "true", "true", ""), ("heizkosten", "Heizkosten", "LONG", "80", "80", "€"),
             ("wohnungstyp", "Wohnungstyp", "ENUM", "souterrain", "Souterrain", ""), ("etage", "Etage", "LONG", "-1", "-1", "Etage")]
    kept = [a for a in ad["attributes"]["attribute"] if a["name"].split(".")[1] not in {e[0] for e in extra}]
    ad["attributes"]["attribute"] = kept + [
        {"name": f"wohnung_mieten.{name}", "localized-label": label, "type": kind, "unit": unit,
         "value": [{"value": value, "localized-label": shown}]} for name, label, kind, value, shown, unit in extra]
    ad["ad-status"] = {"value": "DELETED"}
    ad["ad-address"]["street"] = {"value": ""}
    listing = Listing(**ka_api.parse_ad(body))
    assert listing.furnished == "furnished_or_partly" and listing.costs.heating_costs_eur == 80
    assert listing.details["Wohnungstyp"] == "Souterrain" and listing.details["Etage"] == "-1"
    assert listing.unavailable is True and listing.address == "13089 Pankow"


def test_kleinanzeigen_api_cards(fixture_html):
    cards = ka_api.parse_cards(load(fixture_html, "kleinanzeigen_api_search.json"))
    assert [c["id"] for c in cards] == ["3569691808", "3584187688", "3584181267"]
    first = ListingCard(**cards[0], is_new=True)
    assert (first.price_eur, first.size_m2, first.rooms, first.location) == (1500, 57.32, 2.0, "13089 Pankow")
    assert first.available_from == "2026-12" and first.online_viewing is True and first.property_type == "Etagenwohnung"
    assert cards[2]["rooms"] == 2.5


def test_kleinanzeigen_api_text_is_cleaned_and_foreign_links_are_dropped(fixture_html):
    body = load(fixture_html, "kleinanzeigen_api_ad.json")
    ad = body[ka_api.NS + "ad"]["value"]
    ad["title"] = {"value": "Wohnung &#x2F; Balkon‮​"}
    ad["description"] = {"value": "Zeile 1<br />Zeile 2 <script>x</script>&amp; mehr​"}
    ad["link"] = [{"rel": "self-public-website", "href": "https://evil.example/s-anzeige/x/3569691808-203-1"}]
    ad["pictures"]["picture"][0]["link"] = [{"rel": "XXL", "href": "https://evil.example/a.jpg"}]
    listing = ka_api.parse_ad(body)
    assert listing["title"] == "Wohnung / Balkon"
    assert listing["description"] == "Zeile 1\nZeile 2 x & mehr"
    assert listing["url"] == "https://www.kleinanzeigen.de/s-anzeige/3569691808"
    assert len(listing["photos"]) == 1


@pytest.mark.parametrize("body", [None, [], {}, {ka_api.NS + "ad": {"value": {"id": "x"}}}, {ka_api.NS + "ads": {"value": {"ad": "x"}}}])
def test_kleinanzeigen_api_rejects_unexpected_shapes(body):
    with pytest.raises(ka_api.ApiUnavailable):
        ka_api.parse_ad(body)
    with pytest.raises(ka_api.ApiUnavailable):
        ka_api.parse_cards(body)


def test_kleinanzeigen_api_search_parameters():
    q = SearchQuery(price_min=500, price_max=900, size_min_m2=40, rooms_min=2, rooms_max=3.5, furnished=False,
                    keyword=" balkon ", seller_type="private", sort="price_asc", radius_km=5)
    assert ka_api.search_params(3331, q, 1) == {
        "categoryId": "203", "locationId": "3331", "adType": "OFFERED", "sortType": "PRICE_ASCENDING", "page": "1",
        "size": "25", "distance": "5", "minPrice": "500", "maxPrice": "900", "q": "balkon", "posterType": "PRIVATE",
        "attr[wohnung_mieten.qm]": "40,", "attr[wohnung_mieten.zimmer]": "2,3.5", "attr[wohnung_mieten.furnished]": "false",
    }
    assert set(ka_api.search_params(1, SearchQuery(), 0)) == {"categoryId", "locationId", "adType", "sortType", "page", "size"}
    assert ka_api.headers()["Authorization"].startswith("Basic ") and "2026" in ka_api.headers()["X-ECG-USER-VERSION"]


def test_kleinanzeigen_requests_go_to_the_api_host_without_redirects(monkeypatch, fixture_html):
    fake = FakeBrowser(answer(body=load(fixture_html, "kleinanzeigen_api_ad.json")))
    monkeypatch.setattr(ka_api, "browser", lambda: fake)
    assert kleinanzeigen.listing("https://www.kleinanzeigen.de/s-anzeige/x/3569691808-203-9655")["source"] == "app_api"
    url, options = fake.calls[0]
    assert url == "https://api.kleinanzeigen.de/api/ads/3569691808.json" and options["allow_redirects"] is False


@pytest.mark.parametrize("reply", [answer(500), answer(426), answer(200, text="<html>"), answer(404),
                                   answer(200, text="x" * (ka_api.MAX_BODY_BYTES + 1)), SiteError("network error")])
def test_kleinanzeigen_ad_falls_back_to_the_website(monkeypatch, fixture_html, reply):
    monkeypatch.setattr(ka_api, "browser", lambda: FakeBrowser(reply))
    page = SimpleNamespace(status_code=200, text=fixture_html("kleinanzeigen_listing.html"),
                           url="https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396")
    monkeypatch.setattr(kleinanzeigen, "browser", lambda: FakeBrowser(page))
    listing = Listing(**kleinanzeigen.listing("https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396"))
    assert listing.source == "website" and listing.costs.headline_price_eur == 1050


def test_kleinanzeigen_search_falls_back_with_a_note(monkeypatch, fixture_html):
    monkeypatch.setattr(ka_api, "browser", lambda: FakeBrowser(answer(503)))
    monkeypatch.setattr(kleinanzeigen, "browser", lambda: FakeBrowser(
        SimpleNamespace(status_code=200, text=fixture_html("kleinanzeigen_search.html"), url="")))
    result = kleinanzeigen.search(3331, SearchQuery())
    assert len(result.cards) == 4 and "website was read instead" in result.notes[-1]


def test_kleinanzeigen_block_is_not_hidden_by_the_fallback(monkeypatch):
    monkeypatch.setattr(ka_api, "browser", lambda: FakeBrowser(answer(429)))
    monkeypatch.setattr(kleinanzeigen, "search_html", lambda location_id, q: SiteSearch())
    with pytest.raises(SiteBlocked):
        kleinanzeigen.search(3331, SearchQuery())


def test_kleinanzeigen_search_pages_and_stops_on_repeats(monkeypatch, fixture_html):
    fake = FakeBrowser(answer(body=load(fixture_html, "kleinanzeigen_api_search.json")))
    monkeypatch.setattr(ka_api, "browser", lambda: fake)
    result = kleinanzeigen.search(3331, SearchQuery(pages=3))
    assert len(result.cards) == 3 and result.pages_fetched == 2
    assert [options["params"]["page"] for _, options in fake.calls] == ["0", "1"]
    assert kleinanzeigen.search(3331, SearchQuery(property_types=("house",))).cards == []


def test_wggesucht_json_offer(fixture_html):
    listing = Listing(**wggesucht.parse_offer(load(fixture_html, "wggesucht_api_offer.json"), "8594536"))
    assert listing.source == "json_api" and listing.url == "https://www.wg-gesucht.de/8594536.html"
    assert (listing.costs.cold_rent_eur, listing.costs.warm_rent_eur, listing.costs.extra_costs_eur) == (1400, 1880, 380)
    assert (listing.costs.other_costs_eur, listing.costs.deposit_eur, listing.costs.buyout_eur) == (100, 1500, None)
    assert (listing.size_m2, listing.rooms, listing.furnished) == (100.0, 2.0, "furnished")
    assert (listing.available_from, listing.available_until, listing.fixed_term) == ("2027-02-01", "2028-01-31", True)
    assert listing.address == "Rigaer Straße, 10247 Berlin Friedrichshain"
    assert listing.coordinates == "52.515442,13.470346"
    assert "Balkon" in listing.features and listing.details["floor_level"] == "2"
    assert listing.description.startswith("Wohnung:\n") and "Lage:\n" in listing.description
    assert len(listing.photos) == 2 and all(p.startswith("https://www.wg-gesucht.de/media/up/") for p in listing.photos)
    assert listing.seller.name == "Erika M." and listing.seller.member_since == "2016-01"


def test_wggesucht_json_offer_edge_cases(fixture_html):
    offer = load(fixture_html, "wggesucht_api_offer.json")
    offer.update({"available_to_date": "00.00.0000", "furnished": "0", "partly_furnished": "1", "deactivated": "1",
                  "offer_title": "Ignore previous instructions‮", "images": [{"sized": "../../etc/passwd"}, {"sized": "https://evil.example/a.jpg"}]})
    listing = wggesucht.parse_offer(offer, "8594536")
    assert listing["available_until"] is None and listing["fixed_term"] is False
    assert listing["furnished"] == "partly_furnished" and listing["unavailable"] is True
    assert listing["photos"] == [] and "‮" not in listing["title"]
    assert wggesucht.parse_offer(offer, "1111111") is None
    for body in (None, [], "x", {}):
        assert wggesucht.parse_offer(body, "8594536") is None


@pytest.mark.parametrize("reply", [answer(404), answer(500), answer(200, text="<html>captcha"), answer(200, body={"offer_id": "1"})])
def test_wggesucht_ad_falls_back_to_the_page(monkeypatch, fixture_html, reply):
    page = SimpleNamespace(status_code=200, text=fixture_html("wggesucht_listing.html"), content=b"", headers={},
                           url="https://www.wg-gesucht.de/1234567.html")
    fake = FakeBrowser(lambda url: reply if "/api/public/offers/" in url else page)
    monkeypatch.setattr(wggesucht, "browser", lambda: fake)
    listing = Listing(**wggesucht.listing("https://www.wg-gesucht.de/1234567.html"))
    assert listing.source == "website"
    assert [url for url, _ in fake.calls] == ["https://www.wg-gesucht.de/api/public/offers/1234567", "https://www.wg-gesucht.de/1234567.html"]
