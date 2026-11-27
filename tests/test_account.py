import json
from functools import partial

import keyring
import pytest
from curl_cffi import requests
from keyring.backends.fail import Keyring as NoKeyring
from mcp import Client

from flatsearch import server, vault, wgg_account
from flatsearch.models import Conversation, ConversationSummary
from flatsearch.web import CaptchaRequired, SiteBlocked, SiteError

pytestmark = pytest.mark.anyio
PASSWORD = "correct horse battery staple"
EMAIL = "max@example.org"
TOKENS = {"access_token": "access-1", "refresh_token": "refresh-1", "user_id": "1000001", "dev_ref_no": "dev-1",
          "csrf_token": "csrf-1", "token_type": "Bearer", "expires_in": 3600}
AD_URL = "https://www.wg-gesucht.de/wohnungen-in-Berlin-Mitte.1234567.html"


class FakeResponse:
    def __init__(self, status=200, body=None, text=None, headers=None):
        self.status_code = status
        self.text = text if text is not None else json.dumps(body if body is not None else {})
        self.content = self.text.encode()
        self.headers = headers or {}

    def json(self):
        return json.loads(self.text)


class FakeCookies(dict):
    pass


class FakeHttp:
    def __init__(self, handler):
        self.handler = handler
        self.cookies = FakeCookies()
        self.set_on_answer = {}
        self.calls = []

    def request(self, method, url, headers=None, allow_redirects=None, timeout=None, data=None):
        assert allow_redirects is False
        assert url.startswith("https://www.wg-gesucht.de/")
        path = url.removeprefix("https://www.wg-gesucht.de")
        call = {"method": method, "path": path, "headers": headers, "payload": json.loads(data) if data else None}
        self.calls.append(call)
        answer = self.handler(call)
        if isinstance(answer, Exception):
            raise answer
        self.cookies.update(self.set_on_answer)
        return answer

    def sent(self, fragment):
        return [c for c in self.calls if fragment in c["path"]]


def make(handler, logged_in=True):
    if logged_in:
        vault.save("wggesucht", {**{k: TOKENS[k] for k in wgg_account.TOKEN_FIELDS}, "cookies": {"PHPSESSID": "sess-1"},
                                 "saved_at": "2026-11-27T10:00:00"})
    http = FakeHttp(handler)
    return wgg_account.Account(http=http, sleep=lambda seconds: None), http


def load(fixture_html, name):
    return json.loads(fixture_html(name))


def test_conversation_list_is_normalised_and_cleaned(fixture_html):
    found = wgg_account.parse_conversations(load(fixture_html, "wggesucht_conversations.json"))
    assert [c["id"] for c in found] == ["50000001", "50000002"]
    first, second = found
    assert first["unread"] is True and first["unread_count"] == 1
    assert first["counterpart"] == "Erika M."
    assert first["ad_url"] == "https://www.wg-gesucht.de/1234567.html"
    assert first["last_message_at"] == "2026-11-26 18:04:11"
    assert first["unrecognised_fields"] == ["conversations_user_id", "favourite"]
    assert second["unread"] is False
    assert second["counterpart"] == "Vermieter GmbH"
    assert second["last_message"] == "Danke für Ihre Anfrage."
    assert "‮" not in second["title"]
    for item in found:
        ConversationSummary(**item)


def test_conversation_messages_mark_the_sender_and_strip_hidden_characters(fixture_html):
    thread = wgg_account.parse_conversation(load(fixture_html, "wggesucht_conversation.json"), "50000001", "1000001")
    parsed = Conversation(**thread)
    assert parsed.ad_id == "1234567" and parsed.ad_type == "0"
    assert [m.from_me for m in parsed.messages] == [True, False]
    assert "​" not in parsed.messages[1].text
    assert parsed.messages[1].unrecognised_fields == ["read"]
    assert "Untrusted" in Conversation.model_fields["messages"].annotation.__args__[0].model_fields["text"].description


@pytest.mark.parametrize("body", [None, [], {}, {"_embedded": {"conversations": "x"}}, {"detail": "Unauthorized"}, "text", 7])
def test_parsers_survive_unexpected_shapes(body):
    assert wgg_account.parse_conversations(body) == []
    assert wgg_account.parse_conversation(body, "1", "2")["messages"] == []
    assert wgg_account.parse_unread(body) in (None, 7)


def test_unread_counter_shapes():
    assert wgg_account.parse_unread({"unread_conversations": "3"}) == 3
    assert wgg_account.parse_unread({"detail": {"unread": 0}}) == 0
    assert wgg_account.parse_unread({"detail": 4}) == 4


