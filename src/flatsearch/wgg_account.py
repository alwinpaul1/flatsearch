import os
import re
from urllib.parse import urlencode

from . import accounts, vault
from .accounts import NotLoggedIn, Unauthorized, clean, pick
from .web import SiteError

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
        query = urlencode({"page": page, "limit": limit})
        found = parse_conversations(self._call("GET", f"conversations/user/{self.user_id}?{query}"))
        return {"conversations": found, "unread_total": None}

    def conversation(self, conversation_id: str) -> dict:
        if not re.fullmatch(r"\d{1,20}", conversation_id):
            raise SiteError("A WG-Gesucht conversation_id is the numeric id returned by list_conversations.")
        body = self._call("GET", f"conversations/{conversation_id}/user/{self.user_id}?language=de")
        return parse_conversation(body, conversation_id, self.user_id)

    def _messages(self, text: str) -> dict:
        return {"user_id": self.user_id, "messages": [{"content": text, "message_type": "text"}]}

    def reply(self, conversation_id: str, text: str) -> dict:
        text = accounts.check_text(text)
        if not re.fullmatch(r"\d{1,20}", conversation_id):
            raise SiteError("A WG-Gesucht conversation_id is the numeric id returned by list_conversations.")
        accounts.delivering(lambda: self._call("PUT", f"conversations/{conversation_id}", self._messages(text)))
        return {"conversation_id": conversation_id, "text": text}

    def contact(self, ad_id: str, text: str, fields: dict | None = None) -> dict:
        text = accounts.check_text(text)
        if not re.fullmatch(r"\d{6,12}", ad_id):
            raise SiteError("The URL has no WG-Gesucht ad id.")
        payload = {"ad_id": int(ad_id), "ad_type": 0, **self._messages(text)}
        body = accounts.delivering(lambda: self._call("POST", "conversations", payload))
        found = clean(body.get("conversation_id"), 20) if isinstance(body, dict) else ""
        return {"conversation_id": found if found.isdigit() else None, "text": text}
