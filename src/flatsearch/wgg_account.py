import json
import random
import re
import threading
import time
from urllib.parse import urlencode, urljoin, urlsplit

from curl_cffi import requests

from . import vault
from .config import min_gap_seconds
from .textutil import visible
from .web import CaptchaRequired, SiteBlocked, SiteError

NAME = "wggesucht"
HOST = "www.wg-gesucht.de"
BASE = f"https://{HOST}"
CLIENT_ID = "wg_desktop_website"
SMP_CLIENT = "WG-Gesucht"
TIMEOUT_SECONDS = 30
MAX_BODY_BYTES = 3 * 1024 * 1024
MAX_COOKIES = 50
MAX_COOKIE_LENGTH = 4096
MAX_MESSAGE_CHARS = 5000
MAX_FIELD_CHARS = 20000
MAX_ITEMS = 200
REDIRECTS = (301, 302, 303, 307, 308)
TOKEN_FIELDS = ("user_id", "access_token", "refresh_token", "dev_ref_no", "csrf_token")
TOKEN_COOKIES = {"access_token": "X-Access-Token", "refresh_token": "X-Refresh-Token", "dev_ref_no": "X-Dev-Ref-No"}
LOGIN_HELP = ("Not logged in to WG-Gesucht. The user has to run `uv run flatsearch-account login wggesucht` in a "
              "terminal and type the credentials there. Never ask for the password in chat.")
CHALLENGE_HELP = ("WG-Gesucht answered with a captcha, a bot check or a block. Do not retry. The user has to open "
                  "www.wg-gesucht.de in a normal browser, solve what it shows and wait; this server never solves "
                  "or bypasses captchas.")
UNCERTAIN_HELP = ("It is unknown whether the message was sent. Read the conversation before sending anything again.")

CONVERSATION_KEYS = {
    "id": ("conversation_id", "id"),
    "ad_id": ("ad_id", "offer_id", "request_id"),
    "ad_type": ("ad_type", "conversation_ad_type"),
    "title": ("ad_title", "offer_title", "title", "subject"),
    "counterpart": ("contacted_user_public_name", "other_user_public_name", "contact_public_name", "public_name",
                    "user_public_name", "name"),
    "last_message": ("last_message_content", "last_message", "last_message_text", "message_preview", "preview"),
    "last_message_at": ("last_message_timestamp", "last_message_creation_date", "last_message_date",
                        "date_last_message", "last_modified", "updated_at"),
    "unread": ("unread", "has_unread_messages", "unread_messages", "new_messages", "unread_count",
               "unread_messages_count", "new_messages_count"),
}
MESSAGE_KEYS = {
    "id": ("message_id", "conversation_message_id", "id"),
    "sender_id": ("user_id", "sender_id", "from_user_id", "sender_user_id"),
    "sender": ("public_name", "sender_public_name", "sender_name", "user_public_name", "name"),
    "text": ("content", "message", "text", "body"),
    "sent_at": ("creation_date", "message_timestamp", "timestamp", "date_created", "created_at", "sent_at"),
    "kind": ("message_type", "type"),
}
NESTED_PEOPLE = ("contacted_user", "other_user", "contact", "user", "sender")

_last_request = 0.0
_pace_lock = threading.Lock()


class NotLoggedIn(SiteError):
    kind = "login_required"


class SendUncertain(SiteError):
    kind = "unknown_outcome"


class TwoFactorRequired(Exception):
    def __init__(self, token: str):
        super().__init__("WG-Gesucht sent a verification code by e-mail.")
        self.token = token


def clean(value, limit: int = MAX_FIELD_CHARS) -> str:
    if value is None or isinstance(value, (dict, list)):
        return ""
    return visible(str(value)).strip()[:limit]


def _pick(item: dict, keys: tuple[str, ...]):
    for key in keys:
        value = item.get(key)
        if value is not None and value != "":
            return value
    return None


