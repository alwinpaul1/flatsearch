import base64
import hashlib
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

from flatsearch import bridge, extension_cli, native_host
from flatsearch.web import SiteError

REPO = Path(__file__).resolve().parents[1]


class FakeChrome:
    def __init__(self, home: Path, answer):
        self.home = home
        self.answer = answer
        self.seen = []
        self.process = subprocess.Popen([sys.executable, "-m", "flatsearch.native_host"], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, env={**os.environ, "FLATSEARCH_HOME": str(home)})
        threading.Thread(target=self.pump, daemon=True).start()
        deadline = time.time() + 10
        while not self.socket_path.exists() and time.time() < deadline:
            time.sleep(0.02)

    @property
    def socket_path(self) -> Path:
        return self.home / native_host.SOCKET_NAME

    def pump(self):
        while True:
            message = native_host.read_native(self.process.stdout)
            if message is None:
                return
            self.seen.append(message)
            reply = self.answer(message)
            if reply is not None:
                native_host.write_native(self.process.stdin, {"id": message["id"], **reply})

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=10)


@pytest.fixture
def home(monkeypatch):
    path = Path(tempfile.mkdtemp(prefix="fs-", dir="/tmp"))
    monkeypatch.setenv("FLATSEARCH_HOME", str(path))
    yield path
    shutil.rmtree(path, ignore_errors=True)


@pytest.fixture
def chrome(home):
    started = []

    def start(answer):
        started.append(FakeChrome(home, answer))
        return started[-1]

    yield start
    for fake in started:
        if fake.process.poll() is None:
            fake.close()


def test_a_call_travels_to_the_extension_and_back(chrome):
    fake = chrome(lambda message: {"ok": True, "result": {"status": 200, "text": "{}", "echo": message["args"]}})
    result = bridge.call("wgg.read", {"id": "50000001"})
    assert result["echo"] == {"id": "50000001"}
    assert fake.seen[0]["op"] == "wgg.read" and re.fullmatch(r"[0-9a-f]{32}", fake.seen[0]["id"])


def test_socket_and_folder_are_private_to_the_user(chrome, home):
    fake = chrome(lambda message: {"ok": True, "result": {}})
    assert stat.S_IMODE(fake.socket_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(home.stat().st_mode) == 0o700
    assert stat.S_ISSOCK(fake.socket_path.stat().st_mode)


def test_extension_refusals_and_failures_are_errors(chrome):
    chrome(lambda message: {"ok": False, "error": {"kind": "refused", "message": "unknown operation"}}
           if message["op"] == "fetch" else {"ok": False, "error": {"kind": "error", "message": "tab_timeout"}})
    with pytest.raises(SiteError, match="unknown operation"):
        bridge.call("fetch", {"url": "https://www.wg-gesucht.de/"})
    with pytest.raises(bridge.BrowserFailure, match="tab_timeout"):
        bridge.call("wgg.list", {"page": 1, "limit": 25})


@pytest.mark.parametrize("raw", [b"not json\n", b"[]\n", b'{"op": 1, "args": {}}\n', b'{"op": "x", "args": []}\n',
                                 b'{"op": "x"}\n', b"x" * (native_host.MAX_REQUEST_BYTES + 10) + b"\n"])
def test_malformed_socket_requests_never_reach_the_browser(chrome, raw):
    fake = chrome(lambda message: {"ok": True, "result": {}})
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(10)
        connection.connect(str(fake.socket_path))
        try:
            connection.sendall(raw)
            reply = json.loads(connection.makefile().readline())
        except OSError:
            reply = {"ok": False}
    assert reply["ok"] is False
    assert fake.seen == []


def test_the_socket_goes_away_when_the_browser_closes_the_port(chrome):
    fake = chrome(lambda message: {"ok": True, "result": {}})
    fake.close()
    assert not fake.socket_path.exists()
    with pytest.raises(bridge.BridgeUnavailable):
        bridge.call("ping")


def test_no_answer_from_the_extension_is_a_timeout(monkeypatch):
    class Sink:
        def write(self, data):
            return len(data)

        def flush(self):
            return None

    relay = native_host.Relay(Sink(), timeout=0.05)
    reply = relay.ask("wgg.list", {})
    assert reply["ok"] is False and reply["error"]["kind"] == "timeout"
    relay.deliver({"id": "unknown", "ok": True, "result": {}})
    assert relay.waiting == {}


def test_native_frames_round_trip_and_reject_oversized_input(tmp_path):
    path = tmp_path / "frame"
    with path.open("wb") as out:
        native_host.write_native(out, {"id": "1", "op": "ping", "args": {}})
    with path.open("rb") as stream:
        assert native_host.read_native(stream) == {"id": "1", "op": "ping", "args": {}}
        assert native_host.read_native(stream) is None
    path.write_bytes((native_host.MAX_FROM_BROWSER + 1).to_bytes(4, "little") + b"x")
    with path.open("rb") as stream:
        assert native_host.read_native(stream) is None


def test_install_registers_only_this_extension(home, tmp_path):
    hosts = tmp_path / "NativeMessagingHosts"
    manifest = json.loads(extension_cli.install(hosts).read_text())
    assert manifest["name"] == extension_cli.HOST_NAME and manifest["type"] == "stdio"
    assert manifest["allowed_origins"] == [f"chrome-extension://{extension_cli.EXTENSION_ID}/"]
    launcher = Path(manifest["path"])
    assert launcher.is_absolute() and os.access(launcher, os.X_OK)
    assert "flatsearch.native_host" in launcher.read_text()
    assert extension_cli.uninstall(hosts) is True and extension_cli.uninstall(hosts) is False


def test_extension_id_and_host_name_match_the_extension_files():
    manifest = json.loads((REPO / "extension" / "manifest.json").read_text())
    digest = hashlib.sha256(base64.b64decode(manifest["key"])).hexdigest()[:32]
    assert "".join(chr(ord("a") + int(c, 16)) for c in digest) == extension_cli.EXTENSION_ID
    assert f'HOST_NAME = "{extension_cli.HOST_NAME}"' in (REPO / "extension" / "policy.js").read_text()
