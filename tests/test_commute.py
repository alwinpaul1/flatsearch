import datetime as dt
import json
from pathlib import Path

import pytest

from flatsearch import commute, config

FIXTURES = Path(__file__).parent / "fixtures"
DAY = dt.date(2027, 1, 12)
CHAIN = "db=rest:http://db.invalid?profile=dbnav,transitous=motis:http://motis.invalid,dbweb=rest:http://db.invalid?profile=dbweb"


def leg(name, mode, start, end, origin="A", destination="B"):
    return {"line": {"name": name, "mode": mode}, "departure": start, "arrival": end,
            "origin": {"name": origin}, "destination": {"name": destination}}


def walk(metres, start, end):
    return {"walking": True, "distance": metres, "departure": start, "arrival": end,
            "origin": {"name": "x"}, "destination": {"name": "y"}}


def test_summarise_journey_counts_walking_and_transfers():
    journey = {"legs": [walk(200, "2030-01-07T08:00:00+01:00", "2030-01-07T08:03:00+01:00"),
                        leg("U8", "train", "2030-01-07T08:04:00+01:00", "2030-01-07T08:14:00+01:00"),
                        leg("S5", "train", "2030-01-07T08:18:00+01:00", "2030-01-07T08:30:00+01:00"),
                        walk(100, "2030-01-07T08:30:00+01:00", "2030-01-07T08:32:00+01:00")]}
    summary = commute.summarise_journey(journey)
    assert summary["minutes"] == 32
    assert summary["transfers"] == 1
    assert summary["walking_m"] == 300
    assert summary["replacement_bus"] is False
    assert summary["legs"][1] == "U8 A → B"


def test_bus_under_rail_line_name_is_flagged():
    journey = {"legs": [leg("S3", "bus", "2030-01-07T08:00:00+01:00", "2030-01-07T08:40:00+01:00")]}
    assert commute.summarise_journey(journey)["replacement_bus"] is True
    regular = {"legs": [leg("M41", "bus", "2030-01-07T08:00:00+01:00", "2030-01-07T08:40:00+01:00")]}
    assert commute.summarise_journey(regular)["replacement_bus"] is False


def test_fastest_minutes_prefers_regular_service():
    days = [{"journey": {"minutes": 30, "replacement_bus": True}}, {"journey": {"minutes": 41, "replacement_bus": False}},
            {"journey": None}]
    assert commute.fastest_minutes(days) == 41
    assert commute.fastest_minutes([{"journey": {"minutes": 30, "replacement_bus": True}}]) == 30
    assert commute.fastest_minutes([{"journey": None}]) is None


def test_next_weekday_skips_weekend():
    assert commute.next_weekday(dt.date(2030, 1, 4)) == dt.date(2030, 1, 7)
    assert commute.next_weekday(dt.date(2030, 1, 7)) == dt.date(2030, 1, 8)


def test_coordinates_need_no_lookup():
    provider = {"name": "x", "kind": "rest", "url": "http://x.invalid", "params": {}}
    place = commute.resolve_place(provider, "52.5251, 13.3694")
    assert (place["latitude"], place["longitude"]) == (52.5251, 13.3694)
    assert commute.motis_place(provider, "52.5251,13.3694")["name"] == "52.5251,13.3694"


def test_replacement_bus_with_national_line_names():
    assert commute.is_replacement_bus({"name": "Bus SEV", "mode": "bus", "product": "bus"}) is True
    assert commute.is_replacement_bus({"name": "Bus RE 5", "mode": "bus", "product": "bus"}) is True
    assert commute.is_replacement_bus({"name": "Bus EV", "mode": "bus", "product": "bus"}) is True
    assert commute.is_replacement_bus({"name": "Bus 100", "mode": "bus", "product": "bus"}) is False
    assert commute.is_replacement_bus({"name": "Bus X5", "mode": "bus", "product": "bus"}) is False
    assert commute.is_replacement_bus({"name": "S 3", "mode": "train", "product": "suburban"}) is False


def test_replacement_flag_is_null_without_line_names():
    journey = {"legs": [{"line": {"mode": "bus"}, "departure": "2030-01-07T08:00:00+01:00", "arrival": "2030-01-07T08:10:00+01:00",
                         "origin": {"name": "A"}, "destination": {"name": "B"}}]}
    assert commute.summarise_journey(journey)["replacement_bus"] is None


