import base64
import hashlib
import os
import re
import secrets
import time
import uuid
from urllib.parse import parse_qs, quote, urlencode, urlsplit

from . import accounts, ka_api, vault
from .accounts import NotLoggedIn, Unauthorized, clean
from .web import SiteError

NAME = "kleinanzeigen"
LABEL = "Kleinanzeigen"
BASE = "https://www.kleinanzeigen.de"
GATEWAY_HOST = "gateway.kleinanzeigen.de"
LOGIN_HOST = "login.kleinanzeigen.de"
GATEWAY = f"https://{GATEWAY_HOST}"
APP_CLIENT_ID = "uV5j90myVPc2XzEOFuWUD2At17OACEGQ"
APP_SCOPE = "openid email profile offline_access"
DEFAULT_REDIRECT_URI = "ka-login://login.kleinanzeigen.de/android/com.ebay.kleinanzeigen/callback"
EXPIRY_MARGIN_SECONDS = 60
PENDING_LOGIN_SECONDS = 600
_pending: dict | None = None
MAX_CONTACT_FIELDS = 40
ID_PATTERN = r"[A-Za-z0-9:_.-]{1,120}"
CONVERSATION_FIELDS = {
    "id", "role", "buyerName", "sellerName", "buyerInitials", "sellerInitials", "userIdBuyer", "userIdSeller", "adId",
    "adTitle", "adStatus", "adImage", "adPriceType", "adPriceInEuroCent", "adL1CategoryId", "adL2CategoryId", "adType",
    "adDetailsAvailable", "unread", "unreadMessagesCount", "textShortTrimmed", "boundness", "receivedDate",
    "ratingPossible", "userActionRequired", "flaggingEnabled", "messages", "linksEnabled", "attachmentsEnabled",
    "paymentPossible", "buyNowPossible", "buyerRegistrationDate", "sellerRegistrationDate", "numUnread",
}
MESSAGE_FIELDS = {"messageId", "textShort", "text", "boundness", "type", "receivedDate", "attachments", "title",
                  "submissionEnabled", "alreadyGiven"}


def _unknown(item: dict, known: set[str]) -> list[str]:
    return sorted(clean(key, 60) for key in item if key not in known)[:40]


def _head(item: dict) -> dict:
    role = clean(item.get("role"), 20).lower()
    counterpart = item.get("sellerName") if role == "buyer" else item.get("buyerName") if role == "seller" else None
    ad_id = clean(item.get("adId"), 20)
    return {
        "site": NAME,
        "id": clean(item.get("id"), 120),
        "ad_id": ad_id if ad_id.isdigit() else None,
        "ad_url": f"{BASE}/s-anzeige/{ad_id}" if ad_id.isdigit() else None,
        "title": clean(item.get("adTitle"), 300),
        "counterpart": clean(counterpart if counterpart is not None else item.get("sellerName") or item.get("buyerName"), 200),
    }


def parse_conversations(body) -> dict:
    items = body.get("conversations") if isinstance(body, dict) else None
    found = []
    for item in (items if isinstance(items, list) else [])[:accounts.MAX_ITEMS]:
        if not isinstance(item, dict):
            continue
        count = item.get("unreadMessagesCount")
        found.append({
            **_head(item),
            "last_message": clean(item.get("textShortTrimmed"), 500),
            "last_message_at": clean(item.get("receivedDate"), 40) or None,
            "unread": item.get("unread") if isinstance(item.get("unread"), bool) else None,
            "unread_count": count if isinstance(count, int) and not isinstance(count, bool) else None,
            "unrecognised_fields": _unknown(item, CONVERSATION_FIELDS),
        })
    meta = body.get("_meta") if isinstance(body, dict) and isinstance(body.get("_meta"), dict) else {}
    total = meta.get("numUnread", body.get("numUnread") if isinstance(body, dict) else None)
    return {"conversations": [c for c in found if re.fullmatch(ID_PATTERN, c["id"])],
            "unread_total": total if isinstance(total, int) and not isinstance(total, bool) else None}


