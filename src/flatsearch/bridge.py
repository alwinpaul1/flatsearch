import json
import socket

from .config import state_dir
from .native_host import SOCKET_NAME
from .textutil import visible
from .web import CaptchaRequired, SiteBlocked, SiteError

CALL_TIMEOUT_SECONDS = 100
MAX_REPLY_BYTES = 2 * 1024 * 1024
MAX_MESSAGE_CHARS = 5000
MAX_FIELD_CHARS = 20000
MAX_ITEMS = 200
UNAVAILABLE_HELP = (
    "The flatsearch browser extension is not connected. Chrome has to be running with the 'flatsearch bridge' "
    "extension loaded and enabled, and `uv run flatsearch-extension install` has to have been run once. "
    "The user sets this up; there is nothing to retry until then."
)
CHALLENGE_HELP = ("{site} answered with a redirect, a captcha, a bot check or a block. Do not retry. The user has to "
                  "open the site in Chrome, check the login and solve what it shows; this server never solves or "
                  "bypasses captchas.")
LOGIN_HELP = ("Not logged in to {site} in Chrome. The user logs in on the site itself in Chrome; never ask for a "
              "password in chat.")
UNCERTAIN_HELP = "It is unknown whether the message was sent. Read the conversation before sending anything again."


class BridgeUnavailable(SiteError):
    kind = "extension_missing"


class BrowserFailure(SiteError):
    pass


class NotLoggedIn(SiteError):
    kind = "login_required"


class SendUncertain(SiteError):
    kind = "unknown_outcome"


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


def call(op: str, args: dict | None = None) -> dict:
    request = json.dumps({"op": op, "args": args or {}}, separators=(",", ":")).encode() + b"\n"
    data = b""
    path = state_dir() / SOCKET_NAME
    if not path.exists():
        raise BridgeUnavailable(UNAVAILABLE_HELP)
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(CALL_TIMEOUT_SECONDS)
            connection.connect(str(path))
            connection.sendall(request)
            while b"\n" not in data and len(data) <= MAX_REPLY_BYTES:
                chunk = connection.recv(65536)
                if not chunk:
                    break
                data += chunk
    except (FileNotFoundError, ConnectionRefusedError, NotADirectoryError) as exc:
        raise BridgeUnavailable(UNAVAILABLE_HELP) from exc
    except OSError as exc:
        raise BrowserFailure(f"The browser extension did not answer ({type(exc).__name__}).") from exc
    try:
        reply = json.loads(data.split(b"\n", 1)[0])
    except ValueError:
        reply = None
    if not isinstance(reply, dict):
        raise BridgeUnavailable(UNAVAILABLE_HELP)
    if reply.get("ok") is not True or not isinstance(reply.get("result"), dict):
        error = reply.get("error") if isinstance(reply.get("error"), dict) else {}
        if error.get("kind") != "refused":
            raise BrowserFailure(f"The browser extension failed: {clean(error.get('message'), 200) or 'no detail'}")
        raise SiteError(f"The browser extension refused or failed: {clean(error.get('message'), 200) or 'no detail'}")
    return reply["result"]


def interpret(result: dict, site: str):
    status = result.get("status")
    if result.get("error") == "network":
        raise BrowserFailure(f"{site}: network error in the browser")
    if result.get("error"):
        raise SiteError(f"{site}: the extension could not read the session ({clean(result['error'], 40)}).")
    if result.get("too_large"):
        raise SiteError(f"{site}: the answer is larger than this server reads")
    if result.get("logged_in") is False or status == 401:
        raise NotLoggedIn(LOGIN_HELP.format(site=site))
    if status == 0 or result.get("kind") == "opaqueredirect":
        raise CaptchaRequired(CHALLENGE_HELP.format(site=site))
    if status == 429:
        raise SiteBlocked(f"{site} is rate limiting this account. Stop and wait before calling it again.")
    text = result.get("text") if isinstance(result.get("text"), str) else ""
    try:
        body = json.loads(text) if text else None
    except ValueError:
        body = None
        if "captcha" in text[:20000].lower() or status == 403:
            raise CaptchaRequired(CHALLENGE_HELP.format(site=site)) from None
    if status == 403 and body is None:
        raise CaptchaRequired(CHALLENGE_HELP.format(site=site))
    if not isinstance(status, int) or not 200 <= status < 300:
        detail = pick(body, ("detail", "message", "error")) if isinstance(body, dict) else ""
        raise SiteError(f"{site} answered HTTP {status}: {clean(detail, 300)}".rstrip(": "))
    return body


def deliver(op: str, args: dict, site: str):
    try:
        return interpret(call(op, args), site)
    except BrowserFailure as exc:
        raise SendUncertain(f"{exc} {UNCERTAIN_HELP}") from exc
