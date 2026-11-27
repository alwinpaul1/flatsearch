import json
import sqlite3
import threading
import time

from .config import ensure_state_dir
from .identity import LOCAL_OWNER, current_owner

_db: sqlite3.Connection | None = None
_lock = threading.RLock()


def db() -> sqlite3.Connection:
    global _db
    with _lock:
        if _db is None:
            _db = sqlite3.connect(ensure_state_dir() / "state.db", check_same_thread=False)
            legacy = {r[0] for r in _db.execute("select name from sqlite_master where type='table'")}
            _db.executescript("""
                create table if not exists ad_seen (owner text, site text, id text, first_seen real, primary key (owner, site, id));
                create table if not exists ad_status (owner text, site text, id text, status text, note text, updated real, primary key (owner, site, id));
                create table if not exists cache (key text primary key, data text, fetched real);
                create table if not exists kv (key text primary key, value text);
            """)
            if "seen" in legacy and "ad_seen" not in legacy:
                _db.execute("insert or ignore into ad_seen select ?, site, id, first_seen from seen", (LOCAL_OWNER,))
            if "status" in legacy and "ad_status" not in legacy:
                _db.execute("insert or ignore into ad_status select ?, site, id, status, note, updated from status", (LOCAL_OWNER,))
            _db.commit()
        return _db


def reset() -> None:
    global _db
    with _lock:
        if _db is not None:
            _db.close()
        _db = None


def mark_seen(site: str, ad_ids: list[str]) -> set[str]:
    new = set()
    now = time.time()
    owner = current_owner.get()
    with _lock:
        for ad_id in ad_ids:
            if db().execute("insert or ignore into ad_seen values (?,?,?,?)", (owner, site, ad_id, now)).rowcount:
                new.add(ad_id)
        db().commit()
    return new


def _status_row(row) -> dict:
    site, ad_id, status, note, updated = row
    return {"site": site, "id": ad_id, "status": status, "note": note,
            "updated": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(updated))}


def set_status(site: str, ad_id: str, status: str, note: str = "") -> None:
    with _lock:
        db().execute("insert or replace into ad_status values (?,?,?,?,?,?)",
                     (current_owner.get(), site, ad_id, status, note, time.time()))
        db().commit()


def clear_status(site: str, ad_id: str) -> bool:
    with _lock:
        removed = db().execute("delete from ad_status where owner=? and site=? and id=?",
                               (current_owner.get(), site, ad_id)).rowcount > 0
        db().commit()
    return removed


def get_status(site: str, ad_id: str) -> dict | None:
    with _lock:
        row = db().execute("select site, id, status, note, updated from ad_status where owner=? and site=? and id=?",
                           (current_owner.get(), site, ad_id)).fetchone()
    return _status_row(row) if row else None


def all_status(status: str | None = None) -> list[dict]:
    with _lock:
        rows = db().execute("select site, id, status, note, updated from ad_status where owner=? order by updated desc",
                            (current_owner.get(),)).fetchall()
    return [_status_row(r) for r in rows if status is None or r[2] == status]


def cache_get(key: str, max_age_s: float) -> dict | None:
    with _lock:
        row = db().execute("select data, fetched from cache where key=?", (key,)).fetchone()
    return json.loads(row[0]) if row and time.time() - row[1] < max_age_s else None


def cache_put(key: str, data: dict) -> None:
    with _lock:
        db().execute("insert or replace into cache values (?,?,?)", (key, json.dumps(data), time.time()))
        db().commit()


def kv_get(key: str) -> str | None:
    with _lock:
        row = db().execute("select value from kv where key=?", (key,)).fetchone()
    return row[0] if row else None


def kv_put(key: str, value: str) -> None:
    with _lock:
        db().execute("insert or replace into kv values (?,?)", (key, value))
        db().commit()
