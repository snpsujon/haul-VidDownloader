"""Anonymous usage stats from the Android app and the browser extension.

Each install makes a random ID the first time it runs (not the phone's or browser's ID) and,
while "Send anonymous usage stats" is on, sends a small ping when it's opened (at most every
few hours): its version, the Android or browser version, phone model and CPU type, and how many
downloads it made since the last ping, counted per site, video or audio, quality and whether
they worked. No links, titles, file names, accounts or IP addresses are stored. The country
comes from the address the ping arrives from, and only the two-letter code is kept. The server
keeps a hash of the install ID, never the ID itself.

The admin Stats page shows daily, weekly and monthly active installs, versions, devices,
countries, and downloads with failure rates per site.
"""
from __future__ import annotations

import hashlib
import re
import time
from collections import defaultdict, deque
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from . import store

KEEP_DAYS = 400
PINGS_PER_HOUR = 30   # per address; a household of phones shares one

_SCHEMA = """
CREATE TABLE IF NOT EXISTS usage_installs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  first_seen REAL NOT NULL,
  last_seen REAL NOT NULL,
  version TEXT,
  os TEXT,
  model TEXT,
  cpu TEXT,
  browser TEXT,
  helper TEXT,
  lang TEXT,
  country TEXT
);
CREATE INDEX IF NOT EXISTS usage_installs_seen ON usage_installs(last_seen);
CREATE TABLE IF NOT EXISTS usage_days (
  id TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  country TEXT,
  PRIMARY KEY (id, day)
);
CREATE INDEX IF NOT EXISTS usage_days_day ON usage_days(day);
CREATE TABLE IF NOT EXISTS usage_downloads (
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT '',
  site TEXT NOT NULL,
  kind TEXT NOT NULL,
  quality TEXT NOT NULL,
  ok INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, source, country, site, kind, quality, ok)
);
"""

_ready = None


def _db():
    global _ready
    c = store._conn
    if c is None:
        return None
    if _ready is not c:
        c.executescript(_SCHEMA)
        old = time.time() - KEEP_DAYS * 86400
        c.execute("DELETE FROM usage_installs WHERE last_seen < ?", (old,))
        c.execute("DELETE FROM usage_days WHERE day < ?", (_day(old),))
        c.execute("DELETE FROM usage_downloads WHERE day < ?", (_day(old),))
        c.commit()
        _ready = c
    return c


def _day(ts: float | None = None) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(time.time() if ts is None else ts))


def _hash(install_id: str) -> str:
    return hashlib.sha256(("haul-usage:" + install_id).encode()).hexdigest()[:24]


def _site(host: str) -> str:
    from .reports import site_of
    host = (host or "").strip().lower()[:100]
    if not host:
        return "?"
    return site_of(host if "://" in host else "https://" + host)


_QUALITY = re.compile(r"^[A-Za-z0-9 .+_-]{1,20}$")


def _quality(q: str | None) -> str:
    q = (q or "").strip()
    return q if _QUALITY.match(q) else ("other" if q else "")


# Recording ---------------------------------------------------------------------------------

def record(p: "Ping", country: str | None, now: float | None = None) -> None:
    now = time.time() if now is None else now
    today = _day(now)
    hid = _hash(p.id)
    oldest = _day(now - 8 * 86400)
    with store._lock:
        c = _db()
        if c is None:
            return
        c.execute(
            "INSERT INTO usage_installs (id, source, first_seen, last_seen, version, os, model, cpu, browser, helper, lang, country) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, "
            "source = excluded.source, version = excluded.version, os = excluded.os, model = excluded.model, cpu = excluded.cpu, "
            "browser = excluded.browser, helper = excluded.helper, lang = excluded.lang, country = COALESCE(excluded.country, country)",
            (hid, p.source, now, now, p.version, p.os, p.model, p.cpu, p.browser, p.helper, p.lang, country))
        c.execute("INSERT OR IGNORE INTO usage_days (id, day, source, country) VALUES (?, ?, ?, ?)", (hid, today, p.source, country))
        for d in p.downloads:
            day = d.day if d.day and oldest <= d.day <= today else today
            c.execute(
                "INSERT INTO usage_downloads (day, source, country, site, kind, quality, ok, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(day, source, country, site, kind, quality, ok) DO UPDATE SET n = n + excluded.n",
                (day, p.source, country or "", _site(d.site), d.kind, _quality(d.quality), int(d.ok), d.n))
        c.commit()


def clear(install_id: str | None = None) -> int:
    """Deletes everything, or one install's record and active days when given the ID that
    install shows in its settings (its download counts are already mixed in with others')."""
    with store._lock:
        c = _db()
        if c is None:
            return 0
        if install_id:
            hid = _hash(install_id.strip())
            n = c.execute("DELETE FROM usage_installs WHERE id = ?", (hid,)).rowcount
            c.execute("DELETE FROM usage_days WHERE id = ?", (hid,))
        else:
            n = c.execute("DELETE FROM usage_installs").rowcount
            c.execute("DELETE FROM usage_days")
            c.execute("DELETE FROM usage_downloads")
        c.commit()
    return n


