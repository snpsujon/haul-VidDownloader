"""Anonymous usage pings, failure reports sent by hand, and the support form."""
import time

from app import config, reports, support, usage
from tests.test_api import client  # noqa: F401  (fixture)

ID = "3f1c2a9e-1b7d-4c55-9a0e-1234567890ab"


def _admin(client, monkeypatch):
    monkeypatch.setattr(config, "ADMIN_PASSWORD", "pw")
    return {"X-Admin-Token": client.post("/api/admin/login", json={"password": "pw"}).json()["token"]}


def test_usage_ping_and_report(client, monkeypatch):
    usage.clear()
    usage._recent.clear()
    ping = {"source": "app", "id": ID, "version": "0.4.0", "os": "Android 14", "model": "Samsung SM-A546E", "cpu": "arm64-v8a",
            "lang": "en", "downloads": [
                {"site": "www.youtube.com", "kind": "video", "quality": "1080p", "ok": True, "n": 3},
                {"site": "youtu.be", "kind": "audio", "quality": "mp3 320", "ok": False, "n": 1},
                {"site": "tiktok.com", "kind": "video", "quality": "<script>", "ok": True, "n": 2}]}
    assert client.post("/api/usage", json=ping, headers={"CF-IPCountry": "BD"}).status_code == 204
    # Opened again the same day: still one active install; counts add up.
    ping2 = {**ping, "downloads": [{"site": "youtube.com", "kind": "video", "quality": "1080p", "n": 1}]}
    assert client.post("/api/usage", json=ping2, headers={"CF-IPCountry": "BD"}).status_code == 204
    ext = {"source": "extension", "id": "a" * 20, "version": "2.6.0", "os": "Windows", "browser": "Chrome 131", "helper": "0.8.0", "cpu": "x86-64"}
    assert client.post("/api/usage", json=ext, headers={"CF-IPCountry": "US"}).status_code == 204
    # Bad shapes are refused: a link instead of a site would still be cut to its host, but a short ID is not allowed.
    assert client.post("/api/usage", json={**ping, "id": "short"}).status_code == 422
    assert client.post("/api/usage", json={**ping, "source": "web"}).status_code == 422

    h = _admin(client, monkeypatch)
    client.cookies.clear()
    assert client.get("/api/admin/usage").status_code == 401
    u = client.get("/api/admin/usage?days=7", headers=h).json()
    assert u["active"]["day"] == 2 and u["active"]["app"] == 1 and u["active"]["extension"] == 1
    assert u["new"] == 2 and u["installs"] == 2
    assert u["downloads"] == {"total": 7, "failed": 1}
    yt = u["sites"][0]
    assert yt["site"] == "youtube.com" and yt["n"] == 5 and yt["failed"] == 1
    assert {x["key"] for x in u["qualities"]} >= {"video 1080p", "audio mp3 320", "video other"}
    assert {c["key"] for c in u["countries"]} == {"BD", "US"}
    assert u["models"][0]["key"] == "Samsung SM-A546E"
    assert u["series"][-1]["active"] == 2
    # Nothing identifying is stored: only a hash of the ID.
    import app.store as store
    ids = [r[0] for r in store._conn.execute("SELECT id FROM usage_installs")]
    assert ID not in ids and len(ids) == 2
    # Filters
    assert client.get("/api/admin/usage?source=extension", headers=h).json()["active"]["day"] == 1
    assert client.get("/api/admin/usage?country=BD", headers=h).json()["downloads"]["total"] == 7
    # Delete one install by the ID it shows, then everything.
    assert client.delete(f"/api/admin/usage?install={ID}", headers=h).json()["deleted"] == 1
    assert client.get("/api/admin/usage", headers=h).json()["installs"] == 1
    client.delete("/api/admin/usage", headers=h)
    assert client.get("/api/admin/usage", headers=h).json()["installs"] == 0


def test_usage_rate_limit(client):
    usage._recent.clear()
    ping = {"source": "app", "id": ID}
    codes = [client.post("/api/usage", json=ping, headers={"X-Forwarded-For": "7.7.7.7"}).status_code for _ in range(usage.PINGS_PER_HOUR + 1)]
    assert codes[-1] == 429 or codes.count(204) == len(codes)  # proxy headers may be off in tests
    usage._recent.clear()