def test_login_stores_tokens_in_the_keychain_and_never_the_password(keychain, tmp_path):
    def handler(call):
        if call["path"] == "/":
            return FakeResponse(text="<html></html>")
        assert call["path"] == "/ajax/sessions.php?action=login"
        assert call["payload"]["login_password"] == PASSWORD
        return FakeResponse(body=TOKENS)

    account, http = make(handler, logged_in=False)
    http.set_on_answer = {"PHPSESSID": "sess-9"}
    account.login(EMAIL, PASSWORD)
    blob = keychain.items[("flatsearch-account", "wggesucht")]
    stored = json.loads(blob)
    assert stored["access_token"] == "access-1" and stored["user_id"] == "1000001"
    assert stored["cookies"] == {"PHPSESSID": "sess-9"}
    assert PASSWORD not in blob and EMAIL not in blob
    assert not any(TOKENS["access_token"] in p.read_text(errors="ignore") for p in tmp_path.rglob("*") if p.is_file())
    assert wgg_account.Account(http=http).logged_in


def test_login_with_a_mail_code(keychain):
    def handler(call):
        if call["path"].endswith("action=login"):
            return FakeResponse(status=202, body={"detail": {"token": "step-token"}})
        if call["path"].endswith("action=verify_login"):
            assert call["payload"] == {"verification_code": "123456", "token": "step-token"}
            return FakeResponse(body={"detail": TOKENS})
        return FakeResponse(text="<html></html>")

    account, _ = make(handler, logged_in=False)
    with pytest.raises(wgg_account.TwoFactorRequired) as step:
        account.login(EMAIL, PASSWORD)
    assert keychain.items == {}
    account.verify(step.value.token, "123456")
    assert account.logged_in and PASSWORD not in keychain.items[("flatsearch-account", "wggesucht")]


@pytest.mark.parametrize(("answer", "error"), [
    (FakeResponse(status=401, body={"detail": "x"}), SiteError),
    (FakeResponse(status=403, text="<html>Bitte Captcha lösen</html>"), CaptchaRequired),
    (FakeResponse(status=429, body={}), SiteBlocked),
    (FakeResponse(status=302, headers={"Location": "https://www.wg-gesucht.de/cuba.html"}), CaptchaRequired),
    (FakeResponse(status=302, headers={"Location": "https://evil.example/"}), CaptchaRequired),
])
def test_failed_login_stores_nothing(keychain, answer, error):
    account, _ = make(lambda call: FakeResponse(text="<html></html>") if call["path"] == "/" else answer, logged_in=False)
    with pytest.raises(error):
        account.login(EMAIL, PASSWORD)
    assert keychain.items == {}


def test_requests_carry_the_site_headers_and_stored_cookies(fixture_html):
    account, http = make(lambda call: FakeResponse(body=load(fixture_html, "wggesucht_conversations.json")))
    assert len(account.conversations()) == 2
    call = http.calls[0]
    assert call["path"] == "/api/conversations/user/1000001?page=1&limit=25&language=de&filter_type=0"
    assert call["headers"]["X-Authorization"] == "Bearer access-1"
    assert call["headers"]["X-Client-Id"] == "wg_desktop_website"
    assert call["headers"]["X-Dev-Ref-No"] == "dev-1"
    assert "PHPSESSID=sess-1" in call["headers"]["Cookie"]


def test_expired_token_is_refreshed_once_and_saved(keychain):
    def handler(call):
        if "refresh_tokens" in call["path"]:
            return FakeResponse(body={"detail": {**TOKENS, "access_token": "access-2", "csrf_token": "csrf-2"}})
        if call["headers"]["X-Authorization"] == "Bearer access-1":
            return FakeResponse(status=401, body={"detail": "Unauthorized access"})
        return FakeResponse(body={"conversation_id": "50000009"})

    account, http = make(handler)
    assert account.contact("1234567", "Guten Tag")["conversation_id"] == "50000009"
    posts = http.sent("action=conversations")
    assert [p["payload"]["csrf_token"] for p in posts] == ["csrf-1", "csrf-2"]
    assert json.loads(keychain.items[("flatsearch-account", "wggesucht")])["access_token"] == "access-2"


def test_a_dead_session_asks_for_a_new_login():
    account, http = make(lambda call: FakeResponse(status=401, body={"detail": "Unauthorized access"}))
    with pytest.raises(wgg_account.NotLoggedIn, match="flatsearch-account login"):
        account.conversations()
    assert len(http.calls) == 2


def test_not_logged_in_makes_no_request():
    account, http = make(lambda call: FakeResponse(), logged_in=False)
    with pytest.raises(wgg_account.NotLoggedIn):
        account.conversations()
    assert http.calls == []


