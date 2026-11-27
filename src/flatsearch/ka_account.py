import re

from . import bridge
from .bridge import clean
from .web import SiteError

NAME = "kleinanzeigen"
LABEL = "Kleinanzeigen"
BASE = "https://www.kleinanzeigen.de"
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
_credentials: str | None = None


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
    for item in (items if isinstance(items, list) else [])[:bridge.MAX_ITEMS]:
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
    for item in (listed if isinstance(listed, list) else [])[:bridge.MAX_ITEMS]:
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


def _check_id(conversation_id: str) -> None:
    if not re.fullmatch(ID_PATTERN, conversation_id):
        raise SiteError("A Kleinanzeigen conversation_id is the id returned by list_conversations.")


def _read(op: str, args: dict):
    global _credentials
    result = bridge.call(op, args)
    body = bridge.interpret(result, LABEL)
    if result.get("credentials") in ("include", "omit"):
        _credentials = result["credentials"]
    return body


def session() -> str:
    result = bridge.call("ka.session")
    bridge.interpret(result, LABEL)
    return clean(result.get("user_id"), 20)


def conversations(page: int = 1, limit: int = 25) -> dict:
    return parse_conversations(_read("ka.list", {"page": page - 1, "size": limit}))


def conversation(conversation_id: str) -> dict:
    _check_id(conversation_id)
    return parse_conversation(_read("ka.read", {"id": conversation_id}), conversation_id)


def reply(conversation_id: str, text: str) -> dict:
    text = bridge.check_text(text)
    _check_id(conversation_id)
    if _credentials is None:
        _read("ka.list", {"page": 0, "size": 1})
    if _credentials is None:
        raise SiteError("Kleinanzeigen: the inbox could not be read first, so nothing was sent.")
    bridge.deliver("ka.reply", {"id": conversation_id, "text": text, "credentials": _credentials}, LABEL)
    return {"conversation_id": conversation_id, "text": text}