def parse_conversation(body, conversation_id: str) -> dict:
    head = body if isinstance(body, dict) else {}
    messages = []
    listed = head.get("messages")
    for item in (listed if isinstance(listed, list) else [])[:accounts.MAX_ITEMS]:
        if not isinstance(item, dict):
            continue
        direction = clean(item.get("boundness"), 20).upper()
        messages.append({
            "id": clean(item.get("messageId"), 80),
            "from_me": True if direction == "OUTBOUND" else False if direction == "INBOUND" else None,
            "sender": "",
            "text": clean(item.get("text") or item.get("textShort") or item.get("title")),
            "sent_at": clean(item.get("receivedDate"), 40) or None,
            "kind": clean(item.get("type"), 40).lower() or "message",
            "unrecognised_fields": _unknown(item, MESSAGE_FIELDS),
        })
    return {**_head(head), "id": conversation_id, "ad_type": None, "messages": messages,
            "unrecognised_fields": _unknown(head, CONVERSATION_FIELDS)}


def redirect_uri() -> str:
    return os.environ.get("FLATSEARCH_KA_REDIRECT_URI", "").strip() or DEFAULT_REDIRECT_URI


def authorize_url() -> tuple[str, str, str]:
    verifier = secrets.token_urlsafe(48)
    state = secrets.token_urlsafe(24)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    query = urlencode({"client_id": APP_CLIENT_ID, "response_type": "code", "redirect_uri": redirect_uri(),
                       "scope": APP_SCOPE, "code_challenge": challenge, "code_challenge_method": "S256", "state": state})
    return f"https://{LOGIN_HOST}/authorize?{query}", verifier, state


def code_from_redirect(pasted: str, state: str) -> str:
    target = urlsplit(pasted.strip())
    expected = urlsplit(redirect_uri())
    query = parse_qs(target.query)
    if (target.scheme, target.netloc, target.path) != (expected.scheme, expected.netloc, expected.path):
        raise SiteError("That is not the ka-login:// address the login ends on.")
    if query.get("error"):
        raise SiteError(f"Kleinanzeigen refused the login: {clean(query['error'][0], 80)}")
    if query.get("state", [""])[0] != state:
        raise SiteError("The address belongs to a different login attempt. Start the login again.")
    return accounts.token(query.get("code", [""])[0], "code")


def scheme() -> str:
    return urlsplit(redirect_uri()).scheme


def begin_login() -> str:
    global _pending
    url, verifier, state = authorize_url()
    _pending = {"verifier": verifier, "state": state, "started": time.time()}
    return url


def pending_login() -> dict | None:
    global _pending
    if _pending and time.time() - _pending["started"] > PENDING_LOGIN_SECONDS:
        _pending = None
    return _pending


def cancel_login() -> None:
    global _pending
    _pending = None


def finish_login(address: str, account: "Account") -> None:
    attempt = pending_login()
    if not attempt:
        raise SiteError("No Kleinanzeigen login is in progress. Start it again.")
    try:
        account.exchange(code_from_redirect(address, attempt["state"]), attempt["verifier"])
    finally:
        cancel_login()


def _user_id(found) -> str:
    if isinstance(found, dict):
        found = accounts.pick(found, ("userId", "id", "user_id"))
    text = clean(found, 20)
    return text if text.isdigit() else ""


def _claimed_user_id(access_token: str) -> str:
    claims = accounts.jwt_claims(access_token)
    for key in ("preferred_username", "uid", "userId", "user_id", "sub"):
        if _user_id(claims.get(key)):
            return _user_id(claims.get(key))
    return ""


def parse_contact_fields(body) -> list[dict]:
    holder = body
    if isinstance(body, dict):
        holder = next((body[key] for key in ("contactFields", "fields", "contact_fields", "data") if isinstance(body.get(key), list)), [])
    found = []
    for item in (holder if isinstance(holder, list) else [])[:MAX_CONTACT_FIELDS]:
        if not isinstance(item, dict):
            continue
        name = clean(accounts.pick(item, ("name", "key", "id", "fieldName")), 60)
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,59}", name):
            continue
        options = item.get("options") if isinstance(item.get("options"), list) else item.get("values")
        found.append({
            "name": name,
            "required": any(item.get(key) is True for key in ("required", "mandatory", "isRequired")),
            "label": clean(accounts.pick(item, ("label", "title", "localizedLabel")), 120),
            "options": [clean(o.get("value") if isinstance(o, dict) else o, 60)
                        for o in (options if isinstance(options, list) else [])[:30]],
            "prefilled": clean(accounts.pick(item, ("value", "defaultValue", "prefilledValue")), 200),
        })
    return found


