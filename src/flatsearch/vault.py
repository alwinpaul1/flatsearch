import json

import keyring
from keyring.errors import KeyringError, PasswordDeleteError

SERVICE = "flatsearch-account"
MAX_BLOB_CHARS = 60_000


class VaultError(Exception):
    pass


def _fail(exc: Exception) -> VaultError:
    return VaultError("The system keychain is not available, so no session can be stored or read. "
                      f"flatsearch never writes session tokens to a plain file. ({type(exc).__name__})")


def load(site: str) -> dict | None:
    try:
        blob = keyring.get_password(SERVICE, site)
    except KeyringError as exc:
        raise _fail(exc) from exc
    if not blob:
        return None
    try:
        data = json.loads(blob)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def save(site: str, data: dict) -> None:
    blob = json.dumps(data, separators=(",", ":"))
    if len(blob) > MAX_BLOB_CHARS:
        raise VaultError("The session is larger than expected and was not stored.")
    try:
        keyring.set_password(SERVICE, site, blob)
    except KeyringError as exc:
        raise _fail(exc) from exc


def delete(site: str) -> bool:
    try:
        if keyring.get_password(SERVICE, site) is None:
            return False
        keyring.delete_password(SERVICE, site)
    except PasswordDeleteError:
        return False
    except KeyringError as exc:
        raise _fail(exc) from exc
    return True