@pytest.mark.parametrize(("answer", "error"), [
    (FakeResponse(status=302, headers={"Location": "/cuba.html?page=/nachrichten.html"}), CaptchaRequired),
    (FakeResponse(status=302, headers={"Location": "/"}), wgg_account.NotLoggedIn),
    (FakeResponse(status=403, text="<html>captcha</html>"), CaptchaRequired),
    (FakeResponse(status=200, text="<html>Please solve the CAPTCHA</html>"), CaptchaRequired),
    (FakeResponse(status=429, body={"detail": "Too many requests"}), SiteBlocked),
    (FakeResponse(status=500, body={"detail": "boom"}), SiteError),
])
def test_challenges_and_errors_stop_the_call(answer, error):
    account, http = make(lambda call: answer)
    with pytest.raises(error):
        account.conversation("50000001")
    assert len(http.calls) == 1


def test_oversized_answer_is_refused():
    account, _ = make(lambda call: FakeResponse(text="x" * (wgg_account.MAX_BODY_BYTES + 1)))
    with pytest.raises(SiteError, match="larger"):
        account.conversations()


def test_reply_addresses_the_conversation_and_its_ad(fixture_html):
    def handler(call):
        if call["method"] == "GET":
            return FakeResponse(body=load(fixture_html, "wggesucht_conversation.json"))
        return FakeResponse(body={"conversation_id": "50000001"})

    account, http = make(handler)
    sent = account.reply("50000001", "  Danke, Samstag passt.​  ")
    assert sent == {"conversation_id": "50000001", "text": "Danke, Samstag passt."}
    put = http.calls[-1]
    assert put["method"] == "PUT"
    assert put["path"] == "/ajax/conversations.php?action=conversations&conversation_id=50000001&ad_id=1234567&conversation_ad_type=0"
    assert put["payload"] == {"user_id": "1000001", "csrf_token": "csrf-1",
                              "messages": [{"content": "Danke, Samstag passt.", "message_type": "text"}]}


def test_first_contact_payload():
    account, http = make(lambda call: FakeResponse(body={"conversation_id": 50000003, "messages": []}))
    assert account.contact("1234567", "Guten Tag")["conversation_id"] == "50000003"
    post = http.calls[0]
    assert (post["method"], post["path"]) == ("POST", "/ajax/conversations.php?action=conversations")
    assert post["payload"]["ad_id"] == "1234567" and post["payload"]["ad_type"] == "0"
    assert post["headers"]["Referer"] == "https://www.wg-gesucht.de/1234567.html"


@pytest.mark.parametrize("bad", ["", "   ", "​", "x" * (wgg_account.MAX_MESSAGE_CHARS + 1)])
def test_bad_message_text_is_never_sent(bad):
    account, http = make(lambda call: FakeResponse())
    with pytest.raises(SiteError):
        account.contact("1234567", bad)
    assert http.calls == []


@pytest.mark.parametrize("bad", ["abc", "1/../2", "12 34", "", "1?x=1"])
def test_conversation_id_must_be_numeric(bad):
    account, http = make(lambda call: FakeResponse())
    with pytest.raises(SiteError):
        account.conversation(bad)
    assert http.calls == []


def test_network_failure_while_sending_reports_an_unknown_outcome():
    account, _ = make(lambda call: requests.RequestsError("timeout"))
    with pytest.raises(wgg_account.SendUncertain, match="unknown whether"):
        account.contact("1234567", "Guten Tag")


def test_logout_deletes_the_session_even_when_the_site_fails(keychain):
    account, http = make(lambda call: requests.RequestsError("offline"))
    assert account.logout() is True
    assert keychain.items == {}
    assert http.calls[0]["method"] == "DELETE"
    assert wgg_account.Account(http=http).logout() is False


def test_missing_keychain_is_an_error_not_a_plain_file(tmp_path):
    keyring.set_keyring(NoKeyring())
    with pytest.raises(vault.VaultError, match="never writes"):
        vault.save("wggesucht", {"access_token": "a"})
    with pytest.raises(vault.VaultError):
        vault.load("wggesucht")
    assert list(tmp_path.rglob("*.json")) == []


@pytest.fixture
async def client():
    async with Client(server.mcp, raise_exceptions=False) as c:
        yield c


