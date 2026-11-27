import os
import sys
from pathlib import Path

APP = "flatsearch"


def state_dir() -> Path:
    override = os.environ.get("FLATSEARCH_HOME")
    if override:
        return Path(override).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP
    if os.name == "nt":
        return Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming")) / APP
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / APP


def ensure_state_dir() -> Path:
    path = state_dir()
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    return path


def min_gap_seconds() -> float:
    return max(1.0, float(os.environ.get("FLATSEARCH_MIN_GAP_SECONDS", "1.5")))


DEFAULT_TRANSIT_PROVIDERS = "transitous=motis:https://api.transitous.org"
TRANSIT_KINDS = ("motis-stops", "motis", "rest")


def transit_providers() -> list[dict]:
    providers = []
    for entry in (os.environ.get("FLATSEARCH_TRANSIT_PROVIDERS", "").strip() or DEFAULT_TRANSIT_PROVIDERS).split(","):
        name, _, spec = entry.strip().partition("=")
        kind = next((k for k in TRANSIT_KINDS if spec.startswith(k + ":")), "")
        url = spec[len(kind) + 1:]
        if not name or not kind or not url.startswith(("http://", "https://")):
            raise ValueError(f"bad transit provider {entry!r}; expected name=kind:URL with kind in {TRANSIT_KINDS}")
        base, _, query = url.partition("?")
        params = dict(pair.split("=", 1) for pair in query.split("&") if "=" in pair)
        providers.append({"name": name, "kind": kind, "url": base.rstrip("/"), "params": params})
    return providers


def transit_timeout_seconds() -> float:
    return float(os.environ.get("FLATSEARCH_TRANSIT_TIMEOUT_SECONDS", "25"))


def user_agent(version: str) -> str:
    contact = os.environ.get("FLATSEARCH_CONTACT", "").strip()
    return f"flatsearch-mcp/{version}" + (f" (+{contact})" if contact else "")


def geocoder_url() -> str:
    return os.environ.get("FLATSEARCH_GEOCODER_URL", "https://photon.komoot.io").rstrip("/")
