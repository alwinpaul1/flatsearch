from pathlib import Path

import pytest

from flatsearch import store

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture(autouse=True)
def isolated_state(tmp_path, monkeypatch):
    monkeypatch.setenv("FLATSEARCH_HOME", str(tmp_path / "state"))
    store.reset()
    yield
    store.reset()


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def fixture_html():
    def load(name: str) -> str:
        return (FIXTURES / name).read_text()
    return load