def _person(item: dict) -> str:
    direct = _pick(item, CONVERSATION_KEYS["counterpart"])
    if isinstance(direct, str):
        return clean(direct, 200)
    for key in NESTED_PEOPLE:
        nested = item.get(key)
        if isinstance(nested, dict):
            name = _pick(nested, ("public_name", "name", "first_name"))
            if isinstance(name, str):
                return clean(name, 200)
    return ""


def _flag(value) -> bool | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in ("0", "", "false", "no"):
        return False
    return True if text in ("true", "yes") or text.isdigit() else None


def _count(value) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    text = str(value).strip()
    return int(text) if text.isdigit() else None


def _unknown(item: dict, table: dict[str, tuple[str, ...]]) -> list[str]:
    known = {key for keys in table.values() for key in keys} | set(NESTED_PEOPLE) | {"_links", "_embedded", "messages"}
    return sorted(clean(key, 60) for key in item if key not in known)[:40]


def _embedded(body, name: str):
    if isinstance(body, list):
        return body
    if not isinstance(body, dict):
        return []
    for holder in (body.get("_embedded"), body, body.get("detail")):
        if isinstance(holder, dict) and isinstance(holder.get(name), list):
            return holder[name]
    return []


def parse_conversations(body) -> list[dict]:
    found = []
    for item in _embedded(body, "conversations")[:MAX_ITEMS]:
        if not isinstance(item, dict):
            continue
        last = _pick(item, CONVERSATION_KEYS["last_message"])
        if isinstance(last, dict):
            last = _pick(last, MESSAGE_KEYS["text"])
        unread = _pick(item, CONVERSATION_KEYS["unread"])
        ad_id = clean(_pick(item, CONVERSATION_KEYS["ad_id"]), 20)
        found.append({
            "site": NAME,
            "id": clean(_pick(item, CONVERSATION_KEYS["id"]), 20),
            "ad_id": ad_id if ad_id.isdigit() else None,
            "ad_url": f"{BASE}/{ad_id}.html" if ad_id.isdigit() else None,
            "title": clean(_pick(item, CONVERSATION_KEYS["title"]), 300),
            "counterpart": _person(item),
            "last_message": clean(last, 500),
            "last_message_at": clean(_pick(item, CONVERSATION_KEYS["last_message_at"]), 40) or None,
            "unread": _flag(unread),
            "unread_count": _count(unread),
            "unrecognised_fields": _unknown(item, CONVERSATION_KEYS),
        })
    return [c for c in found if c["id"].isdigit()]


def parse_conversation(body, conversation_id: str, own_user_id: str) -> dict:
    head = body if isinstance(body, dict) else {}
    for holder in (head.get("_embedded"), head.get("detail")):
        if isinstance(holder, dict) and isinstance(holder.get("conversation"), dict):
            head = {**head, **holder["conversation"]}
    messages = []
    for item in _embedded(body, "messages")[:MAX_ITEMS]:
        if not isinstance(item, dict):
            continue
        sender_id = clean(_pick(item, MESSAGE_KEYS["sender_id"]), 20)
        messages.append({
            "id": clean(_pick(item, MESSAGE_KEYS["id"]), 20),
            "from_me": sender_id == own_user_id if sender_id else None,
            "sender": clean(_pick(item, MESSAGE_KEYS["sender"]), 200),
            "text": clean(_pick(item, MESSAGE_KEYS["text"])),
            "sent_at": clean(_pick(item, MESSAGE_KEYS["sent_at"]), 40) or None,
            "kind": clean(_pick(item, MESSAGE_KEYS["kind"]), 40) or "text",
            "unrecognised_fields": _unknown(item, MESSAGE_KEYS),
        })
    ad_id = clean(_pick(head, CONVERSATION_KEYS["ad_id"]), 20)
    ad_type = clean(_pick(head, CONVERSATION_KEYS["ad_type"]), 4)
    return {
        "site": NAME, "id": conversation_id,
        "ad_id": ad_id if ad_id.isdigit() else None,
        "ad_type": ad_type if ad_type.isdigit() else None,
        "ad_url": f"{BASE}/{ad_id}.html" if ad_id.isdigit() else None,
        "title": clean(_pick(head, CONVERSATION_KEYS["title"]), 300),
        "counterpart": _person(head),
        "messages": messages,
        "unrecognised_fields": _unknown(head, CONVERSATION_KEYS),
    }


