import json

import pytest

from flatsearch import limits, store, web
from flatsearch.httpauth import BearerKeyMiddleware
from flatsearch.identity import current_owner
from flatsearch.keys import KeyStore
from flatsearch.limits import SlidingWindow

pytestmark = pytest.mark.anyio


def test_keys_are_stored_hashed_and_can_be_revoked(tmp_path):
    keys = KeyStore(tmp_path / "keys.json")
    key = keys.add("friend")
    assert len(key) >= 43
    assert key not in (tmp_path / "keys.json").read_text()
    assert keys.verify(key) == "friend"
    assert keys.verify(key + "x") is None
    assert keys.verify("") is None
    with pytest.raises(ValueError):
        keys.add("friend")
    with pytest.raises(ValueError):
        keys.add("Not Valid")
    assert keys.revoke("friend") == 1
    assert keys.verify(key) is None
    assert [e["label"] for e in keys.list()] == ["friend"]
    assert set(keys.list()[0]) == {"label", "created", "revoked"}


def test_key_file_changes_are_picked_up(tmp_path):
    serving = KeyStore(tmp_path / "keys.json")
    key = KeyStore(tmp_path / "keys.json").add("friend")
    assert serving.verify(key) == "friend"
    KeyStore(tmp_path / "keys.json").revoke("friend")
    assert serving.verify(key) is None


def test_sliding_window_limits_per_subject():
    window = SlidingWindow(2, 60)
    assert window.retry_after("a") == 0
    assert window.retry_after("a") == 0
    assert window.retry_after("a") > 0
    assert window.retry_after("b") == 0
    assert SlidingWindow(None, 60).retry_after("a") == 0


def test_state_is_separate_per_owner():
    assert store.mark_seen("wggesucht", ["1"]) == {"1"}
    store.set_status("wggesucht", "1", "contacted")
    token = current_owner.set("friend")
    try:
        assert store.mark_seen("wggesucht", ["1"]) == {"1"}
        assert store.get_status("wggesucht", "1") is None
        assert store.all_status() == []
    finally:
        current_owner.reset(token)
    assert store.mark_seen("wggesucht", ["1"]) == set()
    assert store.get_status("wggesucht", "1")["status"] == "contacted"


def test_fetch_budget_stops_requests_before_they_are_sent(monkeypatch):
    monkeypatch.setattr(limits, "key_fetches", SlidingWindow(1, 3600))
    browser = web.Browser("budgettest")
    browser._spend()
    with pytest.raises(web.BudgetExceeded):
        browser.get("https://example.invalid/")


async def call(app, headers):
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": "/mcp", "headers": headers, "client": ("203.0.113.5", 1)}
    await app(scope, receive, send)
    return sent[0]["status"], dict(sent[0]["headers"]), json.loads(sent[1]["body"])


async def test_middleware_requires_a_valid_key_and_limits_requests(tmp_path):
    keys = KeyStore(tmp_path / "keys.json")
    key = keys.add("friend")
    owners = []

    async def inner(scope, receive, send):
        owners.append(current_owner.get())
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"{}"})

    app = BearerKeyMiddleware(inner, keys, SlidingWindow(2, 60), SlidingWindow(3, 60))
    status, headers, body = await call(app, [])
    assert status == 401 and headers[b"www-authenticate"].startswith(b"Bearer") and body == {"error": "unauthorized"}
    assert (await call(app, [(b"authorization", b"Bearer fsk_wrong")]))[0] == 401
    good = [(b"authorization", f"Bearer {key}".encode())]
    assert (await call(app, good))[0] == 200
    assert (await call(app, good))[0] == 200
    limited = await call(app, good)
    assert limited[0] == 429 and b"retry-after" in limited[1]
    assert owners == ["friend", "friend"]
    assert current_owner.get() == "local"
    assert (await call(app, []))[0] == 401
    assert (await call(app, []))[0] == 429
