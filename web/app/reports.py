"""Failure reports: when a download fails in the Android app or the browser extension, the app
sends the link, the error and its versions here, either on its own (when the person turned on
automatic reports) or when the person taps "Send report" on the failed download, optionally with
a note and an email address for a reply. The admin page's Failures view groups them by site, so
a site that broke shows up before people complain, and lists reports people sent by hand first.

Reports are kept for REPORT_DAYS. Each address can send at most RATE_PER_HOUR.
"""
from __future__ import annotations

import json
import re
import time
from typing import Literal
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from . import store

REPORT_DAYS = 30
MANUAL_DAYS = 90
RATE_PER_HOUR = 30

_SCHEMA = """
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts REAL NOT NULL,
  source TEXT NOT NULL,
  version TEXT,
  helper TEXT,
  ytdlp TEXT,
  platform TEXT,
  site TEXT,
  url TEXT,
  mode TEXT,
  options TEXT,
  error TEXT,
  ip TEXT,
  country TEXT
);
CREATE INDEX IF NOT EXISTS reports_ts ON reports(ts);
CREATE INDEX IF NOT EXISTS reports_site ON reports(site, ts);
"""
# Added later; old databases get them with ALTER TABLE.
_EXTRA = {"note": "TEXT", "email": "TEXT", "log": "TEXT", "manual": "INTEGER NOT NULL DEFAULT 0", "status": "TEXT NOT NULL DEFAULT 'new'"}

_ready = None  # the connection the table was made on


def _db():
    global _ready
    c = store._conn
    if c is None:
        return None
    if _ready is not c:
        c.executescript(_SCHEMA)
        have = {r[1] for r in c.execute("PRAGMA table_info(reports)")}
        for col, kind in _EXTRA.items():
            if col not in have:
                c.execute(f"ALTER TABLE reports ADD COLUMN {col} {kind}")
        # Reports people sent by hand are kept longer than automatic ones.
        c.execute("DELETE FROM reports WHERE ts < ? AND (manual = 0 OR ts < ?)",
                  (time.time() - REPORT_DAYS * 86400, time.time() - MANUAL_DAYS * 86400))
        c.commit()
        _ready = c
    return c


# Site names: hosts without www/m, with the usual short and mobile hosts folded in.
_ALIASES = {"youtu.be": "youtube.com", "youtube-nocookie.com": "youtube.com", "music.youtube.com": "youtube.com",
            "fb.watch": "facebook.com", "fb.com": "facebook.com", "x.com": "twitter.com", "vm.tiktok.com": "tiktok.com",
            "instagr.am": "instagram.com", "redd.it": "reddit.com", "v.redd.it": "reddit.com"}


def site_of(url: str) -> str:
    try:
        host = (urlparse(url).hostname or "").lower()
    except ValueError:
        return "?"
    host = re.sub(r"^(www|m|mobile|web)\.", "", host)
    return _ALIASES.get(host, host) or "?"


def add(**row) -> None:
    with store._lock:
        c = _db()
        if c is None:
            return
        row.setdefault("ts", time.time())
        cols = ", ".join(row)
        c.execute(f"INSERT INTO reports ({cols}) VALUES ({', '.join('?' for _ in row)})", tuple(row.values()))
        c.commit()


def count_ip(ip: str, since: float) -> int:
    with store._lock:
        c = _db()
        if c is None or not ip:
            return 0
        return c.execute("SELECT COUNT(*) FROM reports WHERE ip = ? AND ts > ?", (ip, since)).fetchone()[0]


def count_since(since: float) -> int:
    with store._lock:
        c = _db()
        return c.execute("SELECT COUNT(*) FROM reports WHERE ts > ?", (since,)).fetchone()[0] if c else 0


def count_new_manual() -> int:
    with store._lock:
        c = _db()
        return c.execute("SELECT COUNT(*) FROM reports WHERE manual = 1 AND status = 'new'").fetchone()[0] if c else 0