def parse_unread(body) -> int | None:
    if isinstance(body, dict):
        for holder in (body, body.get("detail"), body.get("_embedded")):
            if isinstance(holder, dict):
                for key, value in holder.items():
                    if "unread" in key and _count(value) is not None:
                        return _count(value)
            elif _count(holder) is not None:
                return _count(holder)
    return _count(body)


def check_text(text: str) -> str:
    cleaned = visible(text).strip()
    if not cleaned:
        raise SiteError("The message is empty.")
    if len(cleaned) > MAX_MESSAGE_CHARS:
        raise SiteError(f"The message is longer than {MAX_MESSAGE_CHARS} characters.")
    return cleaned


class Account:
    def __init__(self, http=None, sleep=time.sleep):
        self.http = http or requests.Session(impersonate="chrome")
        self.sleep = sleep
        self.state: dict = vault.load(NAME) or {}
        self.cookies: dict[str, str] = dict(self.state.get("cookies") or {})

    @property
    def logged_in(self) -> bool:
        return bool(self.state.get("access_token") and self.state.get("user_id"))

    @property
    def user_id(self) -> str:
        return str(self.state.get("user_id") or "")

    def _pace(self) -> None:
        global _last_request
        with _pace_lock:
            wait = min_gap_seconds() + random.uniform(0, 1.0) - (time.monotonic() - _last_request)
            if wait > 0 and _last_request:
                self.sleep(wait)
            _last_request = time.monotonic()

    def _headers(self, referer: str) -> dict[str, str]:
        headers = {
            "Accept": "application/json", "Content-Type": "application/json", "Accept-Language": "de-DE,de;q=0.9,en;q=0.8",
            "X-Requested-With": "XMLHttpRequest", "X-Client-Id": CLIENT_ID, "X-Smp-Client": SMP_CLIENT,
            "Origin": BASE, "Referer": referer, "X-User-Id": self.user_id,
        }
        if self.state.get("access_token"):
            headers["X-Authorization"] = f"Bearer {self.state['access_token']}"
        if self.state.get("dev_ref_no"):
            headers["X-Dev-Ref-No"] = str(self.state["dev_ref_no"])
        jar = {"X-Client-Id": CLIENT_ID, **self.cookies}
        headers["Cookie"] = "; ".join(f"{name}={value}" for name, value in jar.items())
        return headers

    def _harvest(self) -> None:
        for name, value in list(self.http.cookies.items()):
            if not isinstance(value, str) or len(value) > MAX_COOKIE_LENGTH:
                continue
            if name in self.cookies or len(self.cookies) < MAX_COOKIES:
                self.cookies[name] = value
        self.http.cookies.clear()

    def _send(self, method: str, path: str, payload: dict | None, referer: str, page: bool = False):
        url = BASE + path
        self._pace()
        headers = self._headers(referer)
        if page:
            headers = {"Accept": "text/html", "Accept-Language": headers["Accept-Language"], "Cookie": headers["Cookie"]}
        self.http.cookies.clear()
        try:
            response = self.http.request(method, url, headers=headers, allow_redirects=False, timeout=TIMEOUT_SECONDS,
                                         data=json.dumps(payload) if payload is not None else None)
        except requests.RequestsError as exc:
            raise SiteError(f"wg-gesucht: network error ({type(exc).__name__})") from exc
        self._harvest()
        if len(response.content) > MAX_BODY_BYTES:
            raise SiteError("wg-gesucht: the answer is larger than this server reads")
        if response.status_code in REDIRECTS:
            target = urljoin(url, response.headers.get("Location", ""))
            if urlsplit(target).hostname != HOST or re.search(r"cuba|captcha", target, re.I):
                raise CaptchaRequired(CHALLENGE_HELP)
            raise NotLoggedIn(LOGIN_HELP)
        return response

    @staticmethod
    def _body(response):
        try:
            return response.json()
        except ValueError:
            if re.search(r"captcha|cuba", response.text[:20000], re.I):
                raise CaptchaRequired(CHALLENGE_HELP) from None
            return None

    def _adopt(self, body) -> None:
        detail = body.get("detail") if isinstance(body, dict) and isinstance(body.get("detail"), dict) else body
        if isinstance(detail, dict):
            for field in TOKEN_FIELDS:
                if detail.get(field):
                    self.state[field] = str(detail[field])
        for field, cookie in TOKEN_COOKIES.items():
            if self.cookies.get(cookie):
                self.state[field] = self.cookies[cookie]

    def _store(self) -> None:
        self.state["cookies"] = self.cookies
        self.state.setdefault("saved_at", time.strftime("%Y-%m-%dT%H:%M:%S"))
        vault.save(NAME, self.state)

    def _refresh(self) -> bool:
        response = self._send("PUT", "/ajax/sessions.php?action=refresh_tokens", None, BASE + "/")
        if response.status_code != 200:
            return False
        self._adopt(self._body(response))
        self._store()
        return bool(self.state.get("access_token"))

    def _call(self, method: str, path: str, payload: dict | None = None, referer: str = BASE + "/nachrichten.html"):
        if not self.logged_in:
            raise NotLoggedIn(LOGIN_HELP)
        response = self._send(method, path, payload, referer)
        if response.status_code == 401:
            if not self._refresh():
                raise NotLoggedIn("The WG-Gesucht session has expired. " + LOGIN_HELP)
            if payload is not None and "csrf_token" in payload:
                payload = {**payload, "csrf_token": self.state.get("csrf_token", "")}
            response = self._send(method, path, payload, referer)
            if response.status_code == 401:
                raise NotLoggedIn("The WG-Gesucht session has expired. " + LOGIN_HELP)
        body = self._body(response)
        if response.status_code == 429:
            raise SiteBlocked("WG-Gesucht is rate limiting this account. Stop and wait before calling it again.")
        if response.status_code == 403 and body is None:
            raise CaptchaRequired(CHALLENGE_HELP)
        if not 200 <= response.status_code < 300:
            detail = body.get("detail") if isinstance(body, dict) else ""
            raise SiteError(f"wg-gesucht answered HTTP {response.status_code}: {clean(detail, 300)}".rstrip(": "))
        return body

    def _finish_login(self, response) -> None:
        self._adopt(self._body(response))
        if not self.state.get("csrf_token") or not self.state.get("access_token"):
            refreshed = self._send("PUT", "/ajax/sessions.php?action=refresh_tokens", None, BASE + "/")
            if refreshed.status_code == 200:
                self._adopt(self._body(refreshed))
        if not self.logged_in:
            raise SiteError("WG-Gesucht accepted the login but returned no session. Nothing was stored.")
        self.state["saved_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        self._store()

    def _login_step(self, action: str, payload: dict) -> None:
        response = self._send("POST", f"/ajax/sessions.php?action={action}", payload, BASE + "/")
        if response.status_code == 202:
            body = self._body(response)
            detail = body.get("detail") if isinstance(body, dict) else None
            raise TwoFactorRequired(str(detail.get("token", "")) if isinstance(detail, dict) else "")
        if response.status_code in (400, 401):
            raise SiteError("WG-Gesucht rejected the credentials or the code.")
        if response.status_code == 403:
            if self._body(response) is None:
                raise CaptchaRequired(CHALLENGE_HELP)
            raise SiteError("WG-Gesucht wants a consent or policy step first. Log in once in a normal browser, "
                            "accept what it shows, then run the login again.")
        if response.status_code == 429:
            raise SiteBlocked("WG-Gesucht is rate limiting logins. Wait before trying again.")
        if response.status_code != 200:
            raise SiteError(f"WG-Gesucht answered HTTP {response.status_code} to the login.")
        self._finish_login(response)

    def login(self, email: str, password: str) -> None:
        self.state, self.cookies = {}, {}
        self._send("GET", "/", None, BASE + "/", page=True)
        self._login_step("login", {"login_email_username": email, "login_password": password,
                                   "login_form_auto_login": "1", "display_language": "de"})

    def verify(self, token: str, code: str) -> None:
        self._login_step("verify_login", {"verification_code": code, "token": token})

    def logout(self) -> bool:
        if self.logged_in:
            try:
                self._send("DELETE", "/ajax/sessions.php?action=logout-authorized",
                           {"user_id": self.user_id, "csrf_token": self.state.get("csrf_token", "")}, BASE + "/")
            except SiteError:
                pass
        self.state, self.cookies = {}, {}
        return vault.delete(NAME)

    def conversations(self, page: int = 1, limit: int = 25) -> list[dict]:
        query = urlencode({"page": page, "limit": limit, "language": "de", "filter_type": 0})
        return parse_conversations(self._call("GET", f"/api/conversations/user/{self.user_id}?{query}"))

    def unread_total(self) -> int | None:
        return parse_unread(self._call("GET", f"/api/conversations/users/{self.user_id}/unread"))

    def conversation(self, conversation_id: str) -> dict:
        if not re.fullmatch(r"\d{1,20}", conversation_id):
            raise SiteError("conversation_id must be the numeric id returned by list_conversations.")
        body = self._call("GET", f"/api/conversations/{conversation_id}/user/{self.user_id}?language=de")
        return parse_conversation(body, conversation_id, self.user_id)

    def _message_payload(self, text: str) -> dict:
        return {"user_id": self.user_id, "csrf_token": self.state.get("csrf_token", ""),
                "messages": [{"content": text, "message_type": "text"}]}

    def _deliver(self, method: str, path: str, payload: dict, referer: str):
        try:
            return self._call(method, path, payload, referer)
        except (NotLoggedIn, CaptchaRequired, SiteBlocked):
            raise
        except SiteError as exc:
            if "network error" in str(exc):
                raise SendUncertain(f"{exc}. {UNCERTAIN_HELP}") from exc
            raise

    def reply(self, conversation_id: str, text: str) -> dict:
        text = check_text(text)
        thread = self.conversation(conversation_id)
        if not thread["ad_id"]:
            raise SiteError("The conversation does not name its ad, so the reply cannot be addressed. Nothing was sent.")
        query = urlencode({"action": "conversations", "conversation_id": conversation_id, "ad_id": thread["ad_id"],
                           "conversation_ad_type": thread["ad_type"] or "0"})
        self._deliver("PUT", f"/ajax/conversations.php?{query}", self._message_payload(text),
                      f"{BASE}/nachricht.html?nachrichten-id={conversation_id}")
        return {"conversation_id": conversation_id, "text": text}

    def contact(self, ad_id: str, text: str) -> dict:
        text = check_text(text)
        if not re.fullmatch(r"\d{6,12}", ad_id):
            raise SiteError("The URL has no WG-Gesucht ad id.")
        payload = {**self._message_payload(text), "ad_type": "0", "ad_id": ad_id}
        body = self._deliver("POST", "/ajax/conversations.php?action=conversations", payload, f"{BASE}/{ad_id}.html")
        found = clean(body.get("conversation_id"), 20) if isinstance(body, dict) else ""
        return {"conversation_id": found if found.isdigit() else None, "text": text}
