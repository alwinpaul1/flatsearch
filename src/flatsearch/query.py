from dataclasses import dataclass, field


@dataclass(frozen=True)
class SearchQuery:
    price_min: int | None = None
    price_max: int | None = None
    size_min_m2: int | None = None
    rooms_min: float | None = None
    rooms_max: float | None = None
    furnished: bool | None = None
    lease: str = "any"
    property_types: tuple[str, ...] = ("flat", "one_room_flat")
    keyword: str | None = None
    seller_type: str = "any"
    sort: str = "newest"
    radius_km: int | None = None
    pages: int = 1


@dataclass
class SiteSearch:
    cards: list[dict] = field(default_factory=list)
    search_url: str | None = None
    pages_fetched: int = 0
    notes: list[str] = field(default_factory=list)