def set_status(report_id: int, status: str) -> bool:
    with store._lock:
        c = _db()
        if c is None:
            return False
        n = c.execute("UPDATE reports SET status = ? WHERE id = ?", (status, report_id)).rowcount
        c.commit()
    return n > 0


def summary(days: int = 7, site: str | None = None, manual: bool = False) -> dict:
    """Failing sites (with how many people hit it and the commonest error), errors, and recent reports."""
    since = time.time() - days * 86400
    with store._lock:
        c = _db()
        if c is None:
            return {"days": days, "sites": [], "sources": [], "recent": [], "total": 0}
        where, args = "ts > ?", [since]
        if site:
            where += " AND site = ?"
            args.append(site)
        if manual:
            where += " AND manual = 1"
        sites = [dict(r) for r in c.execute(
            "SELECT site, COUNT(*) AS n, COUNT(DISTINCT ip) AS people, MAX(ts) AS last, "
            "SUM(ts > ?) AS today, GROUP_CONCAT(DISTINCT source) AS sources "
            f"FROM reports WHERE {where} GROUP BY site ORDER BY n DESC LIMIT 50", (time.time() - 86400, *args)).fetchall()]
        for s in sites:
            top = c.execute("SELECT error, COUNT(*) AS n FROM reports WHERE site = ? AND ts > ? GROUP BY error "
                            "ORDER BY n DESC LIMIT 1", (s["site"], since)).fetchone()
            s["top_error"] = top["error"] if top else ""
        # Server downloads that failed, from the request log, for the same sites.
        server = {r["site"]: r["n"] for r in c.execute(
            "SELECT LOWER(COALESCE(site, '?')) AS site, COUNT(*) AS n FROM requests WHERE ts > ? AND status = 'error' "
            "GROUP BY LOWER(site)", (since,)).fetchall()}
        for s in sites:
            name = s["site"].split(".")[0]
            s["server_failed"] = server.get(name, 0)
        sources = [dict(r) for r in c.execute(
            f"SELECT source, COUNT(*) AS n FROM reports WHERE {where} GROUP BY source ORDER BY n DESC", args).fetchall()]
        errors = [dict(r) for r in c.execute(
            f"SELECT error, COUNT(*) AS n, COUNT(DISTINCT site) AS sites FROM reports WHERE {where} "
            "GROUP BY error ORDER BY n DESC LIMIT 10", args).fetchall()]
        recent = [dict(r) for r in c.execute(
            f"SELECT id, ts, source, version, helper, ytdlp, platform, site, url, mode, options, error, country, "
            f"note, email, log, manual, status FROM reports WHERE {where} ORDER BY ts DESC LIMIT 100", args).fetchall()]
        total = c.execute(f"SELECT COUNT(*) FROM reports WHERE {where}", args).fetchone()[0]
        sent = c.execute(f"SELECT COUNT(*), SUM(status = 'new') FROM reports WHERE {where} AND manual = 1", args).fetchone()
    for r in recent:
        try:
            r["options"] = json.loads(r["options"] or "{}")
        except ValueError:
            r["options"] = {}
    return {"days": days, "site": site, "manual": manual, "sites": sites, "sources": sources, "errors": errors, "recent": recent,
            "total": total, "sent_by_people": sent[0] or 0, "sent_new": sent[1] or 0}


def spikes(hours: int = 6, min_people: int = 3) -> list[dict]:
    """Sites that several different people reported in the last hours (for alerts)."""
    with store._lock:
        c = _db()
        if c is None:
            return []
        return [dict(r) for r in c.execute(
            "SELECT site, COUNT(*) AS n, COUNT(DISTINCT ip) AS people FROM reports WHERE ts > ? "
            "GROUP BY site HAVING people >= ? ORDER BY n DESC LIMIT 5", (time.time() - hours * 3600, min_people)).fetchall()]


def clear(site: str | None = None) -> int:
    with store._lock:
        c = _db()
        if c is None:
            return 0
        n = c.execute("DELETE FROM reports" + (" WHERE site = ?" if site else ""), (site,) if site else ()).rowcount
        c.commit()
    return n


