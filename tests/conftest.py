from pathlib import Path

import keyring
import pytest
from keyring.backend import KeyringBackend

from flatsearch import store, wgg_account

FIXTURES = Path(__file__).parent / "fixtures"


class MemoryKeyring(KeyringBackend):
    priority = 1

    def __init__(self):
        super().__init__()
        self.items: dict[tuple[str, str], str] = {}

    def get_password(self, service, username):
        return self.items.get((service, username))

    def set_password(self, service, username, password):
        self.items[(service, username)] = password

    def delete_password(self, service, username):
        del self.items[(service, username)]


@pytest.fixture(autouse=True)
def isolated_state(tmp_path, monkeypatch):
    monkeypatch.setenv("FLATSEARCH_HOME", str(tmp_path / "state"))
    previous = keyring.get_keyring()
    keyring.set_keyring(MemoryKeyring())
    monkeypatch.setattr(wgg_account, "_last_request", 0.0)
    store.reset()
    yield
    store.reset()
    keyring.set_keyring(previous)


@pytest.fixture
def keychain():
    return keyring.get_keyring()


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def fixture_html():
    def load(name: str) -> str:
        return (FIXTURES / name).read_text()
    return load
