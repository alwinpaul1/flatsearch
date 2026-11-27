import datetime as dt
import hashlib
import json
import math
import re
import time as clock
from importlib.metadata import PackageNotFoundError, version
from zoneinfo import ZoneInfo

from curl_cffi import requests

from . import store
from .config import geocoder_url, transit_providers, transit_timeout_seconds, user_agent

TIMEZONE = ZoneInfo("Europe/Berlin")
CACHE_SECONDS = 24 * 3600
COORDINATES = re.compile(r"^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$")


class TransitError(Exception):
    pass


class PlaceNotFound(TransitError):
    pass


def next_weekday(today: dt.date | None = None) -> dt.date:
    day = (today or dt.datetime.now(TIMEZONE).date()) + dt.timedelta(days=1)
    while day.weekday() >= 5:
        day += dt.timedelta(days=1)
    return day


REPLACEMENT_WORDS = re.compile(r"\b(SEV|EV|Ersatz\w*|Schienenersatz\w*)\b", re.I)
RAIL_LINE = re.compile(r"^(ICE|IC|EC|RE|RB|IRE|S|U)\s?\d", re.I)


MOTIS_BUS_MODES = ("BUS", "COACH")
ATTRIBUTION = {"motis": "Transitous (https://transitous.org/sources) and OpenStreetMap contributors",
               "motis-stops": ("Timetable: DELFI e.V. (https://www.delfi.de), CC BY 4.0. "
                               "Geocoding: Photon, © OpenStreetMap contributors, ODbL"),
               "rest": "transport.rest API (derhuerst), operator timetable data"}
GERMANY_BBOX = "5.8,47.2,15.1,55.1"
STOP_RADIUS_M = 1000
STOPS_PER_END = 3
DETOUR_FACTOR = 1.3
WALK_METRES_PER_SECOND = 1.25


def _agent() -> str:
    try:
        return user_agent(version("flatsearch"))
    except PackageNotFoundError:
        return user_agent("0")


def _fetch(provider: dict, path: str, params: dict) -> dict | list:
    try:
        response = requests.get(f"{provider['url']}{path}", params={**params, **provider["params"]},
                                timeout=transit_timeout_seconds(), headers={"User-Agent": _agent()})
    except requests.RequestsError as exc:
        raise TransitError(f"{provider['name']}: unreachable or timed out") from exc
    if response.status_code != 200:
        raise TransitError(f"{provider['name']}: HTTP {response.status_code}")
    try:
        return response.json()
    except ValueError as exc:
        raise TransitError(f"{provider['name']}: unreadable answer") from exc


def _coordinates(query: str) -> dict | None:
    m = COORDINATES.match(query)
    if not m:
        return None
    return {"query": query, "name": query.strip(), "latitude": float(m.group(1)), "longitude": float(m.group(2))}


def motis_place(provider: dict, query: str) -> dict:
    fixed = _coordinates(query)
    if fixed:
        return fixed
    hits = _fetch(provider, "/api/v1/geocode", {"text": query})
    if not hits:
        raise PlaceNotFound(f"no place found for {query!r}")
    hit = hits[0]
    area = next((a["name"] for a in hit.get("areas", []) if a.get("default")), "")
    street = " ".join(x for x in (hit.get("street"), hit.get("houseNumber")) if x)
    label = ", ".join(x for x in (street or hit.get("name"), " ".join(x for x in (hit.get("zip"), area) if x)) if x)
    return {"query": query, "name": label or query, "latitude": hit["lat"], "longitude": hit["lon"]}


