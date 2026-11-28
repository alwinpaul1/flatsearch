import html
import json
import os
import re
from urllib.parse import urlencode

from . import accounts, vault
from .accounts import NotLoggedIn, Unauthorized, clean, pick
from .web import CaptchaRequired, SiteBlocked, SiteError

NAME = "wggesucht"
LABEL = "WG-Gesucht"
HOST = "www.wg-gesucht.de"
BASE = f"https://{HOST}"
API = f"{BASE}/api"
APP_CLIENT_ID = "wg_mobile_app"
APP_VERSION = "2.0.41"
APP_USER_AGENT = f"WG-Gesucht-Android/{APP_VERSION} (build 5084; okhttp/4.12.0)"
APP_BASIC = "Basic YXBwX3YxOmRybGl0aGo1NHNyZHpkYnZ3Zw=="
WEB_CLIENT_ID = "wg_desktop_website"
CLIENT_IDS = (APP_CLIENT_ID, WEB_CLIENT_ID)
TOKEN_FIELDS = ("access_token", "refresh_token", "dev_ref_no", "user_id")
PAGE_USER_AGENT = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) "
                   "Chrome/142.0.0.0 Safari/537.36")
EXPIRED = "The WG-Gesucht session has expired. "
LIST_PANEL = re.compile(r"<div[^>]*class=[\"'][^\"']*\bpanel-body\b[^\"']*[\"'][^>]*>", re.IGNORECASE)
THREAD_SEGMENT = re.compile(r"class=[\"'][^\"']*\blast_message_selector\b", re.IGNORECASE)
THREAD_END = re.compile(r"\bsend_message|\bmessage_input_wrapper|<script\b|<form\b", re.IGNORECASE)
CSRF_PATTERNS = (
    re.compile(r"data-csrf_token=[\"']([A-Za-z0-9_-]{8,200})[\"']"),
    re.compile(r"name=[\"']csrf_token[\"'][^>]{0,200}value=[\"']([A-Za-z0-9_-]{8,200})[\"']"),
    re.compile(r"value=[\"']([A-Za-z0-9_-]{8,200})[\"'][^>]{0,200}name=[\"']csrf_token[\"']"),
)
USER_ID_PATTERNS = (
    re.compile(r"\bvar\s+user_id\s*=\s*['\"](\d{1,12})['\"]"),
    re.compile(r"\buser_id\b\s*[:=]\s*['\"]?(\d{1,12})"),
    re.compile(r"data-user-id=[\"'](\d{1,12})[\"']"),
    re.compile(r"\"userId\"\s*:\s*\"?(\d{1,12})"),
)
COOKIE_NAME = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")
COOKIE_VALUE = re.compile(r"^[\x21-\x7e]*$")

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


