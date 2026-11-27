from flatsearch import kleinanzeigen, wggesucht
from flatsearch.models import Listing, ListingCard
from flatsearch.query import SearchQuery


def test_kleinanzeigen_search_cards(fixture_html):
    cards = kleinanzeigen.parse_list(fixture_html("kleinanzeigen_search.html"))
    assert len(cards) == 4
    first = cards[0]
    assert first["id"] == "3572361130"
    assert first["url"].startswith("https://www.kleinanzeigen.de/s-anzeige/")
    assert first["price_eur"] == 1050
    assert first["size_m2"] == 54.0
    assert first["rooms"] == 2.0
    assert first["location"] == "12049 Neukölln"
    for card in cards:
        ListingCard(**card, is_new=True)


def test_kleinanzeigen_listing(fixture_html):
    data = kleinanzeigen.parse_listing(fixture_html("kleinanzeigen_listing.html"), "https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396")
    listing = Listing(**data)
    assert listing.id == "3572361130"
    assert listing.unavailable is False
    assert listing.costs.headline_price_eur == 1050
    assert listing.costs.deposit_eur == 700
    assert listing.costs.warm_rent_eur is None
    assert listing.size_m2 == 54.0
    assert listing.rooms == 2.0
    assert listing.furnished == "furnished_or_partly"
    assert listing.available_from == "2026-12"
    assert listing.fixed_term is None
    assert listing.online_viewing is True
    assert listing.posted == "2026-11-15"
    assert listing.address == "12049 Berlin - Neukölln"
    assert "Zwischenmiete" in listing.description
    assert listing.seller.kind == "private"
    assert listing.seller.member_since == "2018-10-09"
    assert listing.seller.name == "Erika Mustermann"
    assert "Freundlich" in listing.seller.badges


def test_kleinanzeigen_missing_ad_is_unavailable():
    data = kleinanzeigen.parse_listing("<html><body></body></html>", "https://www.kleinanzeigen.de/s-anzeige/x/1234567890-203-1", 404)
    listing = Listing(**data)
    assert listing.unavailable is True
    assert listing.id == "1234567890"


def test_wggesucht_search_cards(fixture_html):
    cards = wggesucht.parse_list(fixture_html("wggesucht_search.html"))
    assert len(cards) == 4
    first = cards[0]
    assert first["id"] == "14425315"
    assert first["url"] == "https://www.wg-gesucht.de/wohnungen-in-Berlin-Passauer-Strae-10789-Berlin.14425315.html"
    assert first["price_eur"] == 1490
    assert first["size_m2"] == 65.0
    assert first["rooms"] == 2.0
    assert first["property_type"] == "2-Zimmer-Wohnung"
    assert first["available_from"] == "2026-11-27"
    assert first["available_until"] is None
    assert first["fixed_term"] is False
    assert first["provider"] == "Max M."
    assert first["online_viewing"] is True
    for card in cards:
        ListingCard(**card, is_new=False)


def test_wggesucht_listing(fixture_html):
    listing = Listing(**wggesucht.parse_listing(fixture_html("wggesucht_listing.html"), "14425315"))
    assert listing.url == "https://www.wg-gesucht.de/14425315.html"
    assert listing.unavailable is False
    assert listing.costs.cold_rent_eur == 1400
    assert listing.costs.warm_rent_eur == 1490
    assert listing.costs.extra_costs_eur == 90
    assert listing.costs.deposit_eur == 1400
    assert listing.costs.buyout_eur is None
    assert listing.size_m2 == 65.0
    assert listing.rooms == 2.0
    assert listing.furnished == "furnished"
    assert listing.available_from == "2026-11-27"
    assert listing.available_until is None
    assert listing.fixed_term is False
    assert listing.address.startswith("Passauer Straße, 10789 Berlin")
    assert listing.description.startswith("Schöne und komfortable Wohnung")
    assert "Benötigte Unterlagen" not in listing.description
    assert listing.seller.member_since == "2026-11"
    assert set(listing.sections) == {"costs", "property"}


def test_kleinanzeigen_search_url():
    plain = kleinanzeigen.search_url(9409, SearchQuery())
    assert plain == "https://www.kleinanzeigen.de/s-wohnung-mieten/ort/sortierung:neuste/c203l9409"
    full = kleinanzeigen.search_url(3331, SearchQuery(price_min=300, price_max=1500, size_min_m2=30, rooms_min=1, rooms_max=2.5,
                                                    furnished=True, keyword="Balkon Altbau", seller_type="private",
                                                    sort="price_asc", radius_km=10), page=2)
    assert full == ("https://www.kleinanzeigen.de/s-wohnung-mieten/ort/seite:2/anbieter:privat/sortierung:preis/preis:300:1500/"
                    "balkon-altbau-moebliert/k0c203l3331r10+wohnung_mieten.qm_d:30%2C+wohnung_mieten.zimmer_d:1%2C2.5")


def test_wggesucht_search_url():
    plain = wggesucht.search_url(55, SearchQuery())
    assert plain == ("https://www.wg-gesucht.de/wohnungen-in-Stadt.55.1+2.1.0.html?offer_filter=1&city_id=55&sort_column=0"
                     "&sort_order=0&noDeact=1&categories%5B%5D=1&categories%5B%5D=2")
    full = wggesucht.search_url(8, SearchQuery(price_max=1500, size_min_m2=30, rooms_max=2, furnished=False, lease="permanent",
                                             property_types=("shared_room",)), page=1, prefix="/wg-zimmer-in-Berlin.8.0.1")
    assert full == ("https://www.wg-gesucht.de/wg-zimmer-in-Berlin.8.0.1.1.html?offer_filter=1&city_id=8&sort_column=0"
                    "&sort_order=0&noDeact=1&categories%5B%5D=0&rent_types%5B%5D=2&rMax=1500&sMin=30&rmMax=2&fur=2")


def test_unsupported_filters_are_reported():
    q = SearchQuery(furnished=True, lease="permanent", keyword="balkon", seller_type="private", radius_km=5)
    assert len(kleinanzeigen.unsupported(q)) == 2
    assert len(wggesucht.unsupported(q)) == 3
    assert kleinanzeigen.unsupported(SearchQuery()) == []
    assert wggesucht.unsupported(SearchQuery()) == []