# API ---------------------------------------------------------------------------------------

class Report(BaseModel):
    source: Literal["app", "extension", "helper", "website"]
    version: str | None = Field(None, max_length=40, description="The app's or extension's version")
    helper: str | None = Field(None, max_length=40, description="The PC helper's version (extension only)")
    ytdlp: str | None = Field(None, max_length=40, description="The yt-dlp version that failed")
    platform: str | None = Field(None, max_length=60, description="Browser, or Android version and phone model")
    browser: str | None = Field(None, max_length=60, description="Same as platform (the extension sends this)")
    url: str = Field(..., max_length=2000)
    mode: Literal["video", "audio"] | None = None
    options: dict = Field(default_factory=dict, description="The download's settings, like quality or clip")
    error: str = Field(..., max_length=2000)
    manual: bool = Field(False, description="The person tapped Send report (instead of an automatic report)")
    note: str | None = Field(None, max_length=1000, description="What the person wrote about it")
    email: str | None = Field(None, max_length=200, description="Where to reply, if the person wants an answer")
    log: str | None = Field(None, max_length=8000, description="The end of the error log (sent with Send report)")


def clean_error(e: str) -> str:
    """One line, without the video ID yt-dlp puts in front, so the same problem groups together."""
    e = " ".join(e.split())
    e = re.sub(r"^ERROR:\s*", "", e)
    e = re.sub(r"^\[[^\]]+\]\s*", "", e)
    e = re.sub(r"^[A-Za-z0-9_-]{6,20}:\s+", "", e)  # the video ID
    return e[:300]


def make_public_router(client_ip, client_country, check_visitor) -> APIRouter:
    r = APIRouter(prefix="/api", tags=["server"])

    @r.post("/reports", status_code=204, summary="Report a failed download (opt-in, from the app and extension)")
    async def report(body: Report, request: Request):
        check_visitor(request)
        if not body.url.startswith(("http://", "https://")):
            raise HTTPException(422, "Not a web link.")
        ip = client_ip(request)
        if count_ip(ip, time.time() - 3600) >= RATE_PER_HOUR:
            raise HTTPException(429, "Too many reports. Thanks, that's plenty for now.")
        opts = {k: v for k, v in list(body.options.items())[:15] if isinstance(v, (str, int, float, bool)) or v is None}
        email = (body.email or "").strip() or None
        if email and not re.match(r"^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$", email):
            raise HTTPException(422, "That email address doesn't look right. Leave it empty if you don't want a reply.")
        add(source=body.source, version=body.version, helper=body.helper, ytdlp=body.ytdlp,
            platform=body.platform or body.browser, site=site_of(body.url), url=body.url, mode=body.mode,
            options=json.dumps(opts)[:1000], error=clean_error(body.error), ip=ip, country=client_country(request),
            manual=int(body.manual), note=(body.note or "").strip() or None, email=email,
            log=((body.log or "").strip()[-8000:] or None) if body.manual else None,
            status="new" if body.manual else "seen")

    return r


def admin_router(require_admin) -> APIRouter:
    r = APIRouter(prefix="/api/admin", tags=["admin"])

    @r.get("/reports", dependencies=[Depends(require_admin)], summary="Failure reports grouped by site")
    async def get_reports(days: int = 7, site: str | None = None, manual: bool = False):
        return summary(max(1, min(days, MANUAL_DAYS)), site or None, manual)

    @r.put("/reports/{report_id}", dependencies=[Depends(require_admin)], summary="Mark a report new or done")
    async def put_report(report_id: int, status: Literal["new", "done"]):
        if not set_status(report_id, status):
            raise HTTPException(404, "No such report.")
        return {"ok": True}

    @r.delete("/reports", dependencies=[Depends(require_admin)], summary="Clear failure reports (all, or one site's)")
    async def delete_reports(site: str | None = None):
        return {"ok": True, "deleted": clear(site or None)}

    return r