def _person(item: dict) -> str:
    direct = pick(item, CONVERSATION_KEYS["counterpart"])
    if isinstance(direct, str):
        return clean(direct, 200)
    for key in NESTED_PEOPLE:
        nested = item.get(key)
        if isinstance(nested, dict):
            name = pick(nested, ("public_name", "name", "first_name"))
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
    for item in _embedded(body, "conversations")[:accounts.MAX_ITEMS]:
        if not isinstance(item, dict):
            continue
        last = pick(item, CONVERSATION_KEYS["last_message"])
        if isinstance(last, dict):
            last = pick(last, MESSAGE_KEYS["text"])
        unread = pick(item, CONVERSATION_KEYS["unread"])
        ad_id = clean(pick(item, CONVERSATION_KEYS["ad_id"]), 20)
        found.append({
            "site": NAME,
            "id": clean(pick(item, CONVERSATION_KEYS["id"]), 20),
            "ad_id": ad_id if ad_id.isdigit() else None,
            "ad_url": f"{BASE}/{ad_id}.html" if ad_id.isdigit() else None,
            "title": clean(pick(item, CONVERSATION_KEYS["title"]), 300),
            "counterpart": _person(item),
            "last_message": clean(last, 500),
            "last_message_at": clean(pick(item, CONVERSATION_KEYS["last_message_at"]), 40) or None,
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
    for item in _embedded(body, "messages")[:accounts.MAX_ITEMS]:
        if not isinstance(item, dict):
            continue
        sender_id = clean(pick(item, MESSAGE_KEYS["sender_id"]), 20)
        messages.append({
            "id": clean(pick(item, MESSAGE_KEYS["id"]), 20),
            "from_me": sender_id == own_user_id if sender_id and own_user_id else None,
            "sender": clean(pick(item, MESSAGE_KEYS["sender"]), 200),
            "text": clean(pick(item, MESSAGE_KEYS["text"])),
            "sent_at": clean(pick(item, MESSAGE_KEYS["sent_at"]), 40) or None,
            "kind": clean(pick(item, MESSAGE_KEYS["kind"]), 40) or "text",
            "unrecognised_fields": _unknown(item, MESSAGE_KEYS),
        })
    ad_id = clean(pick(head, CONVERSATION_KEYS["ad_id"]), 20)
    ad_type = clean(pick(head, CONVERSATION_KEYS["ad_type"]), 4)
    return {
        "site": NAME, "id": conversation_id,
        "ad_id": ad_id if ad_id.isdigit() else None,
        "ad_type": ad_type if ad_type.isdigit() else None,
        "ad_url": f"{BASE}/{ad_id}.html" if ad_id.isdigit() else None,
        "title": clean(pick(head, CONVERSATION_KEYS["title"]), 300),
        "counterpart": _person(head),
        "messages": messages,
        "unrecognised_fields": _unknown(head, CONVERSATION_KEYS),
    }


def _attribute(tag: str, name: str) -> str:
    found = re.search(rf"\s{re.escape(name)}=[\"']([^\"']*)[\"']", tag, re.IGNORECASE)
    return found.group(1) if found else ""


def _text(fragment: str, limit: int) -> str:
    fragment = re.sub(r"<(script|style)\b[\s\S]*?</\1>", "", fragment, flags=re.IGNORECASE)
    text = html.unescape(re.sub(r"<[^>]*>", "", re.sub(r"<br\s*/?>", "\n", fragment, flags=re.IGNORECASE)))
    lines = [re.sub(r"[ \t\r\f\v]+", " ", line).strip() for line in text.split("\n")]
    return clean(re.sub(r"\n{3,}", "\n\n", "\n".join(lines)), limit)


def _inner(fragment: str, class_name: str, tail: str | None = None) -> str:
    opened = re.search(rf"<([a-z0-9]+)[^>]*class=[\"'][^\"']*\b{class_name}\b[^\"']*[\"'][^>]*>", fragment, re.IGNORECASE)
    if not opened:
        return ""
    end = fragment.find(tail or f"</{opened.group(1).lower()}>", opened.end())
    return "" if end < 0 else fragment[opened.end():end]


def parse_conversations_page(page: str) -> dict:
    body = page[:accounts.MAX_BODY_BYTES]
    heads = [m for m in LIST_PANEL.finditer(body) if "data-conversation_id=" in m.group(0)]
    found = []
    for index, head in enumerate(heads[:accounts.MAX_ITEMS]):
        block = body[head.start():heads[index + 1].start() if index + 1 < len(heads) else head.start() + 20000]
        title_block = _inner(block, "conversations_list_ad_title")
        heading = re.search(r"<h3[^>]*>([\s\S]*?)</h3>", title_block, re.IGNORECASE)
        found.append({
            "site": NAME, "id": _attribute(head.group(0), "data-conversation_id"), "ad_id": None, "ad_url": None,
            "title": _text(heading.group(1) if heading else title_block, 300),
            "counterpart": _text(_inner(block, "list_item_public_name", "</span>"), 200),
            "last_message": _text(_inner(block, "latest_message", "</a>"), 500),
            "last_message_at": _text(_inner(block, "latest_message_timestamp_list"), 40) or None,
            "unread": bool(re.search(r"\bconversation_unread\b", head.group(0))), "unread_count": None,
            "unrecognised_fields": [],
        })
    conversations = [c for c in found if re.fullmatch(r"\d{1,20}", c["id"])]
    return {"conversations": conversations, "unread_total": sum(1 for c in conversations if c["unread"])}


def parse_conversation_page(page: str, conversation_id: str, own_user_id: str) -> dict:
    body = page[:accounts.MAX_BODY_BYTES]
    card = (_inner(body, "conversation_ad_card", "conversation_ad_card_rating")
            or _inner(body, "conversation_ad_card", "last_message_selector"))
    ad = re.search(r"href=[\"'][^\"']*?\.(\d{6,12})\.html[\"']", card)
    name = re.search(r"<div[^>]*class=[\"']ml10[\"'][^>]*>\s*<b>([\s\S]*?)</b>", card, re.IGNORECASE)
    counterpart = _text(name.group(1), 200) if name else ""
    starts = [m.start() for m in THREAD_SEGMENT.finditer(body)]
    messages = []
    for index, at in enumerate(starts[:accounts.MAX_ITEMS]):
        segment = body[at:starts[index + 1] if index + 1 < len(starts) else at + 20000]
        if index == len(starts) - 1:
            stop = THREAD_END.search(segment, 1)
            if stop:
                segment = segment[:stop.start()]
        shell = re.search(r"<div[^>]*class=[\"']([^\"']*\bmessage\b[^\"']*)[\"'][^>]*>", segment, re.IGNORECASE)
        content = re.search(r"<div[^>]*class=[\"'][^\"']*\bmessage_content\b[^\"']*[\"'][^>]*>", segment, re.IGNORECASE)
        if not shell or not content:
            continue
        sender_id = _attribute(content.group(0), "data-user_id")
        mine = bool(re.search(r"\bmy_message\b", shell.group(1))) or bool(sender_id and sender_id == own_user_id)
        number = re.search(r"(\d{1,20})$", _attribute(shell.group(0), "id"))
        messages.append({
            "id": number.group(1) if number else "", "from_me": mine, "sender": "" if mine else counterpart,
            "text": _text(_inner(segment, "message_content"), accounts.MAX_FIELD_CHARS),
            "sent_at": _text(_inner(segment, "latest_message_timestamp"), 40) or None, "kind": "text",
            "unrecognised_fields": [],
        })
    ad_id = ad.group(1) if ad else None
    return {
        "site": NAME, "id": conversation_id, "ad_id": ad_id, "ad_type": "0" if ad_id else None,
        "ad_url": f"{BASE}/{ad_id}.html" if ad_id else None,
        "title": _text(_inner(card, "conversation_ad_card_title", "</span>"), 300), "counterpart": counterpart,
        "messages": messages, "unrecognised_fields": [],
    }


def csrf_from_page(page: str) -> str:
    for pattern in CSRF_PATTERNS:
        found = pattern.search(page[:accounts.MAX_BODY_BYTES])
        if found:
            return found.group(1)
    return ""


def user_id_from_page(page: str) -> str:
    for pattern in USER_ID_PATTERNS:
        found = pattern.search(page[:accounts.MAX_BODY_BYTES])
        if found and found.group(1) != "0":
            return found.group(1)
    return ""


def cookies_from_export(text: str) -> tuple[dict[str, str], str]:
    try:
        data = json.loads(text)
    except ValueError:
        raise SiteError("The file is not valid JSON. Export your cookies again.") from None
    if not isinstance(data, list):
        raise SiteError("The file is not a cookie export. It should be a JSON array of cookies.")
    values: dict[str, str] = {}
    parts = []
    for item in data:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not isinstance(item.get("value"), str):
            continue
        domain = str(item.get("domain") or "").lstrip(".").lower()
        if domain and HOST != domain and not HOST.endswith(f".{domain}"):
            continue
        values[item["name"].lower()] = item["value"]
        if COOKIE_NAME.match(item["name"]) and COOKIE_VALUE.match(item["value"]):
            parts.append(f"{item['name']}={item['value']}")
    if not values:
        raise SiteError("The file has no cookies for www.wg-gesucht.de. Sign in and export again.")
    return values, "; ".join(parts)


class TwoFactorRequired(Exception):
    def __init__(self, step_token: str):
        super().__init__("WG-Gesucht sent a verification code.")
        self.token = step_token


class Account:
    def __init__(self, http=None, sleep=None):
        options = {"http": http} if http is not None else {}
        if sleep is not None:
            options["sleep"] = sleep
        self.client = accounts.Client(NAME, LABEL, (HOST,), **options)
        self.state: dict = vault.load(NAME) or {}

    @property
    def logged_in(self) -> bool:
        return all(self.state.get(field) for field in TOKEN_FIELDS)

    @property
    def user_id(self) -> str:
        return str(self.state.get("user_id") or "")

    def _headers(self, signed: bool = True) -> dict[str, str]:
        headers = {
            "Accept": "application/json", "Content-Type": "application/json", "User-Agent": APP_USER_AGENT,
            "X-Client-Id": self.state.get("client_id") or APP_CLIENT_ID, "X-App-Version": APP_VERSION,
            "X-App-OS": "android_native",
        }
        if os.environ.get("FLATSEARCH_WGG_APP_BASIC", "") == "1":
            headers["Authorization"] = APP_BASIC
        if signed:
            headers["X-Authorization"] = f"Bearer {self.state['access_token']}"
            headers["X-Dev-Ref-No"] = str(self.state["dev_ref_no"])
        return headers

    def _adopt(self, body) -> None:
        detail = body.get("detail") if isinstance(body, dict) and isinstance(body.get("detail"), dict) else body
        if not isinstance(detail, dict):
            return
        for field in TOKEN_FIELDS:
            if detail.get(field):
                self.state[field] = str(detail[field])

    def _store(self) -> None:
        self.state["saved_at"] = accounts.now_text()
        vault.save(NAME, self.state)

    def _help(self) -> str:
        return accounts.LOGIN_HELP.format(site=LABEL, name=NAME)

    def import_tokens(self, access_token: str, refresh_token: str, dev_ref_no: str, user_id: str,
                      client_id: str = APP_CLIENT_ID) -> None:
        if client_id not in CLIENT_IDS:
            raise SiteError(f"client_id must be one of {', '.join(CLIENT_IDS)}.")
        if not re.fullmatch(r"\d{1,12}", (user_id or "").strip()):
            raise SiteError("user_id must be the numeric WG-Gesucht user id.")
        self.state = {
            "access_token": accounts.token(access_token, "access_token"),
            "refresh_token": accounts.token(refresh_token, "refresh_token"),
            "dev_ref_no": accounts.token(dev_ref_no, "dev_ref_no"), "user_id": user_id.strip(), "client_id": client_id,
        }
        self._store()

    def _session_step(self, path: str, payload: dict) -> None:
        response = self.client.send("POST", f"{API}/{path}", self._headers(signed=False), payload)
        if response.status_code in (400, 401):
            raise SiteError("WG-Gesucht rejected the credentials or the code.")
        body = self.client.body(response)
        detail = body.get("detail") if isinstance(body, dict) and isinstance(body.get("detail"), dict) else body
        detail = detail if isinstance(detail, dict) else {}
        if detail.get("token") and not detail.get("access_token"):
            raise TwoFactorRequired(str(detail["token"]))
        self.state = {"client_id": APP_CLIENT_ID}
        self._adopt(detail)
        if not self.logged_in:
            self.state = {}
            raise SiteError("WG-Gesucht accepted the login but returned no session. Nothing was stored.")
        self._store()

    def login(self, email: str, password: str) -> None:
        self._session_step("sessions", {
            "login_email_username": email, "login_password": password, "client_id": APP_CLIENT_ID,
            "display_language": "en", "gdpr_checkbox_0": "0", "gdpr_checkbox_1": "0", "gdpr_checkbox_2": "1",
        })

    def verify(self, step_token: str, code: str) -> None:
        self._session_step("sessions/auth-verifications", {"token": step_token, "verificationCode": code})

    def refresh(self) -> None:
        if not self.logged_in:
            raise NotLoggedIn(self._help())
        payload = {"access_token": self.state["access_token"], "refresh_token": self.state["refresh_token"],
                   "dev_ref_no": self.state["dev_ref_no"], "client_id": self.state.get("client_id") or APP_CLIENT_ID,
                   "grant_type": "refresh_token"}
        response = self.client.send("PUT", f"{API}/sessions/users/{self.user_id}", self._headers(signed=False), payload)
        if response.status_code in (400, 401, 403) and payload["client_id"] == WEB_CLIENT_ID:
            cookies = {"X-Client-Id": WEB_CLIENT_ID, "X-Access-Token": self.state["access_token"],
                       "X-Refresh-Token": self.state["refresh_token"], "X-Dev-Ref-No": self.state["dev_ref_no"]}
            headers = {**self._headers(), "X-User-Id": self.user_id, "X-Requested-With": "XMLHttpRequest",
                       "Cookie": "; ".join(f"{name}={value}" for name, value in cookies.items())}
            response = self.client.send("PUT", f"{BASE}/ajax/sessions.php?action=refresh_tokens", headers)
        if response.status_code in (400, 401, 403):
            raise NotLoggedIn("WG-Gesucht did not renew the session. " + self._help())
        before = self.state["access_token"]
        self._adopt(self.client.body(response))
        if self.state["access_token"] == before:
            raise NotLoggedIn("WG-Gesucht did not renew the session. " + self._help())
        self._store()

    def import_cookies(self, export_text: str) -> None:
        values, header = cookies_from_export(export_text)
        absent = [name for name in ("X-Access-Token", "X-Refresh-Token", "X-Dev-Ref-No") if not values.get(name.lower())]
        if absent:
            raise SiteError(f"The file has no {', '.join(absent)} cookie for www.wg-gesucht.de. Sign in and export again.")
        user_id = values.get("x-user-id", "") if re.fullmatch(r"\d{1,12}", values.get("x-user-id", "")) else ""
        if not user_id:
            try:
                response = self.client.send("GET", f"{BASE}/", self._page_headers(header))
                user_id = user_id_from_page(response.text) if response.status_code == 200 else ""
            except CaptchaRequired:
                user_id = ""
        if not user_id:
            login = re.match(r"(\d{1,12})-", values.get("login_token", ""))
            user_id = login.group(1) if login and login.group(1) != "0" else ""
        if not user_id:
            raise SiteError("The uploaded WG-Gesucht session did not reveal the user id, or it has expired. "
                            "Sign in again and export fresh cookies.")
        self.state = {
            "access_token": accounts.token(values["x-access-token"], "X-Access-Token cookie"),
            "refresh_token": accounts.token(values["x-refresh-token"], "X-Refresh-Token cookie"),
            "dev_ref_no": accounts.token(values["x-dev-ref-no"], "X-Dev-Ref-No cookie"),
            "user_id": user_id, "client_id": WEB_CLIENT_ID, "cookies": header,
        }
        self._store()

    @property
    def website(self) -> bool:
        return bool(self.state.get("cookies"))

    @staticmethod
    def _page_headers(cookies: str) -> dict[str, str]:
        return {"Accept": "text/html", "User-Agent": PAGE_USER_AGENT, "Cookie": cookies}

    def _web_headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json", "Content-Type": "application/json", "User-Agent": PAGE_USER_AGENT,
            "X-Client-Id": WEB_CLIENT_ID, "X-Smp-Client": "WG-Gesucht", "X-User-Id": self.user_id,
            "X-Authorization": f"Bearer {self.state['access_token']}", "X-Dev-Ref-No": str(self.state["dev_ref_no"]),
            "X-Requested-With": "XMLHttpRequest", "Cookie": self.state["cookies"],
        }

    def _fetch_page(self, path: str):
        if not self.logged_in:
            raise NotLoggedIn(self._help())
        try:
            return self.client.send("GET", f"{BASE}/{path}", self._page_headers(self.state["cookies"]))
        except CaptchaRequired:
            raise NotLoggedIn(EXPIRED + self._help()) from None

    def _page(self, path: str) -> str:
        response = self._fetch_page(path)
        status = response.status_code
        if status == 429:
            raise SiteBlocked(f"{LABEL} is rate limiting this account. Stop and wait before calling it again.")
        if status == 403:
            raise CaptchaRequired(accounts.CHALLENGE_HELP.format(site=LABEL))
        if status >= 500:
            raise SiteError(f"{LABEL} answered HTTP {status}")
        if status != 200 or not csrf_from_page(response.text):
            raise NotLoggedIn(EXPIRED + self._help())
        return response.text

    def _csrf(self) -> str:
        response = self._fetch_page("nachrichten.html")
        if response.status_code != 200:
            raise NotLoggedIn(EXPIRED + self._help())
        found = csrf_from_page(response.text)
        if not found:
            raise SiteError("WG-Gesucht did not hand out a form token, so nothing was sent. Connect the account again.")
        return found

    def _ajax(self, method: str, query: str, text: str, extra: dict | None = None):
        payload = {"user_id": self.user_id, "csrf_token": self._csrf(),
                   "messages": [{"content": text, "message_type": "text"}], **(extra or {})}
        response = self.client.send(method, f"{BASE}/ajax/conversations.php?{query}", self._web_headers(), payload)
        try:
            return self.client.body(response)
        except Unauthorized:
            raise NotLoggedIn(EXPIRED + self._help()) from None

    def _call(self, method: str, path: str, payload: dict | None = None):
        if not self.logged_in:
            raise NotLoggedIn(self._help())
        for attempt in (0, 1):
            response = self.client.send(method, f"{API}/{path}", self._headers(), payload)
            try:
                return self.client.body(response)
            except Unauthorized:
                if attempt:
                    raise NotLoggedIn("WG-Gesucht rejected the renewed session. " + self._help()) from None
                self.refresh()
        return None

    def logout(self) -> bool:
        if self.logged_in:
            try:
                self.client.send("DELETE", f"{API}/sessions/users/{self.user_id}", self._headers())
            except SiteError:
                pass
        self.state = {}
        return vault.delete(NAME)

    def conversations(self, page: int = 1, limit: int = 25) -> dict:
        if self.website:
            found = parse_conversations_page(self._page("nachrichten.html"))
            return {**found, "conversations": found["conversations"][(page - 1) * limit:page * limit]}
        query = urlencode({"page": page, "limit": limit})
        found = parse_conversations(self._call("GET", f"conversations/user/{self.user_id}?{query}"))
        return {"conversations": found, "unread_total": None}

    def conversation(self, conversation_id: str) -> dict:
        if not re.fullmatch(r"\d{1,20}", conversation_id):
            raise SiteError("A WG-Gesucht conversation_id is the numeric id returned by list_conversations.")
        if self.website:
            page = self._page(f"nachricht.html?{urlencode({'nachrichten-id': conversation_id})}")
            return parse_conversation_page(page, conversation_id, self.user_id)
        body = self._call("GET", f"conversations/{conversation_id}/user/{self.user_id}?language=de")
        return parse_conversation(body, conversation_id, self.user_id)

    def _messages(self, text: str) -> dict:
        return {"user_id": self.user_id, "messages": [{"content": text, "message_type": "text"}]}

    def reply(self, conversation_id: str, text: str) -> dict:
        text = accounts.check_text(text)
        if not re.fullmatch(r"\d{1,20}", conversation_id):
            raise SiteError("A WG-Gesucht conversation_id is the numeric id returned by list_conversations.")
        if self.website:
            thread = self.conversation(conversation_id)
            if not thread["ad_id"]:
                raise SiteError("The conversation does not name its ad, so the reply cannot be addressed. Nothing was sent.")
            query = urlencode({"action": "conversations", "conversation_id": conversation_id, "ad_id": thread["ad_id"],
                               "conversation_ad_type": "0"})
            accounts.delivering(lambda: self._ajax("PUT", query, text))
            return {"conversation_id": conversation_id, "text": text}
        accounts.delivering(lambda: self._call("PUT", f"conversations/{conversation_id}", self._messages(text)))
        return {"conversation_id": conversation_id, "text": text}

    def contact(self, ad_id: str, text: str, fields: dict | None = None) -> dict:
        text = accounts.check_text(text)
        if not re.fullmatch(r"\d{6,12}", ad_id):
            raise SiteError("The URL has no WG-Gesucht ad id.")
        if self.website:
            body = accounts.delivering(
                lambda: self._ajax("POST", "action=conversations", text, {"ad_type": "0", "ad_id": ad_id}))
            found = clean(body.get("conversation_id"), 20) if isinstance(body, dict) else ""
            return {"conversation_id": found if found.isdigit() else None, "text": text}
        payload = {"ad_id": int(ad_id), "ad_type": 0, **self._messages(text)}
        body = accounts.delivering(lambda: self._call("POST", "conversations", payload))
        found = clean(body.get("conversation_id"), 20) if isinstance(body, dict) else ""
        return {"conversation_id": found if found.isdigit() else None, "text": text}
