import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
from pathlib import Path

from .config import ensure_state_dir

PREFIX = "fsk_"
SECRET_BYTES = 32
LABEL = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")


def _digest(salt: str, key: str) -> str:
    return hashlib.sha256(bytes.fromhex(salt) + key.encode()).hexdigest()


class KeyStore:
    def __init__(self, path: Path | None = None):
        self.path = path or ensure_state_dir() / "keys.json"
        self._lock = threading.Lock()
        self._loaded_at: float | None = None
        self._entries: list[dict] = []

    def _read(self) -> list[dict]:
        try:
            stamp = self.path.stat().st_mtime_ns
        except FileNotFoundError:
            self._loaded_at, self._entries = None, []
            return self._entries
        if stamp != self._loaded_at:
            self._entries = json.loads(self.path.read_text())
            self._loaded_at = stamp
        return self._entries

    def _write(self, entries: list[dict]) -> None:
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(entries, indent=1))
        os.chmod(temporary, 0o600)
        temporary.replace(self.path)
        self._loaded_at = None

    def add(self, label: str) -> str:
        if not LABEL.match(label):
            raise ValueError("label must be 1 to 32 characters: lowercase letters, digits, '-' or '_'")
        with self._lock:
            entries = list(self._read())
            if any(e["label"] == label and not e["revoked"] for e in entries):
                raise ValueError(f"an active key labelled {label!r} exists; revoke it first")
            key = PREFIX + secrets.token_urlsafe(SECRET_BYTES)
            salt = secrets.token_hex(16)
            entries.append({"label": label, "salt": salt, "sha256": _digest(salt, key),
                            "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "revoked": None})
            self._write(entries)
        return key

    def revoke(self, label: str) -> int:
        with self._lock:
            entries = list(self._read())
            active = [e for e in entries if e["label"] == label and not e["revoked"]]
            for entry in active:
                entry["revoked"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            if active:
                self._write(entries)
        return len(active)

    def list(self) -> list[dict]:
        with self._lock:
            return [{k: e[k] for k in ("label", "created", "revoked")} for e in self._read()]

    def verify(self, key: str) -> str | None:
        with self._lock:
            entries = [e for e in self._read() if not e["revoked"]]
        found = None
        for entry in entries:
            if hmac.compare_digest(_digest(entry["salt"], key), entry["sha256"]):
                found = entry["label"]
        return found


def main() -> None:
    parser = argparse.ArgumentParser(prog="flatsearch-keys", description="Manage access keys of the hosted flatsearch server.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("add", help="create a key and print it once").add_argument("label")
    commands.add_parser("revoke", help="revoke the active key of a label").add_argument("label")
    commands.add_parser("list", help="list labels, never keys")
    args = parser.parse_args()
    store = KeyStore()
    if args.command == "add":
        try:
            print(store.add(args.label))
        except ValueError as exc:
            sys.exit(str(exc))
    elif args.command == "revoke":
        if not store.revoke(args.label):
            sys.exit(f"no active key labelled {args.label!r}")
        print(f"revoked {args.label}")
    else:
        for entry in store.list():
            print(f"{entry['label']}\tcreated {entry['created']}\t{'revoked ' + entry['revoked'] if entry['revoked'] else 'active'}")
