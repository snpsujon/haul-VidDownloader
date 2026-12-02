"""Website visit stats for the admin Stats page, kept without cookies or IP addresses.

Each page view is sent by site.js. The server stores the page, where the visitor came from
(the referring site, not the full address), their country, device type, operating system,
browser and language. To count unique visitors it keeps a hash of the IP address and user
agent mixed with a random value that changes every day and is then thrown away, so a visitor
can't be followed from one day to the next, and the stored hash can't be turned back into an
address. A "visit" is a run of page views with less than 30 minutes between them.
"""
from __future__ import annotations

import hashlib
import re
import secrets
import time
from urllib.parse import parse_qs, urlparse

from . import config, store

VISIT_GAP = 30 * 60
MAX_VIEWS_PER_DAY = 500   # per visitor; more than that is a script, not a person

SCHEMA = """
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts REAL NOT NULL,
  day TEXT NOT NULL,
  visitor TEXT NOT NULL,
  new_visit INTEGER NOT NULL DEFAULT 0,
  path TEXT,
  referrer TEXT,
  country TEXT,
  device TEXT,
  os TEXT,
  browser TEXT,
  lang TEXT
);
CREATE INDEX IF NOT EXISTS visits_ts ON visits(ts);
CREATE INDEX IF NOT EXISTS visits_visitor ON visits(visitor, ts);
CREATE TABLE IF NOT EXISTS visit_salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL);
"""

_views_today: dict[str, int] = {}
_views_day = ""


def init(conn) -> None:
    conn.executescript(SCHEMA)
    conn.execute("DELETE FROM visits WHERE ts < ?", (time.time() - config.VISIT_DAYS * 86400,))
    conn.execute("DELETE FROM visit_salts WHERE day < ?", (_day(time.time() - 86400),))


def _day(ts: float) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(ts))


# Reading the user agent --------------------------------------------------------------------

BOT = re.compile(r"bot|crawl|spider|slurp|archiver|preview|fetch|monitor|lighthouse|pagespeed|headless|phantom|"
                 r"selenium|puppeteer|playwright|python|curl|wget|httpclient|okhttp|go-http|java/|axios|node-fetch|"
                 r"facebookexternalhit|embedly|whatsapp|telegram|discord|skype|scan", re.I)

_BROWSERS = [
    ("Edge", r"Edg(e|A|iOS)?/"), ("Opera", r"OPR/|Opera|OPiOS/"), ("Samsung Internet", r"SamsungBrowser/"),
    ("Yandex", r"YaBrowser/"), ("UC Browser", r"UCBrowser/"), ("Vivaldi", r"Vivaldi/"), ("Brave", r"Brave/"),
    ("Firefox", r"Firefox/|FxiOS/"), ("Chrome", r"Chrome/|CriOS/"), ("Safari", r"Safari/"),
]
_BROWSERS = [(n, re.compile(p)) for n, p in _BROWSERS]


def parse_ua(ua: str, platform: str | None = None, mobile_hint: str | None = None, touch: bool = False) -> dict:
    """Device type, operating system and browser from a user agent and Chrome's client hints."""
    ua = ua or ""
    if re.search(r"Windows", ua):
        os_ = "Windows"
    elif re.search(r"iPad", ua):
        os_ = "iPadOS"
    elif re.search(r"iPhone|iPod", ua):
        os_ = "iOS"
    elif re.search(r"Android", ua):
        os_ = "Android"
    elif re.search(r"CrOS", ua):
        os_ = "ChromeOS"
    elif re.search(r"Mac OS X|Macintosh", ua):
        os_ = "iPadOS" if touch else "macOS"   # iPads ask for the desktop site and look like a Mac
    elif re.search(r"Linux|X11", ua):
        os_ = "Linux"
    else:
        os_ = "Other"
    p = (platform or "").strip('" ')
    if p in ("Windows", "Android", "Linux", "macOS", "Chrome OS", "ChromeOS", "iOS") and os_ in ("Other", "Linux"):
        os_ = "ChromeOS" if p == "Chrome OS" else p
    browser = next((n for n, rx in _BROWSERS if rx.search(ua)), "Other")
    if browser == "Safari" and os_ in ("Android", "Linux", "Windows"):
        browser = "Other"
    if os_ == "iPadOS" or re.search(r"Tablet|Nexus (7|9|10)|SM-T|Kindle|Silk", ua) or (os_ == "Android" and "Mobile" not in ua):
        device = "Tablet"
    elif os_ in ("iOS",) or re.search(r"Mobi|Phone", ua) or mobile_hint == "?1":
        device = "Phone"
    else:
        device = "Desktop"
    return {"device": device, "os": os_, "browser": browser}