def test_provider_chain_parsing(monkeypatch):
    monkeypatch.delenv("FLATSEARCH_TRANSIT_PROVIDERS", raising=False)
    assert [(p["name"], p["kind"]) for p in config.transit_providers()] == [("transitous", "motis")]
    monkeypatch.setenv("FLATSEARCH_TRANSIT_PROVIDERS", CHAIN)
    chain = config.transit_providers()
    assert [p["name"] for p in chain] == ["db", "transitous", "dbweb"]
    assert chain[0] == {"name": "db", "kind": "rest", "url": "http://db.invalid", "params": {"profile": "dbnav"}}
    monkeypatch.setenv("FLATSEARCH_TRANSIT_PROVIDERS", "broken")
    with pytest.raises(ValueError):
        config.transit_providers()
    monkeypatch.setenv("FLATSEARCH_CONTACT", "https://example.org/project")
    assert config.user_agent("1.0") == "flatsearch-mcp/1.0 (+https://example.org/project)"


class FakeApis:
    def __init__(self, failing=(), empty=()):
        self.failing, self.empty, self.calls = set(failing), set(empty), []
        self.rest = json.loads((FIXTURES / "rest_api.json").read_text())
        self.plan = json.loads((FIXTURES / "motis_plan.json").read_text())
        self.geocode = json.loads((FIXTURES / "motis_geocode.json").read_text())

    def __call__(self, provider, path, params):
        self.calls.append((provider["name"], path))
        if provider["name"] in self.failing:
            raise commute.TransitError(f"{provider['name']}: HTTP 500")
        if path == "/locations":
            return self.rest["locations"]
        if path == "/journeys":
            return {"journeys": []} if provider["name"] in self.empty else self.rest["journeys"]
        if path == "/api/v1/geocode":
            return self.geocode
        return {"itineraries": [], "direct": []} if provider["name"] in self.empty else self.plan


def run(monkeypatch, **faults):
    monkeypatch.setenv("FLATSEARCH_TRANSIT_PROVIDERS", CHAIN)
    apis = FakeApis(**faults)
    monkeypatch.setattr(commute, "_fetch", apis)
    return apis, commute.commute("Schanzenstraße 10, Hamburg", "53.55231,9.993946", dt.time(8, 0), "departure", [DAY])


def test_first_provider_answers(monkeypatch):
    apis, result = run(monkeypatch)
    assert result["source"] == "db" and result["failed_providers"] == []
    assert {name for name, _ in apis.calls} == {"db"}
    journey = result["days"][0]["journey"]
    assert journey["minutes"] == 25 and journey["transfers"] == 1 and journey["walking_m"] == 650
    assert journey["replacement_bus"] is True
    assert journey["legs"][1] == "S 5 Hamburg Sternschanze → Hamburg Hbf"


def test_error_falls_through_to_the_second_provider(monkeypatch):
    apis, result = run(monkeypatch, failing=["db"])
    assert result["source"] == "transitous"
    assert result["failed_providers"] == ["db: HTTP 500"]
    journey = result["days"][0]["journey"]
    assert journey["minutes"] == 19 and journey["transfers"] == 1 and journey["walking_m"] == 715
    assert journey["replacement_bus"] is False
    assert journey["departure"] == "2027-01-12T08:06:00+01:00"
    assert result["origin"]["name"] == "Schanzenstraße 10, 20357 Hamburg"
    assert "Transitous" in result["attribution"]


def test_empty_result_falls_through_in_order(monkeypatch):
    apis, result = run(monkeypatch, failing=["db"], empty=["transitous"])
    assert result["source"] == "dbweb"
    assert [f.split(":")[0] for f in result["failed_providers"]] == ["db", "transitous"]
    order = []
    for name, _ in apis.calls:
        if name not in order:
            order.append(name)
    assert order == ["db", "transitous", "dbweb"]


def test_every_provider_failing_raises_with_all_reasons(monkeypatch):
    with pytest.raises(commute.TransitError) as failure:
        run(monkeypatch, failing=["db", "transitous", "dbweb"])
    assert all(name in str(failure.value) for name in ("db:", "transitous:", "dbweb:"))


