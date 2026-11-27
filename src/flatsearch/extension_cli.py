import argparse
import json
import os
import shlex
import sys
from pathlib import Path

from . import bridge
from .config import ensure_state_dir
from .web import SiteError

HOST_NAME = "de.flatsearch.bridge"
EXTENSION_ID = "doghpbnigdpjklepiojogpkmceokegmh"
LAUNCHER_NAME = "flatsearch-bridge"


def chrome_hosts_dir() -> Path:
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Google" / "Chrome" / "NativeMessagingHosts"
    if os.name == "nt":
        raise SystemExit("Windows registers native messaging hosts in the registry; this command does not do that.")
    return Path.home() / ".config" / "google-chrome" / "NativeMessagingHosts"


def extension_dir() -> Path | None:
    found = Path(__file__).resolve().parents[2] / "extension"
    return found if (found / "manifest.json").exists() else None


def install(hosts_dir: Path) -> Path:
    launcher = ensure_state_dir() / LAUNCHER_NAME
    lines = ["#!/bin/sh"]
    if os.environ.get("FLATSEARCH_HOME"):
        lines.append(f"export FLATSEARCH_HOME={shlex.quote(os.environ['FLATSEARCH_HOME'])}")
    lines.append(f"exec {shlex.quote(sys.executable)} -m flatsearch.native_host")
    launcher.write_text("\n".join(lines) + "\n")
    os.chmod(launcher, 0o700)
    hosts_dir.mkdir(parents=True, exist_ok=True)
    manifest = hosts_dir / f"{HOST_NAME}.json"
    manifest.write_text(json.dumps({
        "name": HOST_NAME,
        "description": "flatsearch bridge between the local MCP server and the flatsearch browser extension",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{EXTENSION_ID}/"],
    }, indent=2) + "\n")
    os.chmod(manifest, 0o600)
    return manifest


def uninstall(hosts_dir: Path) -> bool:
    removed = False
    for path in (hosts_dir / f"{HOST_NAME}.json", ensure_state_dir() / LAUNCHER_NAME):
        if path.exists():
            path.unlink()
            removed = True
    return removed


def main() -> None:
    parser = argparse.ArgumentParser(prog="flatsearch-extension",
                                     description="Register the bridge that the flatsearch browser extension talks to.")
    parser.add_argument("command", choices=("install", "uninstall", "status"))
    parser.add_argument("--hosts-dir", type=Path, default=None, help="Native messaging hosts folder of the browser.")
    args = parser.parse_args()
    hosts_dir = args.hosts_dir or chrome_hosts_dir()
    if args.command == "install":
        print(f"Registered: {install(hosts_dir)}")
        folder = extension_dir()
        print("Next: open chrome://extensions, switch on Developer mode, choose 'Load unpacked' and pick")
        print(f"  {folder or 'the extension/ folder of the flatsearch repository'}")
        print(f"The extension id must read {EXTENSION_ID}.")
    elif args.command == "uninstall":
        print("Removed." if uninstall(hosts_dir) else "Nothing was registered.")
    else:
        print(f"Host manifest: {'present' if (hosts_dir / f'{HOST_NAME}.json').exists() else 'missing'}")
        try:
            print(f"Extension: connected, version {bridge.call('ping').get('version')}")
        except SiteError as exc:
            print(f"Extension: not connected. {exc}")
            sys.exit(1)