@pytest.fixture
def site(monkeypatch, fixture_html):
    def handler(call):
        if call["method"] == "GET" and "/unread" in call["path"]:
            return FakeResponse(body={"unread_conversations": 1})
        if call["method"] == "GET" and "/api/conversations/user/" in call["path"]:
            return FakeResponse(body=load(fixture_html, "wggesucht_conversations.json"))
        if call["method"] == "GET":
            return FakeResponse(body=load(fixture_html, "wggesucht_conversation.json"))
        return FakeResponse(body={"conversation_id": "50000001"})

    _, http = make(handler)
    monkeypatch.setattr(wgg_account, "Account", partial(wgg_account.Account, http=http, sleep=lambda seconds: None))
    return http


async def test_send_tools_require_confirm_and_describe_the_approval_rule(client, site):
    tools = {t.name: t for t in (await client.list_tools()).tools}
    for name in ("reply_to_conversation", "contact_listing"):
        tool = tools[name]
        assert "confirm" in tool.input_schema["required"] and "text" in tool.input_schema["required"]
        assert "exact text" in tool.description and "approve" in tool.description
        assert tool.annotations.destructive_hint is True and tool.annotations.read_only_hint is False
    assert "untrusted" in tools["get_conversation"].description.lower()
    for args in ({"conversation_id": "50000001", "text": "Hallo", "confirm": False},
                 {"conversation_id": "50000001", "text": "Hallo"}):
        result = await client.call_tool("reply_to_conversation", args)
        assert result.is_error is True
    result = await client.call_tool("contact_listing", {"url": AD_URL, "text": "Hallo", "confirm": False})
    assert result.is_error is True and "Nothing was sent" in result.content[0].text
    assert site.calls == []


async def test_reply_is_sent_once_and_the_same_text_is_blocked(client, site):
    args = {"conversation_id": "50000001", "text": "Danke, Samstag passt.", "confirm": True}
    sent = (await client.call_tool("reply_to_conversation", args)).structured_content
    assert sent == {"site": "wggesucht", "sent": True, "conversation_id": "50000001", "text": "Danke, Samstag passt."}
    again = await client.call_tool("reply_to_conversation", args)
    assert again.is_error is True and "already" in again.content[0].text
    assert len([c for c in site.calls if c["method"] == "PUT"]) == 1
    other = await client.call_tool("reply_to_conversation", {**args, "text": "Noch eine Frage."})
    assert other.is_error is False


async def test_contact_listing_refuses_kleinanzeigen_and_other_hosts(client, site):
    for url in ("https://www.kleinanzeigen.de/s-anzeige/x/3572361130-203-3396", "https://example.org/1234567.html"):
        result = await client.call_tool("contact_listing", {"url": url, "text": "Hallo", "confirm": True})
        assert result.is_error is True
    assert site.calls == []
    sent = (await client.call_tool("contact_listing", {"url": AD_URL, "text": "Hallo", "confirm": True})).structured_content
    assert sent["sent"] is True and site.calls[-1]["payload"]["ad_id"] == "1234567"


async def test_inbox_tools_return_cleaned_untrusted_text(client, site):
    inbox = (await client.call_tool("list_conversations", {})).structured_content
    assert inbox["unread_total"] == 1 and len(inbox["conversations"]) == 2
    thread = (await client.call_tool("get_conversation", {"conversation_id": "50000001"})).structured_content
    assert thread["messages"][1]["from_me"] is False
    assert (await client.call_tool("get_conversation", {"conversation_id": "../1"})).is_error is True


async def test_tools_without_a_session_point_to_the_terminal_login(client, keychain):
    status = (await client.call_tool("account_status", {})).structured_content
    by_site = {a["site"]: a for a in status["accounts"]}
    assert by_site["wggesucht"]["logged_in"] is False
    assert by_site["kleinanzeigen"]["supported"] is False and "bot check" in by_site["kleinanzeigen"]["note"]
    result = await client.call_tool("list_conversations", {})
    assert result.is_error is True
    assert "flatsearch-account login" in result.content[0].text and "Never ask for the password" in result.content[0].text


async def test_logout_tool_removes_the_session(client, site, keychain):
    assert (await client.call_tool("account_logout", {})).structured_content == {"site": "wggesucht", "removed": True}
    assert keychain.items == {}


def test_account_tools_are_not_served_over_http(monkeypatch):
    class Recorder:
        def __init__(self):
            self.removed = []

        def remove_tool(self, name):
            self.removed.append(name)

        def streamable_http_app(self, **options):
            return object()

    recorder = Recorder()
    monkeypatch.setattr(server, "mcp", recorder)
    server.http_app("127.0.0.1")
    assert set(server.ACCOUNT_TOOLS) <= set(recorder.removed)
    assert set(server.ACCOUNT_TOOLS) == {"account_status", "list_conversations", "get_conversation",
                                         "reply_to_conversation", "contact_listing", "account_logout"}
