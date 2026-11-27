import os
import threading
import time
from collections import defaultdict, deque


class SlidingWindow:
    def __init__(self, limit: int | None, window_seconds: float):
        self.limit = limit
        self.window = window_seconds
        self._events: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def retry_after(self, subject: str, record: bool = True) -> int:
        if not self.limit:
            return 0
        now = time.monotonic()
        with self._lock:
            events = self._events[subject]
            while events and now - events[0] >= self.window:
                events.popleft()
            if len(events) >= self.limit:
                return max(1, int(self.window - (now - events[0])) + 1)
            if record:
                events.append(now)
            return 0


def _env_int(name: str) -> int | None:
    value = os.environ.get(name, "").strip()
    return int(value) if value else None


def requests_per_minute() -> SlidingWindow:
    return SlidingWindow(_env_int("FLATSEARCH_REQUESTS_PER_MINUTE"), 60)


def failed_logins_per_minute() -> SlidingWindow:
    return SlidingWindow(_env_int("FLATSEARCH_FAILED_AUTH_PER_MINUTE") or 20, 60)


key_fetches = SlidingWindow(_env_int("FLATSEARCH_KEY_FETCHES_PER_HOUR"), 3600)
site_fetches = SlidingWindow(_env_int("FLATSEARCH_SITE_FETCHES_PER_HOUR"), 3600)