def summarise_itinerary(itinerary: dict) -> dict:
    legs = itinerary["legs"]
    start = dt.datetime.fromisoformat(legs[0]["startTime"].replace("Z", "+00:00")).astimezone(TIMEZONE)
    end = dt.datetime.fromisoformat(legs[-1]["endTime"].replace("Z", "+00:00")).astimezone(TIMEZONE)
    steps, replacement, unknown, walking, rides = [], False, False, 0, 0
    for leg in legs:
        if leg.get("mode") == "WALK":
            metres = int(leg.get("distance") or 0)
            if metres:
                walking += metres
                steps.append(f"walk {metres} m")
            continue
        label = leg.get("routeShortName") or leg.get("displayName")
        name = label or leg.get("mode", "?")
        rides += 1
        if not label:
            unknown = True
        elif is_replacement_bus({"name": name, "mode": "bus" if leg.get("mode") in MOTIS_BUS_MODES else "train"}):
            replacement = True
        steps.append(f"{name} {leg['from'].get('name', '')} → {leg['to'].get('name', '')}")
    return {"minutes": int((end - start).total_seconds() // 60), "departure": start.isoformat(),
            "arrival": end.isoformat(), "transfers": max(rides - 1, 0), "walking_m": walking,
            "legs": steps, "replacement_bus": True if replacement else (None if unknown else False)}


def _motis_day(provider: dict, origin: dict, destination: dict, day: dt.date, time: dt.time, time_is: str) -> dict:
    when = dt.datetime.combine(day, time, tzinfo=TIMEZONE).astimezone(dt.timezone.utc)
    params = {"fromPlace": f"{origin['latitude']},{origin['longitude']}",
              "toPlace": f"{destination['latitude']},{destination['longitude']}",
              "time": when.strftime("%Y-%m-%dT%H:%M:%SZ"), "arriveBy": "true" if time_is == "arrival" else "false"}
    try:
        data = _fetch(provider, "/api/v5/plan", params)
    except TransitError as exc:
        return {"date": day.isoformat(), "journey": None, "error": str(exc)}
    options = [i for i in data.get("itineraries", []) + data.get("direct", []) if i.get("legs")]
    options = [i for i in options if i in data.get("itineraries", []) or all(l.get("mode") == "WALK" for l in i["legs"])]
    summaries = [summarise_itinerary(i) for i in options]
    best = min(summaries, key=lambda s: s["minutes"]) if summaries else None
    return {"date": day.isoformat(), "journey": best, "error": None if best else "no connection found"}


def distance_m(a: dict, b: dict) -> float:
    lat1, lat2 = math.radians(a["latitude"]), math.radians(b["latitude"])
    dlat, dlon = lat2 - lat1, math.radians(b["longitude"] - a["longitude"])
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 6371000 * 2 * math.asin(math.sqrt(h))


def walk_estimate(metres: float) -> tuple[int, dt.timedelta]:
    path = metres * DETOUR_FACTOR
    return int(round(path)), dt.timedelta(minutes=math.ceil(path / WALK_METRES_PER_SECOND / 60))


def photon_place(provider: dict, query: str) -> dict:
    fixed = _coordinates(query)
    if fixed:
        return fixed
    geocoder = {"name": f"{provider['name']} geocoder", "url": geocoder_url(), "params": {}}
    features = _fetch(geocoder, "/api", {"q": query, "limit": 1, "lang": "de", "bbox": GERMANY_BBOX}).get("features", [])
    if not features:
        raise PlaceNotFound(f"{provider['name']}: no place found for {query!r}")
    longitude, latitude = features[0]["geometry"]["coordinates"][:2]
    found = features[0].get("properties", {})
    street = " ".join(x for x in (found.get("street"), found.get("housenumber")) if x)
    label = ", ".join(x for x in (found.get("name") or street, " ".join(x for x in (found.get("postcode"), found.get("city")) if x)) if x)
    return {"query": query, "name": label or query, "latitude": latitude, "longitude": longitude}


def nearby_stops(provider: dict, place: dict) -> list[dict]:
    dlat = STOP_RADIUS_M / 111320
    dlon = dlat / max(math.cos(math.radians(place["latitude"])), 0.2)
    stops = _fetch(provider, "/api/v1/map/stops", {
        "min": f"{place['latitude'] - dlat},{place['longitude'] - dlon}",
        "max": f"{place['latitude'] + dlat},{place['longitude'] + dlon}"})
    nearest: dict[str, dict] = {}
    for stop in stops:
        metres = distance_m(place, {"latitude": stop["lat"], "longitude": stop["lon"]})
        if metres <= STOP_RADIUS_M and metres < nearest.get(stop["name"], {"metres": math.inf})["metres"]:
            nearest[stop["name"]] = {"id": stop["stopId"], "name": stop["name"], "metres": metres}
    return sorted(nearest.values(), key=lambda s: s["metres"])[:STOPS_PER_END]


def _stops_day(provider: dict, origin: dict, destination: dict, day: dt.date, time: dt.time, time_is: str) -> dict:
    when = dt.datetime.combine(day, time, tzinfo=TIMEZONE)
    arrive = time_is == "arrival"
    direct_m, direct_time = walk_estimate(distance_m(origin, destination))
    candidates = []
    if direct_m <= STOP_RADIUS_M * 2:
        start = when - direct_time if arrive else when
        candidates.append({"minutes": int(direct_time.total_seconds() // 60), "departure": start.isoformat(),
                           "arrival": (start + direct_time).isoformat(), "transfers": 0, "walking_m": direct_m,
                           "legs": [f"walk about {direct_m} m (estimated)"], "replacement_bus": False,
                           "walking_estimated": True})
    try:
        for first in nearby_stops(provider, origin):
            walk_in_m, walk_in = walk_estimate(first["metres"])
            for last in nearby_stops(provider, destination):
                walk_out_m, walk_out = walk_estimate(last["metres"])
                moment = (when - walk_out if arrive else when + walk_in).astimezone(dt.timezone.utc)
                data = _fetch(provider, "/api/v5/plan", {
                    "fromPlace": first["id"], "toPlace": last["id"], "time": moment.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "arriveBy": "true" if arrive else "false"})
                for itinerary in data.get("itineraries", []):
                    if not any(leg.get("mode") != "WALK" for leg in itinerary.get("legs", [])):
                        continue
                    ride = summarise_itinerary(itinerary)
                    start = dt.datetime.fromisoformat(ride["departure"]) - walk_in
                    end = dt.datetime.fromisoformat(ride["arrival"]) + walk_out
                    candidates.append({
                        "minutes": int((end - start).total_seconds() // 60), "departure": start.isoformat(),
                        "arrival": end.isoformat(), "transfers": ride["transfers"],
                        "walking_m": walk_in_m + walk_out_m + ride["walking_m"],
                        "legs": [f"walk about {walk_in_m} m to {first['name']} (estimated)", *ride["legs"],
                                 f"walk about {walk_out_m} m from {last['name']} (estimated)"],
                        "replacement_bus": ride["replacement_bus"], "walking_estimated": True})
    except TransitError as exc:
        if not candidates:
            return {"date": day.isoformat(), "journey": None, "error": str(exc)}
    best = min(candidates, key=lambda c: (c["minutes"], c["arrival"])) if candidates else None
    return {"date": day.isoformat(), "journey": best,
            "error": None if best else f"no connection found from stops within {STOP_RADIUS_M} m"}


def resolve_place(provider: dict, query: str) -> dict:
    fixed = _coordinates(query)
    if fixed:
        return fixed
    hits = _fetch(provider, "/locations", {"query": query, "results": 1, "stops": "false", "poi": "false", "addresses": "true"})
    if not hits:
        raise PlaceNotFound(f"no address found for {query!r} in the transit network's area")
    hit = hits[0]
    return {"query": query, "name": hit.get("address") or hit.get("name") or query,
            "latitude": hit["latitude"], "longitude": hit["longitude"]}


def is_replacement_bus(line: dict) -> bool:
    if line.get("mode") != "bus" and line.get("product") != "bus":
        return False
    name = re.sub(r"^Bus\s+", "", line.get("name") or "", flags=re.I)
    return bool(RAIL_LINE.match(name) or REPLACEMENT_WORDS.search(line.get("name") or ""))


def summarise_journey(journey: dict) -> dict:
    legs = journey["legs"]
    start = dt.datetime.fromisoformat(legs[0].get("departure") or legs[0]["plannedDeparture"])
    end = dt.datetime.fromisoformat(legs[-1].get("arrival") or legs[-1]["plannedArrival"])
    steps, replacement, unknown, walking, rides = [], False, False, 0, 0
    for leg in legs:
        if leg.get("walking"):
            if leg.get("distance"):
                walking += int(leg["distance"])
                steps.append(f"walk {leg['distance']} m")
            continue
        line = leg.get("line") or {}
        name = line.get("name") or "?"
        rides += 1
        if not line.get("name"):
            unknown = True
        elif is_replacement_bus(line):
            replacement = True
        steps.append(f"{name} {leg['origin'].get('name', '')} → {leg['destination'].get('name', '')}")
    return {"minutes": int((end - start).total_seconds() // 60), "departure": start.isoformat(),
            "arrival": end.isoformat(), "transfers": max(rides - 1, 0), "walking_m": walking,
            "legs": steps, "replacement_bus": True if replacement else (None if unknown else False)}


def best_journey(journeys: list[dict]) -> dict | None:
    summaries = [summarise_journey(j) for j in journeys if j.get("legs")]
    return min(summaries, key=lambda s: s["minutes"]) if summaries else None


def _place_params(prefix: str, place: dict) -> dict:
    return {f"{prefix}.address": place["name"], f"{prefix}.latitude": place["latitude"],
            f"{prefix}.longitude": place["longitude"]}


def _day(provider: dict, origin: dict, destination: dict, day: dt.date, time: dt.time, time_is: str) -> dict:
    when = dt.datetime.combine(day, time, tzinfo=TIMEZONE)
    params = {**_place_params("from", origin), **_place_params("to", destination), time_is: when.isoformat(),
              "results": 4, "stopovers": "false", "remarks": "false"}
    try:
        data = _fetch(provider, "/journeys", params)
    except TransitError as exc:
        return {"date": day.isoformat(), "journey": None, "error": str(exc)}
    best = best_journey(data.get("journeys", []))
    return {"date": day.isoformat(), "journey": best, "error": None if best else "no connection found"}


def fastest_minutes(days: list[dict]) -> int | None:
    journeys = [d["journey"] for d in days if d["journey"]]
    regular = [j["minutes"] for j in journeys if not j["replacement_bus"]]
    return min(regular or [j["minutes"] for j in journeys], default=None)


def _query(provider: dict, origin: str, destination: str, time: dt.time, time_is: str, dates: list[dt.date]) -> dict:
    place, day = {"motis": (motis_place, _motis_day), "motis-stops": (photon_place, _stops_day),
                  "rest": (resolve_place, _day)}[provider["kind"]]
    started = clock.monotonic()
    start, end = place(provider, origin), place(provider, destination)
    days = [day(provider, start, end, d, time, time_is) for d in dates]
    if not any(d["journey"] for d in days):
        reason = days[0]["error"] if days else "no dates"
        raise TransitError(reason if reason.startswith(provider["name"]) else f"{provider['name']}: {reason}")
    return {"origin": start, "destination": end, "time": time.strftime("%H:%M"), "time_is": time_is,
            "days": days, "fastest_minutes": fastest_minutes(days), "source": provider["name"],
            "attribution": ATTRIBUTION[provider["kind"]], "seconds": round(clock.monotonic() - started, 1)}


def commute(origin: str, destination: str, time: dt.time, time_is: str, dates: list[dt.date]) -> dict:
    providers = transit_providers()
    key = hashlib.sha256(json.dumps([[(p["name"], p["url"], p["params"]) for p in providers], origin, destination,
                                     time.isoformat(), time_is, [d.isoformat() for d in dates]]).encode()).hexdigest()
    cached = store.cache_get(f"commute.{key}", CACHE_SECONDS)
    if cached:
        return {**cached, "cached": True}
    failures = []
    for provider in providers:
        try:
            result = _query(provider, origin, destination, time, time_is, dates)
        except TransitError as exc:
            failures.append(str(exc))
            continue
        result["failed_providers"] = failures
        if all(d["journey"] for d in result["days"]):
            store.cache_put(f"commute.{key}", result)
        return {**result, "cached": False}
    raise TransitError("no transit provider could answer: " + "; ".join(failures))
