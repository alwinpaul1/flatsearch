import re
from typing import Protocol
from urllib.parse import urlsplit

from . import kleinanzeigen, wggesucht
from .query import SearchQuery, SiteSearch


class Site(Protocol):
    NAME: str

    def search(self, location_id: int, q: SearchQuery) -> SiteSearch: ...

    def listing(self, url_or_id: str) -> dict: ...


SITES: dict[str, Site] = {kleinanzeigen.NAME: kleinanzeigen, wggesucht.NAME: wggesucht}
HOSTS = {"kleinanzeigen.de": kleinanzeigen.NAME, "wg-gesucht.de": wggesucht.NAME}
ID_PATTERNS = {
    kleinanzeigen.NAME: (r"/(\d{6,})-\d+-\d+/?$", r"(\d{6,})"),
    wggesucht.NAME: (r"\.(\d{6,})\.html", r"(\d{6,})"),
}


def site_for_url(url: str) -> str | None:
    host = (urlsplit(url).hostname or "").lower()
    return next((name for domain, name in HOSTS.items() if host == domain or host.endswith("." + domain)), None)


def ad_id(site: str, url: str) -> str | None:
    path = urlsplit(url).path
    for pattern in ID_PATTERNS[site]:
        m = re.search(pattern, path)
        if m:
            return m.group(1)
    return None