def is_bot(ua: str) -> bool:
    return not ua or len(ua) < 20 or bool(BOT.search(ua))


def referrer_host(ref: str | None, page_url: str | None, own_host: str | None) -> str:
    """Where a visitor came from: a utm_source/ref tag on the page's link, else the referring
    site's host name. "" means typed in, a bookmark, or an app that doesn't say."""
    if page_url:
        q = parse_qs(urlparse(page_url).query)
        tag = (q.get("utm_source") or q.get("ref") or q.get("source") or [""])[0].strip().lower()
        if tag:
            return tag[:60]
    if not ref:
        return ""
    try:
        host = (urlparse(ref).hostname or "").lower()
    except ValueError:
        return ""
    if host.startswith("www."):
        host = host[4:]
    own = (own_host or "").lower().split(":")[0]
    if own.startswith("www."):
        own = own[4:]
    if not host or host == own:
        return ""
    # android-app://com.google.android.gm and similar
    if ref.startswith("android-app://"):
        host = ref.split("//", 1)[1].split("/", 1)[0]
    return host[:80]


def clean_path(path: str | None) -> str:
    p = (path or "/").split("?", 1)[0].split("#", 1)[0] or "/"
    if not p.startswith("/"):
        p = "/" + p
    if p.endswith(".html"):
        p = p[:-5]
    if p == "/index":
        p = "/"
    return p[:200]


# Recording ---------------------------------------------------------------------------------

def _salt(conn, day: str) -> str:
    row = conn.execute("SELECT salt FROM visit_salts WHERE day = ?", (day,)).fetchone()
    if row:
        return row[0]
    salt = secrets.token_hex(16)
    conn.execute("INSERT OR IGNORE INTO visit_salts (day, salt) VALUES (?, ?)", (day, salt))
    conn.execute("DELETE FROM visit_salts WHERE day < ?", (_day(time.time() - 86400),))
    return conn.execute("SELECT salt FROM visit_salts WHERE day = ?", (day,)).fetchone()[0]


def record(ip: str, ua: str, path: str | None, ref: str | None, page_url: str | None, own_host: str | None,
           country: str | None, lang: str | None = None, platform: str | None = None,
           mobile_hint: str | None = None, touch: bool = False) -> bool:
    """Stores one page view. Returns False when it was skipped (bot, too many, stats off)."""
    global _views_day
    conn = store._conn
    if conn is None or not config.VISIT_STATS or is_bot(ua):
        return False
    now = time.time()
    day = _day(now)
    info = parse_ua(ua, platform, mobile_hint, touch)
    lang = (lang or "").split(",")[0].split(";")[0].strip().split("-")[0].lower()[:8] or None
    with store._lock:
        visitor = hashlib.sha256(f"{_salt(conn, day)}|{ip}|{ua}".encode()).hexdigest()[:20]
        if _views_day != day:
            _views_today.clear()
            _views_day = day
        n = _views_today.get(visitor, 0)
        if n >= MAX_VIEWS_PER_DAY:
            return False
        _views_today[visitor] = n + 1
        recent = conn.execute("SELECT 1 FROM visits WHERE visitor = ? AND ts > ? LIMIT 1", (visitor, now - VISIT_GAP)).fetchone()
        conn.execute("INSERT INTO visits (ts, day, visitor, new_visit, path, referrer, country, device, os, browser, lang) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (now, day, visitor, 0 if recent else 1, clean_path(path), referrer_host(ref, page_url, own_host),
                      country, info["device"], info["os"], info["browser"], lang))
        conn.commit()
    return True


# Reports -----------------------------------------------------------------------------------

def _range(days: int) -> tuple[float, float, float]:
    """Start of the range (local midnight days-1 days ago), its end (now) and the start of the
    period just before it, of the same length, for the change arrows."""
    start = store._since(days)
    now = time.time()
    return start, now, start - (now - start)


def _where(country: str | None) -> tuple[str, list]:
    if country == "??":
        return " AND (country IS NULL OR country = '')", []
    if country:
        return " AND country = ?", [country]
    return "", []


