"""Country of an IP address, for the Stats page.

Cloudflare (or another proxy) can send the country in a header; when it doesn't, the server
looks the address up in a free country database from DB-IP (IP to Country Lite, CC BY 4.0,
https://db-ip.com). The file is downloaded into the data folder on first start and refreshed
once a month. Lookups happen in memory on the server: addresses are never sent anywhere.
Set HAUL_GEOIP_FILE to use your own MaxMind-format country file instead.
"""
from __future__ import annotations

import gzip
import ipaddress
import logging
import os
import shutil
import threading
import time
import urllib.request
from functools import lru_cache
from pathlib import Path

from . import config

log = logging.getLogger("haul.geo")

URL = "https://download.db-ip.com/free/dbip-country-lite-{month}.mmdb.gz"
REFRESH_DAYS = 32
_lock = threading.Lock()
_reader = None
_loaded_mtime = 0.0
_stop = threading.Event()
_status: dict = {"source": None, "error": None, "updated": None}


def path() -> Path:
    return Path(config.GEOIP_FILE) if config.GEOIP_FILE else config.DATA_DIR / "geo" / "country.mmdb"


def _open():
    """The database reader, reopened when the file changes. None when there's no file."""
    global _reader, _loaded_mtime
    p = path()
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return None
    if _reader is not None and mtime == _loaded_mtime:
        return _reader
    with _lock:
        if _reader is not None and mtime == _loaded_mtime:
            return _reader
        try:
            import maxminddb
            new = maxminddb.open_database(str(p))
        except Exception as e:  # noqa: BLE001 - a broken file just means no countries
            _status["error"] = f"Couldn't read the country database: {e}"[:200]
            return None
        old, _reader, _loaded_mtime = _reader, new, mtime
        _lookup.cache_clear()
        _status.update(updated=mtime, error=None)
        if old is not None:
            try:
                old.close()
            except Exception:  # noqa: BLE001
                pass
    return _reader


@lru_cache(maxsize=4096)
def _lookup(ip: str) -> str | None:
    reader = _reader
    if reader is None:
        return None
    try:
        rec = reader.get(ip)
    except (ValueError, TypeError):
        return None
    if not isinstance(rec, dict):
        return None
    code = ((rec.get("country") or rec.get("registered_country") or {}).get("iso_code") or "").upper()
    return code if len(code) == 2 and code.isalpha() else None


def country(ip: str | None) -> str | None:
    """Two-letter country code for ip, or None (private address, unknown, or no database)."""
    if not ip:
        return None
    try:
        a = ipaddress.ip_address(ip.strip().split("%")[0])
    except ValueError:
        return None
    if not a.is_global:
        return None
    if _open() is None:
        return None
    return _lookup(str(a))


def status() -> dict:
    p = path()
    present = p.exists()
    return {"present": present, "file": str(p) if config.GEOIP_FILE else None,
            "updated": p.stat().st_mtime if present else None, "error": _status.get("error"),
            "source": "custom" if config.GEOIP_FILE else "DB-IP"}


# Download ----------------------------------------------------------------------------------

def _months() -> list[str]:
    """This month and last month, as YYYY-MM (a new month's file may not be out yet)."""
    now = time.gmtime()
    y, m = now.tm_year, now.tm_mon
    prev = (y - 1, 12) if m == 1 else (y, m - 1)
    return [f"{y:04d}-{m:02d}", f"{prev[0]:04d}-{prev[1]:02d}"]


def download() -> bool:
    """Fetches the latest DB-IP country file. Returns True when a new file was saved."""
    if config.GEOIP_FILE:
        return False
    dest = path()
    dest.parent.mkdir(parents=True, exist_ok=True)
    last = None
    for month in _months():
        tmp = dest.with_suffix(".part")
        try:
            req = urllib.request.Request(URL.format(month=month), headers={"User-Agent": "haul-server"})
            with urllib.request.urlopen(req, timeout=60) as r, gzip.GzipFile(fileobj=r) as gz, open(tmp, "wb") as out:
                shutil.copyfileobj(gz, out)
            import maxminddb
            maxminddb.open_database(str(tmp)).close()   # make sure it's a good file before using it
            os.replace(tmp, dest)
            _status["error"] = None
            log.info("country database updated (%s)", month)
            return True
        except Exception as e:  # noqa: BLE001
            last = e
            try:
                tmp.unlink()
            except OSError:
                pass
    _status["error"] = f"Couldn't download the country database: {last}"[:200]
    log.warning("%s", _status["error"])
    return False


def _stale() -> bool:
    try:
        return path().stat().st_mtime < time.time() - REFRESH_DAYS * 86400
    except OSError:
        return True


def _backfill() -> None:
    from . import store
    try:
        n = store.backfill_countries(country)
        if n:
            log.info("added countries to %d logged downloads and installs", n)
    except Exception:  # noqa: BLE001
        log.exception("filling in countries failed")


def start() -> None:
    """Downloads the database in the background when it's missing or a month old, then fills in
    countries for downloads logged before it was there."""
    _stop.clear()

    def loop():
        wait = 5
        while not _stop.wait(wait):
            wait = 86400
            if config.GEOIP_UPDATE and not config.GEOIP_FILE and _stale():
                if not download():
                    wait = 6 * 3600
            if _open() is not None:
                _backfill()

    threading.Thread(target=loop, name="haul-geo", daemon=True).start()


def stop() -> None:
    _stop.set()
