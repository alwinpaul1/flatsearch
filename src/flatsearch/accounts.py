import base64
import json
import random
import threading
import time
from urllib.parse import urlsplit

from curl_cffi import requests

from .config import min_gap_seconds
from .textutil import visible
from .web import CaptchaRequired, SiteBlocked, SiteError

TIMEOUT_SECONDS = 30
MAX_BODY_BYTES = 3 * 1024 * 1024
MAX_MESSAGE_CHARS = 5000
MAX_FIELD_CHARS = 20000
MAX_TOKEN_CHARS = 8192
MAX_ITEMS = 200
REDIRECTS = (301, 302, 303, 307, 308)
CHALLENGE_HELP = ("{site} answered with a redirect, a captcha, a bot check or a block. Do not retry. This server never "
                  "solves or bypasses captchas; the user has to check the account in the browser or the app.")
LOGIN_HELP = ("No usable {site} session is stored. Call account_login for {name}; the user signs in on his own screen. "
              "In a terminal, `flatsearch-account login {name}` or `import {name}` does the same. Never ask for a "
              "password or a token in chat.")
UNCERTAIN_HELP = "It is unknown whether the message was sent. Read the conversation before sending anything again."

_last_request: dict[str, float] = {}
_pace_lock = threading.Lock()


class NotLoggedIn(SiteError):
    kind = "login_required"


class SendUncertain(SiteError):
    kind = "unknown_outcome"


class TransportFailure(SiteError):
    pass


class Unauthorized(SiteError):
    pass


def clean(value, limit: int = MAX_FIELD_CHARS) -> str:
    if value is None or isinstance(value, (dict, list)):
        return ""
    return visible(str(value)).strip()[:limit]


def pick(item: dict, keys: tuple[str, ...]):
    for key in keys:
        value = item.get(key)
        if value is not None and value != "":
            return value
    return None


def check_text(text: str) -> str:
    cleaned = visible(text).strip()
    if not cleaned:
        raise SiteError("The message is empty.")
    if len(cleaned) > MAX_MESSAGE_CHARS:
        raise SiteError(f"The message is longer than {MAX_MESSAGE_CHARS} characters.")
    return cleaned


def token(value, name: str, required: bool = True) -> str:
    text = (value or "").strip() if isinstance(value, str) else ""
    text = text.removeprefix("Bearer ").strip()
    if not text:
        if required:
            raise SiteError(f"{name} is missing.")
        return ""
    if len(text) > MAX_TOKEN_CHARS or any(c.isspace() or ord(c) < 33 or ord(c) > 126 for c in text):
        raise SiteError(f"{name} does not look like a token.")
    return text


def jwt_claims(access_token: str) -> dict:
    parts = access_token.split(".")
    if len(parts) != 3:
        return {}
    try:
        found = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except (ValueError, UnicodeDecodeError):
        return {}
    return found if isinstance(found, dict) else {}


def now_text() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")


class Client:
    def __init__(self, name: str, label: str, hosts: tuple[str, ...], http=None, sleep=time.sleep):
        self.name = name
        self.label = label
        self.hosts = hosts
        self.http = http or requests.Session()
        self.sleep = sleep

    def _pace(self) -> None:
        with _pace_lock:
            last = _last_request.get(self.name, 0.0)
            wait = min_gap_seconds() + random.uniform(0, 1.0) - (time.monotonic() - last)
            if last and wait > 0:
                self.sleep(wait)
            _last_request[self.name] = time.monotonic()

    def send(self, method: str, url: str, headers: dict[str, str], payload=None):
        target = urlsplit(url)
        if target.scheme != "https" or target.hostname not in self.hosts or target.username or target.port:
            raise SiteError(f"{self.label}: refused to call a host outside {', '.join(self.hosts)}")
        self._pace()
        try:
            response = self.http.request(method, url, headers=headers, allow_redirects=False, timeout=TIMEOUT_SECONDS,
                                         data=json.dumps(payload) if payload is not None else None)
        except requests.RequestsError as exc:
            raise TransportFailure(f"{self.label}: network error ({type(exc).__name__}).") from exc
        if len(response.content) > MAX_BODY_BYTES:
            raise SiteError(f"{self.label}: the answer is larger than this server reads")
        if response.status_code in REDIRECTS:
            raise CaptchaRequired(CHALLENGE_HELP.format(site=self.label))
        return response

    def body(self, response):
        status = response.status_code
        text = response.text
        try:
            parsed = json.loads(text) if text.strip() else None
        except ValueError:
            parsed = None
            if "captcha" in text[:20000].lower() or status == 403:
                raise CaptchaRequired(CHALLENGE_HELP.format(site=self.label)) from None
        if status == 401:
            raise Unauthorized(f"{self.label} rejected the session.")
        if status == 429:
            raise SiteBlocked(f"{self.label} is rate limiting this account. Stop and wait before calling it again.")
        if status == 403 and parsed is None:
            raise CaptchaRequired(CHALLENGE_HELP.format(site=self.label))
        if not 200 <= status < 300:
            detail = pick(parsed, ("detail", "message", "error_description", "error")) if isinstance(parsed, dict) else ""
            raise SiteError(f"{self.label} answered HTTP {status}: {clean(detail, 300)}".rstrip(": "))
        return parsed


def delivering(action):
    try:
        return action()
    except TransportFailure as exc:
        raise SendUncertain(f"{exc} {UNCERTAIN_HELP}") from exc