def test_answers_are_cached(monkeypatch):
    apis, first = run(monkeypatch)
    count = len(apis.calls)
    again = commute.commute("Schanzenstraße 10, Hamburg", "53.55231,9.993946", dt.time(8, 0), "departure", [DAY])
    assert first["cached"] is False and again["cached"] is True and len(apis.calls) == count


def test_summarise_itinerary_flags_bus_under_rail_name():
    plan = json.loads((FIXTURES / "motis_plan.json").read_text())
    itinerary = plan["itineraries"][0]
    assert commute.summarise_itinerary(itinerary)["replacement_bus"] is False
    itinerary["legs"][1]["mode"] = "BUS"
    assert commute.summarise_itinerary(itinerary)["replacement_bus"] is True
    itinerary["legs"][1]["routeShortName"] = None
    itinerary["legs"][1]["displayName"] = None
    assert commute.summarise_itinerary(itinerary)["replacement_bus"] is None


class FakeLocal:
    def __init__(self):
        self.calls = []
        self.photon = json.loads((FIXTURES / "photon.json").read_text())
        self.stops = json.loads((FIXTURES / "motis_stops.json").read_text())
        self.plan = json.loads((FIXTURES / "motis_plan.json").read_text())

    def __call__(self, provider, path, params):
        self.calls.append((provider["name"], path, params))
        if path == "/api":
            return self.photon
        if path == "/api/v1/map/stops":
            if float(params["min"].split(",")[0]) < 53.54:
                return [{"name": "Zielplatz", "stopId": "de_ziel", "lat": 53.531, "lon": 10.051}]
            return self.stops
        ride_only = [leg for leg in self.plan["itineraries"][0]["legs"][1:-1]]
        return {"itineraries": [{"legs": ride_only}], "direct": []}


def test_stop_based_provider_estimates_the_walks(monkeypatch):
    monkeypatch.setenv("FLATSEARCH_TRANSIT_PROVIDERS", "motis-local=motis-stops:http://motis.invalid")
    apis = FakeLocal()
    monkeypatch.setattr(commute, "_fetch", apis)
    result = commute.commute("Schanzenstraße 10, Hamburg", "53.5300,10.0500", dt.time(8, 0), "departure", [DAY])
    assert result["source"] == "motis-local" and "DELFI" in result["attribution"] and "OpenStreetMap" in result["attribution"]
    assert result["origin"]["name"] == "Schanzenstraße 10, 20357 Hamburg"
    journey = result["days"][0]["journey"]
    assert journey["walking_estimated"] is True
    assert journey["legs"][0].startswith("walk about ") and "Neuer Pferdemarkt (estimated)" in journey["legs"][0]
    assert journey["legs"][1] == "S5 Sternschanze (Messe) → Hamburg Hbf"
    assert journey["legs"][-1].endswith("(estimated)")
    assert journey["transfers"] == 1 and journey["replacement_bus"] is False
    assert journey["minutes"] > 8
    plans = [params for _, path, params in apis.calls if path == "/api/v5/plan"]
    assert {p["fromPlace"] for p in plans} == {"de_000011101811", "de_de:02000:84950"}
    assert {p["toPlace"] for p in plans} == {"de_ziel"}
    assert all(p["time"] > "2027-01-12T07:00:00Z" for p in plans)
    assert journey["legs"][-1] == "walk about 168 m from Zielplatz (estimated)"


def test_nearby_stops_are_deduplicated_sorted_and_limited(monkeypatch):
    apis = FakeLocal()
    monkeypatch.setattr(commute, "_fetch", apis)
    provider = {"name": "motis-local", "kind": "motis-stops", "url": "http://motis.invalid", "params": {}}
    stops = commute.nearby_stops(provider, {"latitude": 53.5596519, "longitude": 9.9646888})
    assert [s["name"] for s in stops] == ["Neuer Pferdemarkt", "Sternschanze (Messe)"]
    assert stops[0]["id"] == "de_000011101811" and stops[0]["metres"] < stops[1]["metres"]


def test_walk_estimate_rounds_up_to_minutes():
    metres, duration = commute.walk_estimate(500)
    assert metres == 650 and duration == dt.timedelta(minutes=9)
    assert round(commute.distance_m({"latitude": 52.5, "longitude": 13.4}, {"latitude": 52.5, "longitude": 13.41})) in range(670, 685)