def _totals(c, a: float, b: float, cw: str, ca: list) -> dict:
    row = c("SELECT COUNT(*) AS views, COALESCE(SUM(new_visit), 0) AS visits FROM visits WHERE ts >= ? AND ts < ?" + cw,
            (a, b, *ca)).fetchone()
    people = c("SELECT COALESCE(SUM(v), 0) FROM (SELECT COUNT(DISTINCT visitor) AS v FROM visits WHERE ts >= ? AND ts < ?" + cw +
               " GROUP BY day)", (a, b, *ca)).fetchone()[0]
    return {"visitors": people, "views": row["views"], "visits": row["visits"]}


def _breakdown(c, col: str, start: float, cw: str, ca: list, limit: int = 15, where: str = "") -> list[dict]:
    """Visitors (unique per day, added up) and page views for each value of col, busiest first."""
    rows = c(f"SELECT k, SUM(v) AS visitors, SUM(n) AS views FROM ("
             f"SELECT COALESCE({col}, '') AS k, day, COUNT(DISTINCT visitor) AS v, COUNT(*) AS n "
             f"FROM visits WHERE ts >= ?{cw}{where} GROUP BY k, day) GROUP BY k ORDER BY visitors DESC, views DESC LIMIT ?",
             (start, *ca, limit)).fetchall()
    return [{"key": r["k"], "visitors": r["visitors"], "views": r["views"]} for r in rows]


def report(days: int = 30, country: str | None = None) -> dict:
    """Everything about website visits on the Stats page."""
    conn = store._conn
    if conn is None:
        return {}
    start, now, prev = _range(days)
    cw, ca = _where(country)
    with store._lock:
        c = conn.execute
        totals = _totals(c, start, now + 1, cw, ca)
        before = _totals(c, prev, start, cw, ca)
        online = c("SELECT COUNT(DISTINCT visitor) FROM visits WHERE ts > ?" + cw, (now - 300, *ca)).fetchone()[0]
        if days == 1:
            rows = c("SELECT CAST(strftime('%H', ts, 'unixepoch', 'localtime') AS INTEGER) AS k, COUNT(*) AS views, "
                     "COUNT(DISTINCT visitor) AS visitors, SUM(new_visit) AS visits FROM visits WHERE ts >= ?" + cw + " GROUP BY k",
                     (start, *ca)).fetchall()
            got = {r["k"]: dict(r) for r in rows}
            series = [{"label": f"{h:02d}:00", **{k: (got.get(h) or {}).get(k) or 0 for k in ("views", "visitors", "visits")}}
                      for h in range(24)]
        else:
            rows = c("SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors, SUM(new_visit) AS visits "
                     "FROM visits WHERE ts >= ?" + cw + " GROUP BY day", (start, *ca)).fetchall()
            got = {r["day"]: dict(r) for r in rows}
            series = []
            for i in range(days):
                d = time.strftime("%Y-%m-%d", time.localtime(start + i * 86400 + 3600))
                series.append({"label": d, **{k: (got.get(d) or {}).get(k) or 0 for k in ("views", "visitors", "visits")}})
        hours = [0] * 24
        for r in c("SELECT CAST(strftime('%H', ts, 'unixepoch', 'localtime') AS INTEGER) AS h, COUNT(*) AS n FROM visits "
                   "WHERE ts >= ?" + cw + " GROUP BY h", (start, *ca)).fetchall():
            hours[r["h"]] = r["n"]
        out = {
            "totals": totals, "before": before, "online": online, "series": series, "hours": hours,
            "countries": _breakdown(c, "country", start, "", [], 250) if not country else [],
            "pages": _breakdown(c, "path", start, cw, ca),
            "entry": _breakdown(c, "path", start, cw, ca, 10, " AND new_visit = 1"),
            "referrers": _breakdown(c, "referrer", start, cw, ca),
            "devices": _breakdown(c, "device", start, cw, ca),
            "os": _breakdown(c, "os", start, cw, ca),
            "browsers": _breakdown(c, "browser", start, cw, ca),
            "langs": _breakdown(c, "lang", start, cw, ca, 12),
        }
    return out


def clear() -> int:
    conn = store._conn
    if conn is None:
        return 0
    with store._lock:
        n = conn.execute("DELETE FROM visits").rowcount
        conn.commit()
    _views_today.clear()
    return n
