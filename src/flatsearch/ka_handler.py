import os
import plistlib
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from .config import ensure_state_dir

APP_NAME = "flatsearch login.app"
BUNDLE_ID = "de.flatsearch.login"
CALLBACK_FILE = "ka-callback"
MAX_CALLBACK_CHARS = 4096
MAX_CALLBACK_AGE_SECONDS = 600
LSREGISTER = ("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
TOOLS = ("/usr/bin/osacompile", "/usr/bin/codesign", LSREGISTER)


class HandlerUnavailable(Exception):
    pass


def app_path() -> Path:
    return ensure_state_dir() / APP_NAME


def callback_path() -> Path:
    return ensure_state_dir() / CALLBACK_FILE


def installed() -> bool:
    try:
        info = plistlib.loads((app_path() / "Contents" / "Info.plist").read_bytes())
    except (OSError, plistlib.InvalidFileException):
        return False
    return info.get("FlatsearchPython") == sys.executable


def _quoted(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def applet_source(python: str, home: str | None) -> str:
    command = f"{shlex.quote(python)} -m flatsearch.ka_callback"
    if home:
        command = f"FLATSEARCH_HOME={shlex.quote(home)} {command}"
    return ("on open location theURL\n"
            f"\tdo shell script \"printf %s \" & quoted form of theURL & {_quoted(' | ' + command)}\n"
            "end open location\n")


def _run(arguments: list[str]) -> None:
    try:
        done = subprocess.run(arguments, capture_output=True, text=True, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise HandlerUnavailable(f"{Path(arguments[0]).name} could not run ({type(exc).__name__}).") from exc
    if done.returncode != 0:
        raise HandlerUnavailable(f"{Path(arguments[0]).name} failed.")


def install(scheme: str, register: bool = True) -> Path:
    if sys.platform != "darwin" or not all(Path(tool).exists() for tool in TOOLS):
        raise HandlerUnavailable("The login helper needs macOS with its standard developer-free tools.")
    target = app_path()
    if target.exists():
        if register:
            subprocess.run([LSREGISTER, "-u", str(target)], capture_output=True, check=False)
        shutil.rmtree(target)
    source = target.with_suffix(".applescript")
    source.write_text(applet_source(sys.executable, os.environ.get("FLATSEARCH_HOME")))
    try:
        _run(["/usr/bin/osacompile", "-o", str(target), str(source)])
    finally:
        source.unlink(missing_ok=True)
    plist = target / "Contents" / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    info.update({"FlatsearchPython": sys.executable, "CFBundleIdentifier": BUNDLE_ID, "CFBundleName": "flatsearch login", "LSUIElement": True,
                 "CFBundleURLTypes": [{"CFBundleURLName": "Kleinanzeigen login for flatsearch", "CFBundleURLSchemes": [scheme]}]})
    plist.write_bytes(plistlib.dumps(info))
    _run(["/usr/bin/codesign", "--force", "-s", "-", str(target)])
    if register:
        _run([LSREGISTER, "-f", str(target)])
    return target


def uninstall() -> bool:
    target = app_path()
    callback_path().unlink(missing_ok=True)
    if not target.exists():
        return False
    if sys.platform == "darwin" and Path(LSREGISTER).exists():
        subprocess.run([LSREGISTER, "-u", str(target)], capture_output=True, check=False)
    shutil.rmtree(target)
    return True


def deliver(address: str, scheme: str) -> bool:
    address = address.strip()
    if len(address) > MAX_CALLBACK_CHARS or urlsplit(address).scheme != scheme or any(ord(c) < 33 or ord(c) > 126 for c in address):
        return False
    path = callback_path()
    partial = path.with_suffix(".part")
    handle = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(handle, "w") as out:
        out.write(address)
    os.replace(partial, path)
    return True


def take() -> str | None:
    path = callback_path()
    try:
        fresh = time.time() - path.stat().st_mtime < MAX_CALLBACK_AGE_SECONDS
        address = path.read_text()
    except OSError:
        return None
    path.unlink(missing_ok=True)
    return address if fresh and address else None


def wait(seconds: float, sleep=time.sleep, step: float = 1.0) -> str | None:
    deadline = time.monotonic() + seconds
    while True:
        found = take()
        if found or time.monotonic() >= deadline:
            return found
        sleep(step)
