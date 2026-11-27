import json
import logging

from .identity import current_owner
from .keys import KeyStore
from .limits import SlidingWindow

logger = logging.getLogger("flatsearch.http")
SCHEME = "bearer "


def _client(scope) -> str:
    headers = dict(scope.get("headers") or [])
    forwarded = headers.get(b"x-forwarded-for", b"").decode("latin-1").split(",")[0].strip()
    return forwarded or (scope.get("client") or ("unknown",))[0]


async def _reply(send, status: int, message: str, extra: list[tuple[bytes, bytes]] | None = None) -> None:
    body = json.dumps({"error": message}).encode()
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
               (b"cache-control", b"no-store")] + (extra or [])
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


class BearerKeyMiddleware:
    def __init__(self, app, keys: KeyStore, requests: SlidingWindow, failures: SlidingWindow):
        self.app = app
        self.keys = keys
        self.requests = requests
        self.failures = failures

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        client = _client(scope)
        wait = self.failures.retry_after(client, record=False)
        if wait:
            await _reply(send, 429, "too many failed attempts", [(b"retry-after", str(wait).encode())])
            return
        header = dict(scope.get("headers") or []).get(b"authorization", b"").decode("latin-1")
        label = self.keys.verify(header[len(SCHEME):].strip()) if header.lower().startswith(SCHEME) else None
        if label is None:
            self.failures.retry_after(client)
            logger.warning("401 %s %s from %s", scope.get("method"), scope.get("path"), client)
            await _reply(send, 401, "unauthorized", [(b"www-authenticate", b'Bearer realm="flatsearch"')])
            return
        wait = self.requests.retry_after(label)
        if wait:
            logger.warning("429 key=%s", label)
            await _reply(send, 429, "rate limit exceeded", [(b"retry-after", str(wait).encode())])
            return
        logger.info("key=%s %s %s", label, scope.get("method"), scope.get("path"))
        token = current_owner.set(label)
        try:
            await self.app(scope, receive, send)
        finally:
            current_owner.reset(token)