# Report ------------------------------------------------------------------------------------

def report(days: int = 30, country: str | None = None, source: str | None = None, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    days = max(1, min(days, 365))
    today = _day(now)
    first = _day(now - (days - 1) * 86400)
    since = now - days * 86400
    out: dict = {"days": days}
    w_i, a_i = "", []     # installs table
    w_d, a_d = "", []     # usage_days / usage_downloads
    if source:
        w_i += " AND source = ?"; a_i.append(source)
        w_d += " AND source = ?"; a_d.append(source)
    if country:
        cc = "" if country == "??" else country
        w_i += " AND COALESCE(country, '') = ?"; a_i.append(cc)
        w_d += " AND COALESCE(country, '') = ?"; a_d.append(cc)
    with store._lock:
        c = _db()
        if c is None:
            return {**out, "empty": True}
        q = c.execute

        def active(from_day: str, src: str | None = None) -> int:
            extra, args = (" AND source = ?", [src]) if src else ("", [])
            return q(f"SELECT COUNT(DISTINCT id) FROM usage_days WHERE day >= ? AND day <= ?{w_d}{extra}",
                     (from_day, today, *a_d, *args)).fetchone()[0]

        out["active"] = {
            "day": active(today), "week": active(_day(now - 6 * 86400)), "month": active(_day(now - 29 * 86400)),
            "range": active(first),
            "app": active(first, "app"), "extension": active(first, "extension"),
        }
        out["installs"] = q(f"SELECT COUNT(*) FROM usage_installs WHERE 1=1{w_i}", a_i).fetchone()[0]
        out["new"] = q(f"SELECT COUNT(*) FROM usage_installs WHERE first_seen >= ?{w_i}", (since, *a_i)).fetchone()[0]
        out["before"] = {"active": q(f"SELECT COUNT(DISTINCT id) FROM usage_days WHERE day >= ? AND day < ?{w_d}",
                                     (_day(now - (2 * days - 1) * 86400), first, *a_d)).fetchone()[0],
                         "new": q(f"SELECT COUNT(*) FROM usage_installs WHERE first_seen >= ? AND first_seen < ?{w_i}",
                                  (since - days * 86400, since, *a_i)).fetchone()[0]}

        act = {r[0]: r[1] for r in q(f"SELECT day, COUNT(DISTINCT id) FROM usage_days WHERE day >= ?{w_d} GROUP BY day",
                                     (first, *a_d)).fetchall()}
        new = {r[0]: r[1] for r in q(f"SELECT date(first_seen, 'unixepoch', 'localtime'), COUNT(*) FROM usage_installs "
                                     f"WHERE first_seen >= ?{w_i} GROUP BY 1", (since, *a_i)).fetchall()}
        dl = defaultdict(lambda: [0, 0])
        for r in q(f"SELECT day, ok, SUM(n) FROM usage_downloads WHERE day >= ?{w_d} GROUP BY day, ok", (first, *a_d)).fetchall():
            dl[r[0]][0 if r[1] else 1] += r[2]
        series = []
        for i in range(days):
            d = _day(now - (days - 1 - i) * 86400)
            series.append({"day": d, "active": act.get(d, 0), "new": new.get(d, 0), "ok": dl[d][0], "failed": dl[d][1]})
        out["series"] = series

        def group(col: str, limit: int = 15) -> list[dict]:
            return [{"key": r[0] or "", "n": r[1]} for r in q(
                f"SELECT {col} AS k, COUNT(*) AS n FROM usage_installs WHERE last_seen >= ?{w_i} GROUP BY k ORDER BY n DESC LIMIT {limit}",
                (since, *a_i)).fetchall()]

        out["versions"] = [{"key": (r[0] or "?") + " " + (r[1] or "?"), "source": r[0], "n": r[2]} for r in q(
            f"SELECT source, version, COUNT(*) FROM usage_installs WHERE last_seen >= ?{w_i} GROUP BY source, version "
            f"ORDER BY 3 DESC LIMIT 20", (since, *a_i)).fetchall()]
        out["os"] = group("os")
        out["models"] = group("model", 20)
        out["cpus"] = group("cpu")
        out["browsers"] = group("browser")
        out["helpers"] = [x for x in group("helper") if x["key"]]
        out["langs"] = group("lang")
        if not country:
            out["countries"] = [{"key": r[0] or "", "n": r[1]} for r in q(
                "SELECT COALESCE(country, '') AS k, COUNT(DISTINCT id) FROM usage_days WHERE day >= ?"
                + (" AND source = ?" if source else "") + " GROUP BY k ORDER BY 2 DESC LIMIT 250",
                (first, *([source] if source else []))).fetchall()]
        # When each install was last opened.
        out["last_open"] = [{"key": k, "n": q(f"SELECT COUNT(*) FROM usage_installs WHERE last_seen >= ? AND last_seen < ?{w_i}",
                                                 (now - hi * 86400, now - lo * 86400, *a_i)).fetchone()[0]}
                            for k, lo, hi in (("Today", 0, 1), ("1–7 days ago", 1, 7), ("8–30 days ago", 7, 30), ("Over 30 days ago", 30, KEEP_DAYS))]

        tot = q(f"SELECT COALESCE(SUM(n), 0), COALESCE(SUM(CASE WHEN ok = 0 THEN n END), 0) FROM usage_downloads WHERE day >= ?{w_d}",
                (first, *a_d)).fetchone()
        out["downloads"] = {"total": tot[0], "failed": tot[1]}
        out["sites"] = [{"site": r[0], "n": r[1], "failed": r[2]} for r in q(
            f"SELECT site, SUM(n), SUM(CASE WHEN ok = 0 THEN n ELSE 0 END) FROM usage_downloads WHERE day >= ?{w_d} "
            "GROUP BY site ORDER BY 2 DESC LIMIT 30", (first, *a_d)).fetchall()]
        out["kinds"] = [{"key": r[0], "n": r[1], "failed": r[2]} for r in q(
            f"SELECT kind, SUM(n), SUM(CASE WHEN ok = 0 THEN n ELSE 0 END) FROM usage_downloads WHERE day >= ?{w_d} "
            "GROUP BY kind ORDER BY 2 DESC", (first, *a_d)).fetchall()]
        out["qualities"] = [{"key": (r[0] + " " + r[1]).strip(), "n": r[2]} for r in q(
            f"SELECT kind, quality, SUM(n) FROM usage_downloads WHERE day >= ?{w_d} AND quality != '' "
            "GROUP BY kind, quality ORDER BY 3 DESC LIMIT 15", (first, *a_d)).fetchall()]
        out["sources"] = [{"key": r[0], "n": r[1]} for r in q(
            f"SELECT source, SUM(n) FROM usage_downloads WHERE day >= ?{w_d} GROUP BY source ORDER BY 2 DESC", (first, *a_d)).fetchall()]
    return out


# API ---------------------------------------------------------------------------------------

class DownloadCount(BaseModel):
    day: str | None = Field(None, pattern=r"^\d{4}-\d{2}-\d{2}$", description="The day they happened, YYYY-MM-DD")
    site: str = Field(..., max_length=100, description="The site's host name only, like youtube.com. Never a link.")
    kind: Literal["video", "audio", "file"] = "video"
    quality: str | None = Field(None, max_length=20, description="Like 1080p or mp3 320")
    ok: bool = True
    n: int = Field(1, ge=1, le=1000)


class Ping(BaseModel):
    source: Literal["app", "extension"]
    id: str = Field(..., min_length=16, max_length=64, pattern=r"^[A-Za-z0-9-]+$",
                    description="A random ID the app made for itself, not a device ID")
    version: str | None = Field(None, max_length=40)
    os: str | None = Field(None, max_length=40, description="Like Android 14, or Windows")
    model: str | None = Field(None, max_length=60, description="Phone maker and model (app only)")
    cpu: str | None = Field(None, max_length=30, description="Like arm64-v8a or x86-64")
    browser: str | None = Field(None, max_length=40, description="Browser and major version (extension only)")
    helper: str | None = Field(None, max_length=40, description="The PC helper's version, when it's installed")
    lang: str | None = Field(None, max_length=12)
    downloads: list[DownloadCount] = Field(default_factory=list, max_length=300)


_recent: dict[str, deque] = {}


def _limited(ip: str, now: float) -> bool:
    q = _recent.setdefault(ip, deque())
    while q and q[0] < now - 3600:
        q.popleft()
    if len(q) >= PINGS_PER_HOUR:
        return True
    q.append(now)
    if len(_recent) > 20000:
        for k in [k for k, v in _recent.items() if not v or v[-1] < now - 3600]:
            _recent.pop(k, None)
    return False


def make_public_router(client_ip, client_country, check_visitor) -> APIRouter:
    r = APIRouter(prefix="/api", tags=["server"])

    @r.post("/usage", status_code=204, summary="Anonymous usage ping from the app or extension (when the person leaves it on)")
    async def usage(body: Ping, request: Request):
        check_visitor(request)
        if _limited(client_ip(request), time.time()):
            raise HTTPException(429, "Too many pings.")
        await run_in_threadpool(record, body, client_country(request))

    return r


def admin_router(require_admin) -> APIRouter:
    r = APIRouter(prefix="/api/admin", tags=["admin"])

    @r.get("/usage", dependencies=[Depends(require_admin)], summary="Active installs, devices and downloads from the app and extension")
    async def get_usage(days: int = 30, country: str | None = None, source: Literal["app", "extension"] | None = None):
        country = (country or "").strip().upper()[:2] or None
        return await run_in_threadpool(report, days, country, source)

    @r.delete("/usage", dependencies=[Depends(require_admin)],
              summary="Delete all app and extension usage stats, or one install's (install=the ID it shows)")
    async def delete_usage(install: str | None = None):
        return {"deleted": await run_in_threadpool(clear, install)}

    return r