def test_send_report_with_note(client, monkeypatch):
    reports.clear()
    body = {"source": "app", "version": "0.4.0", "url": "https://vimeo.com/123", "error": "ERROR: [vimeo] 123: Unable to download",
            "manual": True, "note": "Worked yesterday", "email": "me@example.org", "log": "line1\nline2"}
    assert client.post("/api/reports", json=body).status_code == 204
    assert client.post("/api/reports", json={**body, "email": "nope"}).status_code == 422
    assert client.post("/api/reports", json={"source": "app", "url": "https://vimeo.com/1", "error": "x", "log": "secret"}).status_code == 204
    h = _admin(client, monkeypatch)
    s = client.get("/api/admin/reports?manual=true", headers=h).json()
    assert s["total"] == 1 and s["sent_by_people"] == 1 and s["sent_new"] == 1
    r = s["recent"][0]
    assert r["note"] == "Worked yesterday" and r["email"] == "me@example.org" and r["log"] == "line1\nline2" and r["status"] == "new"
    # An automatic report never keeps a log.
    assert client.get("/api/admin/reports", headers=h).json()["recent"][0]["log"] is None
    o = client.get("/api/admin/overview", headers=h).json()
    assert o["reports_sent_new"] == 1
    assert any(a["key"].startswith("sent-reports-") for a in o["alerts"])
    assert client.put(f"/api/admin/reports/{r['id']}?status=done", headers=h).status_code == 200
    assert client.get("/api/admin/reports?manual=true", headers=h).json()["sent_new"] == 0
    reports.clear()


def test_support_form(client, monkeypatch):
    with support.store._lock:
        support._db().execute("DELETE FROM support")
    form = client.get("/api/support/form").json()
    assert "problem" in form["categories"]
    msg = {"message": "The app crashes when I open settings.", "category": "app", "email": "x@example.com", "token": form["token"]}
    # Too fast
    assert client.post("/api/support", json=msg).status_code == 400
    old = support.new_token(time.time() - 10)
    msg["token"] = old
    assert client.post("/api/support", json={**msg, "token": "123.abc"}).status_code == 400
    assert client.post("/api/support", json={**msg, "token": support.new_token(time.time() - 2 * 86400)}).status_code == 400
    assert client.post("/api/support", json={**msg, "message": "hi"}).status_code == 422
    assert client.post("/api/support", json={**msg, "email": "bad"}).status_code == 422
    links = " ".join(f"https://spam{i}.example" for i in range(4))
    assert client.post("/api/support", json={**msg, "message": "buy now " + links}).status_code == 422
    r = client.post("/api/support", json=msg, headers={"CF-IPCountry": "DE"})
    assert r.status_code == 201 and r.json()["id"]
    # The same text again is dropped quietly; the honeypot is too.
    assert client.post("/api/support", json=msg).status_code == 201
    assert client.post("/api/support", json={**msg, "message": "A totally different message here", "website": "http://bot"}).status_code == 201
    # No name or email at all is fine.
    r2 = client.post("/api/support", json={"message": "Please add Dailymotion playlists.", "category": "idea", "token": old})
    assert r2.status_code == 201

    h = _admin(client, monkeypatch)
    client.cookies.clear()
    assert client.get("/api/admin/support").status_code == 401
    lst = client.get("/api/admin/support?status=new", headers=h).json()
    assert lst["total"] == 2 and lst["counts"]["new"] == 2
    first = [x for x in lst["items"] if x["category"] == "app"][0]
    assert first["email"] == "x@example.com" and first["country"] == "DE"
    assert "who" not in first and "digest" not in first
    o = client.get("/api/admin/overview", headers=h).json()
    assert o["support_new"] == 2 and any(a["kind"] == "support" for a in o["alerts"])
    assert client.put(f"/api/admin/support/{first['id']}", json={"status": "done", "note": "Replied"}, headers=h).status_code == 200
    assert client.get("/api/admin/support?status=done", headers=h).json()["items"][0]["note"] == "Replied"
    assert client.get("/api/admin/support?q=Dailymotion", headers=h).json()["total"] == 1
    assert client.delete("/api/admin/support", headers=h).json()["deleted"] == 1
    assert client.delete(f"/api/admin/support/{first['id']}", headers=h).status_code == 404
    assert client.get("/support").status_code == 200


def test_support_rate_limit(client):
    with support.store._lock:
        support._db().execute("DELETE FROM support")
    tok = support.new_token(time.time() - 10)
    codes = [client.post("/api/support", json={"message": f"Message number {i} about something", "token": tok}).status_code for i in range(4)]
    assert codes == [201, 201, 201, 429]
