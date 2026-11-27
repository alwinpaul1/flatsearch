import json
import os
import random
import threading
import time

from curl_cffi import requests

from . import limits
from .config import ensure_state_dir, min_gap_seconds
from .identity import current_owner

IMPERSONATE = "chrome"
TIMEOUT_SECONDS = 30


class SiteError(Exception):
    kind = "error"


class SiteBlocked(SiteError):
    kind = "blocked"


class CaptchaRequired(SiteBlocked):
    kind = "captcha"


class BudgetExceeded(SiteError):
    kind = "rate_limited"


class Browser:
    def __init__(self, site: str, profile: str = "default"):
        self.site = site
        suffix = "" if profile == "default" else f".{profile}"
        self.jar_path = ensure_state_dir() / f"{site}{suffix}.cookies.json"
        self.session = requests.Session(impersonate=IMPERSONATE)
        self.session.headers.update({"Accept-Language": "de-DE,de;q=0.9,en;q=0.8"})
        self._last = 0.0
        self._lock = threading.Lock()
        self._load()

    def _load(self) -> None:
        if not self.jar_path.exists():
            return
        try:
            cookies = json.loads(self.jar_path.read_text())
        except ValueError:
            return
        for c in cookies:
            self.session.cookies.set(c["name"], c["value"], domain=c["domain"], path=c.get("path", "/"))

    def _save(self) -> None:
        cookies = [
            {"name": c.name, "value": c.value, "domain": c.domain, "path": c.path}
            for c in self.session.cookies.jar
        ]
        self.jar_path.write_text(json.dumps(cookies))
        os.chmod(self.jar_path, 0o600)

    def _pace(self) -> None:
        wait = min_gap_seconds() + random.uniform(0, 1.0) - (time.monotonic() - self._last)
        if wait > 0:
            time.sleep(wait)
        self._last = time.monotonic()

    def _spend(self) -> None:
        owner = current_owner.get()
        wait = limits.key_fetches.retry_after(owner, record=False) or limits.site_fetches.retry_after(self.site, record=False)
        if wait:
            raise BudgetExceeded(f"{self.site}: hourly page budget used up; try again in about {wait // 60 + 1} min")
        limits.key_fetches.retry_after(owner)
        limits.site_fetches.retry_after(self.site)

    def get(self, url: str, **kwargs):
        self._spend()
        with self._lock:
            self._pace()
            try:
                response = self.session.get(url, timeout=TIMEOUT_SECONDS, **kwargs)
            except requests.RequestsError as exc:
                raise SiteError(f"{self.site}: network error while fetching {url}: {exc}") from exc
            self._save()
            return response
