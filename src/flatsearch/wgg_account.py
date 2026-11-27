import re

from . import bridge
from .bridge import clean, pick
from .web import SiteError

NAME = "wggesucht"
LABEL = "WG-Gesucht"
BASE = "https://www.wg-gesucht.de"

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
    for item in _embedded(body, "conversations")[:bridge.MAX_ITEMS]:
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
    for item in _embedded(body, "messages")[:bridge.MAX_ITEMS]:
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


def session() -> str:
    result = bridge.call("wgg.session")
    bridge.interpret(result, LABEL)
    return clean(result.get("user_id"), 20)


def conversations(page: int = 1, limit: int = 25) -> dict:
    found = parse_conversations(bridge.interpret(bridge.call("wgg.list", {"page": page, "limit": limit}), LABEL))
    try:
        unread_total = parse_unread(bridge.interpret(bridge.call("wgg.unread"), LABEL))
    except SiteError:
        unread_total = None
    return {"conversations": found, "unread_total": unread_total}


def conversation(conversation_id: str) -> dict:
    if not re.fullmatch(r"\d{1,20}", conversation_id):
        raise SiteError("A WG-Gesucht conversation_id is the numeric id returned by list_conversations.")
    result = bridge.call("wgg.read", {"id": conversation_id})
    return parse_conversation(bridge.interpret(result, LABEL), conversation_id, clean(result.get("user_id"), 20))


def reply(conversation_id: str, text: str) -> dict:
    text = bridge.check_text(text)
    thread = conversation(conversation_id)
    if not thread["ad_id"]:
        raise SiteError("The conversation does not name its ad, so the reply cannot be addressed. Nothing was sent.")
    bridge.deliver("wgg.reply", {"id": conversation_id, "ad_id": thread["ad_id"], "ad_type": thread["ad_type"] or "0",
                                 "text": text}, LABEL)
    return {"conversation_id": conversation_id, "text": text}


def contact(ad_id: str, text: str) -> dict:
    text = bridge.check_text(text)
    if not re.fullmatch(r"\d{6,12}", ad_id):
        raise SiteError("The URL has no WG-Gesucht ad id.")
    body = bridge.deliver("wgg.contact", {"ad_id": ad_id, "text": text}, LABEL)
    found = clean(body.get("conversation_id"), 20) if isinstance(body, dict) else ""
    return {"conversation_id": found if found.isdigit() else None, "text": text}
