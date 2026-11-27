from typing import Literal

from pydantic import BaseModel, Field

SiteName = Literal["kleinanzeigen", "wggesucht"]
Furnished = Literal["furnished", "partly_furnished", "furnished_or_partly", "unfurnished"]
PropertyType = Literal["flat", "one_room_flat", "shared_room", "house"]


class TrackedStatus(BaseModel):
    site: SiteName
    id: str
    status: str = Field(description="Free-form label set by the caller, for example contacted or declined.")
    note: str = ""
    updated: str = Field(description="Local time of the last change, ISO 8601.")


class ListingCard(BaseModel):
    site: SiteName
    id: str
    url: str
    title: str
    location: str = Field(default="", description="District, postcode or street as printed on the result card.")
    price_eur: int | None = Field(default=None, description="Price printed on the card. The site decides whether that is cold or warm rent; get_listing has the breakdown.")
    size_m2: float | None = None
    rooms: float | None = None
    property_type: str = Field(default="", description="Type label printed on the card, when the site shows one.")
    available_from: str | None = Field(default=None, description="ISO date, when the card shows one.")
    available_until: str | None = Field(default=None, description="ISO date. Set only for fixed-term offers.")
    fixed_term: bool | None = Field(default=None, description="True when the card shows an end date, false when the site marks it open-ended, null when the card does not say.")
    provider: str = Field(default="", description="Name of the advertiser as printed on the card.")
    online_viewing: bool | None = None
    is_new: bool = Field(description="True when no earlier search on this machine returned this ad.")
    status: TrackedStatus | None = Field(default=None, description="Status recorded earlier with set_listing_status.")


class SiteReport(BaseModel):
    site: SiteName
    ok: bool
    search_url: str | None = Field(default=None, description="First result page that was requested.")
    pages_fetched: int = 0
    found: int = 0
    error_kind: Literal["captcha", "blocked", "rate_limited", "error"] | None = None
    error: str | None = None
    notes: list[str] = Field(default_factory=list, description="Requested filters this site cannot apply, and other caveats.")


class SearchResult(BaseModel):
    listings: list[ListingCard]
    excluded_count: int = Field(description="Cards dropped by only_new or exclude_keywords.")
    sites: list[SiteReport]


class Costs(BaseModel):
    headline_price_eur: int | None = Field(default=None, description="Price shown at the top of the ad.")
    cold_rent_eur: int | None = None
    warm_rent_eur: int | None = Field(default=None, description="Total monthly rent as stated by the advertiser.")
    extra_costs_eur: int | None = Field(default=None, description="Nebenkosten.")
    heating_costs_eur: int | None = None
    other_costs_eur: int | None = None
    deposit_eur: int | None = None
    buyout_eur: int | None = Field(default=None, description="Abloese: one-off payment for furniture or fittings taken over.")


class Seller(BaseModel):
    name: str = ""
    kind: Literal["private", "commercial"] | None = None
    member_since: str | None = Field(default=None, description="When the account was created: YYYY-MM-DD or YYYY-MM.")
    ads_online: int | None = Field(default=None, description="Number of ads this account has online right now.")
    badges: list[str] = Field(default_factory=list, description="Rating badges the site shows for the account.")


class Listing(BaseModel):
    site: SiteName
    id: str
    url: str
    title: str
    unavailable: bool = Field(description="True when the ad is deleted, deactivated or already rented.")
    address: str = Field(default="", description="Street and postcode as far as the ad shows them. Usable as a commute origin.")
    costs: Costs
    size_m2: float | None = None
    rooms: float | None = None
    furnished: Furnished | None = Field(default=None, description="From the ad's structured fields only. Null when the ad has no such field; the description may still say.")
    available_from: str | None = Field(default=None, description="ISO date when the ad gives one, otherwise the ad's own wording.")
    available_until: str | None = None
    fixed_term: bool | None = Field(default=None, description="True when the ad has an end date. Null when the site has no such field.")
    online_viewing: bool | None = None
    posted: str | None = Field(default=None, description="ISO date the ad went online, when shown.")
    features: list[str] = Field(default_factory=list)
    details: dict[str, str] = Field(default_factory=dict, description="The ad's labelled fields as printed, in German.")
    sections: dict[str, str] = Field(default_factory=dict, description="Raw text blocks of the ad that hold costs and property facts, for anything the normalised fields miss.")
    description: str = Field(description="Full free-text description written by the advertiser.")
    seller: Seller
    status: TrackedStatus | None = None


class Place(BaseModel):
    query: str
    name: str
    latitude: float
    longitude: float


class Journey(BaseModel):
    minutes: int = Field(description="Door to door, walking included.")
    departure: str
    arrival: str
    transfers: int
    walking_m: int
    legs: list[str]
    walking_estimated: bool = Field(default=False, description="True when the walks to and from the stops are straight-line estimates instead of routed paths.")
    replacement_bus: bool | None = Field(description="True when a leg is a bus running under a rail line name or marked as replacement service. Null when the provider gives no line data to judge from.")


class DayJourney(BaseModel):
    date: str
    journey: Journey | None = Field(default=None, description="Fastest connection found for that date.")
    error: str | None = None


class CommuteResult(BaseModel):
    origin: Place
    destination: Place
    time: str
    time_is: Literal["departure", "arrival"]
    days: list[DayJourney]
    fastest_minutes: int | None = Field(default=None, description="Shortest duration over all dates, ignoring connections with replacement buses when another exists.")
    source: str = Field(description="Name of the transit provider that answered.")
    failed_providers: list[str] = Field(default_factory=list, description="Providers tried before it, with the reason each failed.")
    seconds: float | None = Field(default=None, description="How long the provider took.")
    attribution: str = Field(description="Data credit to show with the result.")
    cached: bool = Field(description="True when the answer came from the local cache instead of the transit API.")


class LocationMatch(BaseModel):
    location_id: int
    name: str


class LocationResult(BaseModel):
    query: str
    matches: list[LocationMatch]


class StatusList(BaseModel):
    entries: list[TrackedStatus]


class StatusChange(BaseModel):
    site: SiteName
    id: str
    status: str | None = Field(description="Null after the status was cleared.")
    changed: bool
