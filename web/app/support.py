"""Support requests: the public /support page (and the app and extension) send a message here,
and the admin page's Support inbox lists them.

Name and email are optional. Spam protection, without captchas or third parties:
- a hidden "website" field that people never see but form-filling bots do (honeypot)
- a signed form token from GET /api/support/form; a message sent less than 3 seconds after the
  form opened, or with a token older than a day, is refused
- at most 3 messages in 10 minutes and 10 a day from one address (kept as a salted hash)
- messages with more than 3 links, or the same text twice in a day, are dropped
"""
from __future__ import annotations

import hashlib
import hmac
import re
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from . import store

KEEP_DAYS = 365
MIN_SECONDS = 3
CATEGORIES = {
    "problem": "A download doesn't work",
    "app": "Android app",
    "extension": "Browser extension or PC helper",
    "idea": "Idea or feature request",
    "copyright": "Copyright or takedown",
    "privacy": "Privacy or data request",
    "other": "Something else",
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS support (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts REAL NOT NULL,
  name TEXT,
  email TEXT,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  link TEXT,
  source TEXT,
  version TEXT,
  platform TEXT,
  country TEXT,
  who TEXT,
  digest TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  note TEXT,
  updated REAL
);
CREATE INDEX IF NOT EXISTS support_ts ON support(ts);
CREATE INDEX IF NOT EXISTS support_who ON support(who, ts);
"""

_ready = None


def _db():
    global _ready
    c = store._conn
    if c is None:
        return None
    if _ready is not c:
        c.executescript(_SCHEMA)
        c.execute("DELETE FROM support WHERE ts < ? AND status = 'done'", (time.time() - KEEP_DAYS * 86400,))
        c.commit()
        _ready = c
    return c


def _key() -> bytes:
    from .admin import _secret
    return hashlib.sha256(b"haul-support:" + _secret()).digest()


def _who(ip: str) -> str:
    return hmac.new(_key(), ip.encode(), hashlib.sha256).hexdigest()[:24]


def new_token(now: float | None = None) -> str:
    ts = str(int(time.time() if now is None else now))
    return ts + "." + hmac.new(_key(), ts.encode(), hashlib.sha256).hexdigest()[:20]


def token_age(token: str, now: float | None = None) -> float | None:
    """Seconds since the token was made, or None when it's not one of ours."""
    ts, _, sig = (token or "").partition(".")
    if not ts.isdigit() or not hmac.compare_digest(sig, hmac.new(_key(), ts.encode(), hashlib.sha256).hexdigest()[:20]):
        return None
    return (time.time() if now is None else now) - int(ts)


_LINK = re.compile(r"https?://|www\.", re.I)


def add(**row) -> int:
    with store._lock:
        c = _db()
        if c is None:
            raise HTTPException(503, "The server isn't ready. Try again in a minute.")
        row.setdefault("ts", time.time())
        cols = ", ".join(row)
        cur = c.execute(f"INSERT INTO support ({cols}) VALUES ({', '.join('?' for _ in row)})", tuple(row.values()))
        c.commit()
        return cur.lastrowid


def count_who(who: str, since: float) -> int:
    with store._lock:
        c = _db()
        return c.execute("SELECT COUNT(*) FROM support WHERE who = ? AND ts > ?", (who, since)).fetchone()[0] if c else 0


def seen_digest(digest: str, since: float) -> bool:
    with store._lock:
        c = _db()
        return bool(c and c.execute("SELECT 1 FROM support WHERE digest = ? AND ts > ?", (digest, since)).fetchone())


def counts() -> dict:
    with store._lock:
        c = _db()
        if c is None:
            return {}
        return {r[0]: r[1] for r in c.execute("SELECT status, COUNT(*) FROM support GROUP BY status").fetchall()}


def newest_new() -> dict | None:
    with store._lock:
        c = _db()
        if c is None:
            return None
        r = c.execute("SELECT MAX(id) AS id, COUNT(*) AS n FROM support WHERE status = 'new'").fetchone()
        return dict(r) if r and r["n"] else None


def listing(status: str | None = None, q: str | None = None, limit: int = 100, offset: int = 0) -> dict:
    where, args = "1=1", []
    if status and status != "all":
        where += " AND status = ?"
        args.append(status)
    if q:
        where += " AND (message LIKE ? OR name LIKE ? OR email LIKE ? OR link LIKE ?)"
        args += [f"%{q}%"] * 4
    with store._lock:
        c = _db()
        if c is None:
            return {"items": [], "total": 0, "counts": {}}
        items = [dict(r) for r in c.execute(
            f"SELECT id, ts, name, email, category, message, link, source, version, platform, country, status, note, updated "
            f"FROM support WHERE {where} ORDER BY ts DESC LIMIT ? OFFSET ?", (*args, limit, offset)).fetchall()]
        total = c.execute(f"SELECT COUNT(*) FROM support WHERE {where}", args).fetchone()[0]
    return {"items": items, "total": total, "counts": counts(), "categories": CATEGORIES}


def update(item_id: int, status: str | None, note: str | None) -> bool:
    with store._lock:
        c = _db()
        if c is None:
            return False
        sets, args = ["updated = ?"], [time.time()]
        if status:
            sets.append("status = ?"); args.append(status)
        if note is not None:
            sets.append("note = ?"); args.append(note)
        n = c.execute(f"UPDATE support SET {', '.join(sets)} WHERE id = ?", (*args, item_id)).rowcount
        c.commit()
    return n > 0


def delete(item_id: int | None = None, status: str | None = None) -> int:
    with store._lock:
        c = _db()
        if c is None:
            return 0
        if item_id is not None:
            n = c.execute("DELETE FROM support WHERE id = ?", (item_id,)).rowcount
        else:
            n = c.execute("DELETE FROM support WHERE status = ?", (status or "done",)).rowcount
        c.commit()
    return n


# API ---------------------------------------------------------------------------------------

class Message(BaseModel):
    name: str | None = Field(None, max_length=80)
    email: str | None = Field(None, max_length=200)
    category: Literal["problem", "app", "extension", "idea", "copyright", "privacy", "other"] = "other"
    message: str = Field(..., max_length=5000)
    link: str | None = Field(None, max_length=2000, description="The link that didn't work, if it's about a download")
    source: Literal["website", "app", "extension"] = "website"
    version: str | None = Field(None, max_length=40)
    platform: str | None = Field(None, max_length=60)
    token: str = Field("", max_length=60, description="From GET /api/support/form")
    website: str | None = Field(None, max_length=200, description="Leave empty (spam trap)")


class Update(BaseModel):
    status: Literal["new", "open", "done"] | None = None
    note: str | None = Field(None, max_length=2000)


_EMAIL = re.compile(r"^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$")


def make_public_router(client_ip, client_country, check_visitor) -> APIRouter:
    r = APIRouter(prefix="/api/support", tags=["server"])

    @r.get("/form", summary="A form token and the list of categories, for the support form")
    async def form():
        return {"token": new_token(), "categories": CATEGORIES}

    @r.post("", status_code=201, summary="Send a support request")
    async def send(body: Message, request: Request):
        check_visitor(request)
        now = time.time()
        if body.website:   # the hidden field: only bots fill it in. Pretend it worked.
            return {"ok": True}
        age = token_age(body.token, now)
        if age is None or age > 86400:
            raise HTTPException(400, "The form expired. Reload the page and send it again.")
        if age < MIN_SECONDS:
            raise HTTPException(400, "That was quick. Wait a moment and press Send again.")
        msg = body.message.strip()
        if len(msg) < 10:
            raise HTTPException(422, "Please write a little more so we can help.")
        if len(_LINK.findall(msg)) > 3 or _LINK.search(body.name or ""):
            raise HTTPException(422, "Too many links. Put the one that doesn't work in the Link box.")
        email = (body.email or "").strip() or None
        if email and not _EMAIL.match(email):
            raise HTTPException(422, "That email address doesn't look right. Leave it empty if you don't want a reply.")
        link = (body.link or "").strip() or None
        if link and not link.startswith(("http://", "https://")):
            raise HTTPException(422, "The link should start with https://")
        who = await run_in_threadpool(_who, client_ip(request))
        if count_who(who, now - 600) >= 3 or count_who(who, now - 86400) >= 10:
            raise HTTPException(429, "You've sent several messages already. We'll read them. Try again later if you need to.")
        digest = hashlib.sha256(" ".join(msg.lower().split()).encode()).hexdigest()[:24]
        if seen_digest(digest, now - 86400):
            return {"ok": True}
        item = add(ts=now, name=(body.name or "").strip() or None, email=email, category=body.category, message=msg, link=link,
                   source=body.source, version=body.version, platform=body.platform, country=client_country(request),
                   who=who, digest=digest)
        return {"ok": True, "id": item}

    return r


def admin_router(require_admin) -> APIRouter:
    r = APIRouter(prefix="/api/admin/support", tags=["admin"])

    @r.get("", dependencies=[Depends(require_admin)], summary="Support requests, newest first")
    async def get_support(status: str | None = "all", q: str | None = None, limit: int = 100, offset: int = 0):
        return await run_in_threadpool(listing, status, (q or "").strip()[:100] or None, max(1, min(limit, 500)), max(0, offset))

    @r.put("/{item_id}", dependencies=[Depends(require_admin)], summary="Mark a request new, open or done, or save a note")
    async def put_support(item_id: int, body: Update):
        if not update(item_id, body.status, body.note):
            raise HTTPException(404, "No such message.")
        return {"ok": True}

    @r.delete("/{item_id}", dependencies=[Depends(require_admin)], summary="Delete one request")
    async def delete_one(item_id: int):
        if not delete(item_id):
            raise HTTPException(404, "No such message.")
        return {"ok": True}

    @r.delete("", dependencies=[Depends(require_admin)], summary="Delete every request marked done")
    async def delete_done():
        return {"ok": True, "deleted": delete(status="done")}

    return r