class Account:
    def __init__(self, http=None, sleep=None):
        options = {"http": http} if http is not None else {}
        if sleep is not None:
            options["sleep"] = sleep
        self.client = accounts.Client(NAME, LABEL, (GATEWAY_HOST, LOGIN_HOST), **options)
        self.state: dict = vault.load(NAME) or {}

    @property
    def logged_in(self) -> bool:
        return bool(self.state.get("user_id") and (self.state.get("access_token") or self.state.get("refresh_token")))

    @property
    def user_id(self) -> str:
        return str(self.state.get("user_id") or "")

    def _help(self) -> str:
        return accounts.LOGIN_HELP.format(site=LABEL, name=NAME)

    def _store(self) -> None:
        self.state["saved_at"] = accounts.now_text()
        vault.save(NAME, self.state)

    def _headers(self, mode: str | None) -> dict[str, str]:
        headers = {**ka_api.headers(), "Content-Type": "application/json"}
        del headers["Authorization"]
        if mode == "belen":
            headers["Authorization"] = ka_api.APP_CREDENTIALS
            headers["X-ECG-Authorization-User"] = self.state["access_token"]
        elif mode == "bearer":
            headers["Authorization"] = f"Bearer {self.state['access_token']}"
        return headers

    def _adopt(self, access_token, refresh_token, expires_in, user) -> None:
        self.state["access_token"] = accounts.token(access_token, "access token")
        if refresh_token:
            self.state["refresh_token"] = accounts.token(refresh_token, "refresh token")
        seconds = expires_in if isinstance(expires_in, (int, float)) and not isinstance(expires_in, bool) else None
        expiry = accounts.jwt_claims(self.state["access_token"]).get("exp")
        self.state["expires_at"] = (time.time() + seconds if seconds
                                    else expiry if isinstance(expiry, (int, float)) else None)
        found = _user_id(user) or _claimed_user_id(self.state["access_token"]) or self.user_id
        if found:
            self.state["user_id"] = found

    def import_tokens(self, refresh_token: str, access_token: str = "", user_id: str = "") -> None:
        self.state = {"refresh_token": accounts.token(refresh_token, "refresh_token", required=False)}
        if user_id.strip():
            if not user_id.strip().isdigit():
                raise SiteError("user_id must be the numeric Kleinanzeigen user id.")
            self.state["user_id"] = user_id.strip()
        if accounts.token(access_token, "access_token", required=False):
            self._adopt(access_token, None, None, None)
        elif self.state["refresh_token"]:
            self.refresh()
        else:
            raise SiteError("Give a refresh token, an access token, or both.")
        if not self.user_id:
            self.state = {}
            raise SiteError("The tokens do not name the user. Run the import again and give the numeric user id.")
        self._store()

    def exchange(self, code: str, verifier: str) -> None:
        payload = {"grant_type": "authorization_code", "client_id": APP_CLIENT_ID, "code_verifier": verifier,
                   "code": code, "redirect_uri": redirect_uri()}
        headers = {**self._headers(None), "Accept": "application/json"}
        body = self.client.body(self.client.send("POST", f"https://{LOGIN_HOST}/oauth/token", headers, payload))
        if not isinstance(body, dict) or not body.get("access_token"):
            raise SiteError("Kleinanzeigen returned no tokens for the code. Nothing was stored.")
        self.state = {}
        self._adopt(body.get("access_token"), body.get("refresh_token"), body.get("expires_in"), None)
        if not self.state.get("refresh_token"):
            raise SiteError("Kleinanzeigen returned no refresh token. Nothing was stored.")
        if not self.user_id:
            self.refresh()
        if not self.user_id:
            self.state = {}
            raise SiteError("The tokens do not name the user. Nothing was stored.")
        self._store()

    def refresh(self) -> None:
        if not self.state.get("refresh_token"):
            raise NotLoggedIn("The Kleinanzeigen session has expired and no refresh token is stored. " + self._help())
        response = self.client.send("POST", f"{GATEWAY}/auth/refresh", self._headers(None),
                                    {"refreshToken": self.state["refresh_token"]})
        if "invalid_grant" in response.text[:20000] or response.status_code in (400, 401, 403):
            raise NotLoggedIn("Kleinanzeigen did not renew the session. " + self._help())
        body = self.client.body(response)
        if not isinstance(body, dict) or not body.get("accessToken"):
            raise NotLoggedIn("Kleinanzeigen did not renew the session. " + self._help())
        self._adopt(body.get("accessToken"), body.get("refreshToken"), body.get("expiresInSeconds"), body.get("user"))
        if self.user_id:
            self._store()

    def _call(self, method: str, path: str, payload: dict | None = None, extra: dict | None = None):
        if not self.logged_in:
            raise NotLoggedIn(self._help())
        expires = self.state.get("expires_at")
        if not self.state.get("access_token") or (expires and time.time() > expires - EXPIRY_MARGIN_SECONDS):
            self.refresh()
        first = self.state.get("auth_mode") or "bearer"
        steps = [(first, False), (first, True), ("belen" if first == "bearer" else "bearer", False)]
        for mode, renew in steps:
            if renew:
                if not self.state.get("refresh_token"):
                    continue
                self.refresh()
            response = self.client.send(method, f"{GATEWAY}{path}", {**self._headers(mode), **(extra or {})}, payload)
            try:
                body = self.client.body(response)
            except Unauthorized:
                continue
            if mode != self.state.get("auth_mode"):
                self.state["auth_mode"] = mode
                self._store()
            return body
        raise NotLoggedIn("Kleinanzeigen rejected the session. " + self._help())

    def logout(self) -> bool:
        self.state = {}
        return vault.delete(NAME)

    def _thread(self, conversation_id: str) -> str:
        if not re.fullmatch(ID_PATTERN, conversation_id):
            raise SiteError("A Kleinanzeigen conversation_id is the id returned by list_conversations.")
        return f"/messagebox/api/users/{self.user_id}/conversations/{quote(conversation_id, safe='')}"

    def conversations(self, page: int = 1, limit: int = 25) -> dict:
        query = urlencode({"page": page - 1, "size": limit})
        return parse_conversations(self._call("GET", f"/messagebox/api/users/{self.user_id}/conversations?{query}"))

    def conversation(self, conversation_id: str) -> dict:
        path = self._thread(conversation_id)
        return parse_conversation(self._call("PATCH", f"{path}?contentWarnings=true"), conversation_id)

    def reply(self, conversation_id: str, text: str) -> dict:
        text = accounts.check_text(text)
        path = self._thread(conversation_id)
        query = "warnPhoneNumber=false&warnEmail=false&warnBankDetails=false"
        accounts.delivering(lambda: self._call("POST", f"{path}?{query}", {"message": text}))
        return {"conversation_id": conversation_id, "text": text}

    def contact_fields(self, ad_id: str) -> list[dict]:
        if not re.fullmatch(r"\d{6,12}", ad_id):
            raise SiteError("The URL has no Kleinanzeigen ad id.")
        return parse_contact_fields(self._call("GET", f"/api/users/{self.user_id}/ad-metadata/{ad_id}/contact-fields-v2"))

    def contact(self, ad_id: str, text: str, fields: dict | None = None) -> dict:
        text = accounts.check_text(text)
        given = {str(k): str(v) for k, v in (fields or {}).items()}
        wanted = self.contact_fields(ad_id)
        known = {f["name"] for f in wanted}
        unknown = sorted(set(given) - known)
        missing = [f for f in wanted if f["required"] and not given.get(f["name"]) and not f["prefilled"] and f["name"] != "message"]
        if unknown:
            raise SiteError(f"Nothing was sent. Kleinanzeigen does not ask for: {', '.join(unknown)}.")
        if missing:
            listed = "; ".join(f"{f['name']} ({f['label'] or 'no label'}{', one of: ' + ', '.join(f['options']) if f['options'] else ''})"
                               for f in missing)
            raise SiteError("Nothing was sent. This ad asks for more than a text. Ask the user for these values and pass "
                            f"them in contact_fields: {listed}")
        payload = {**{f["name"]: f["prefilled"] for f in wanted if f["prefilled"]}, **given, "message": text, "adId": ad_id}
        body = accounts.delivering(lambda: self._call("POST", f"/api/users/{self.user_id}/conversations", payload,
                                                      {"X-EBAYK-WENKSE-SESSION-ID": str(uuid.uuid4())}))
        found = clean(body.get("id") or body.get("conversationId"), 120) if isinstance(body, dict) else ""
        return {"conversation_id": found or None, "text": text}
