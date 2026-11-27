import pytest
from mcp import Client

from flatsearch import kleinanzeigen, wggesucht
from flatsearch.query import SiteSearch
from flatsearch.server import mcp
from flatsearch.web import CaptchaRequired

pytestmark = pytest.mark.anyio
AD_URL = "https://www.wg-gesucht.de/wohnungen-in-Berlin-Mitte.1234567.html"


@pytest.fixture
async def client():
    async with Client(mcp, raise_exceptions=True) as c:
        yield c


def card(site, ad_id, title="Helle Wohnung"):
    return {"site": site, "id": ad_id, "url": f"https://example.org/{ad_id}", "title": title}


async def test_tools_declare_titles_annotations_and_output_schemas(client):
    tools = {t.name: t for t in (await client.list_tools()).tools}
    assert set(tools) == {"search_listings", "get_listing", "commute", "find_kleinanzeigen_location",
                          "set_listing_status", "clear_listing_status", "list_listing_statuses",
                          "account_status", "list_conversations", "get_conversation", "reply_to_conversation",
                          "contact_listing", "account_login", "account_logout"}
    for tool in tools.values():
        assert tool.title and tool.description
        assert tool.output_schema and tool.output_schema["type"] == "object"
        assert tool.annotations is not None
    assert tools["get_listing"].annotations.read_only_hint is True
    assert tools["search_listings"].annotations.read_only_hint is False
    assert tools["clear_listing_status"].annotations.destructive_hint is True
    assert tools["set_listing_status"].annotations.open_world_hint is False
    assert tools["search_listings"].input_schema.get("required") is None


async def test_search_needs_a_location(client):
    result = await client.call_tool("search_listings", {})
    assert result.is_error is True
    assert "kleinanzeigen_location_id" in result.content[0].text


async def test_search_reports_a_captcha_and_keeps_the_other_site(client, monkeypatch):
    def captcha(location_id, q):
        raise CaptchaRequired("captcha shown")

    monkeypatch.setattr(wggesucht, "search", captcha)
    monkeypatch.setattr(kleinanzeigen, "search", lambda location_id, q: SiteSearch(
        cards=[card("kleinanzeigen", "111"), card("kleinanzeigen", "222", "Tausch gesucht")], pages_fetched=1))
    args = {"kleinanzeigen_location_id": 1, "wggesucht_city_id": 1, "exclude_keywords": ["tausch"]}
    data = (await client.call_tool("search_listings", args)).structured_content
    assert [c["id"] for c in data["listings"]] == ["111"]
    assert data["listings"][0]["is_new"] is True
    assert data["excluded_count"] == 1
    reports = {r["site"]: r for r in data["sites"]}
    assert reports["wggesucht"]["ok"] is False
    assert reports["wggesucht"]["error_kind"] == "captcha"
    assert reports["kleinanzeigen"]["found"] == 2
    again = (await client.call_tool("search_listings", {**args, "only_new": True})).structured_content
    assert again["listings"] == []


async def test_search_fails_when_every_site_fails(client, monkeypatch):
    def captcha(location_id, q):
        raise CaptchaRequired("captcha shown")

    monkeypatch.setattr(wggesucht, "search", captcha)
    result = await client.call_tool("search_listings", {"wggesucht_city_id": 1})
    assert result.is_error is True
    assert "captcha shown" in result.content[0].text


async def test_get_listing_rejects_other_hosts(client):
    result = await client.call_tool("get_listing", {"url": "https://example.org/ad/1234567"})
    assert result.is_error is True


async def test_status_round_trip(client):
    changed = await client.call_tool("set_listing_status", {"url": AD_URL, "status": "contacted", "note": "asked about heating"})
    assert changed.structured_content == {"site": "wggesucht", "id": "1234567", "status": "contacted", "changed": True}
    entries = (await client.call_tool("list_listing_statuses", {})).structured_content["entries"]
    assert [(e["id"], e["status"], e["note"]) for e in entries] == [("1234567", "contacted", "asked about heating")]
    assert (await client.call_tool("list_listing_statuses", {"status": "declined"})).structured_content["entries"] == []
    assert (await client.call_tool("clear_listing_status", {"url": AD_URL})).structured_content["changed"] is True
    assert (await client.call_tool("clear_listing_status", {"url": AD_URL})).structured_content["changed"] is False


async def test_prompts_and_resource(client):
    prompts = {p.name for p in (await client.list_prompts()).prompts}
    assert prompts == {"screen_listings", "find_flats"}
    rendered = await client.get_prompt("screen_listings", {"criteria": "at most two rooms", "listing_urls": AD_URL})
    text = rendered.messages[0].content.text
    assert "at most two rooms" in text and AD_URL in text
    guide = await client.read_resource("flatsearch://guide/locations")
    assert "city id" in guide.contents[0].text
