from app import config, reports
from tests.test_api import URL, client, wait_done  # noqa: F401  (fixture)


def _admin(client, monkeypatch):
    monkeypatch.setattr(config, "ADMIN_PASSWORD", "pw")
    return {"X-Admin-Token": client.post("/api/admin/login", json={"password": "pw"}).json()["token"]}


def test_reports_grouped_by_site(client, monkeypatch):
    reports.clear()
    for i in range(3):
        r = client.post("/api/reports", json={
            "source": "extension", "version": "2.2.0", "helper": "0.7.0", "ytdlp": "2026.10.26", "browser": "chrome",
            "url": f"https://youtu.be/abcdefghij{i}", "mode": "video",
            "options": {"quality": "1080", "container": "mkv", "nested": {"x": 1}},
            "error": f"ERROR: [youtube] abcdefghij{i}: Sign in to confirm you're not a bot"},
            headers={"X-Forwarded-For": f"9.9.9.{i}"})
        assert r.status_code == 204, r.text
    assert client.post("/api/reports", json={"source": "app", "url": "https://vimeo.com/1", "error": "x"}).status_code == 204
    assert client.post("/api/reports", json={"source": "app", "url": "ftp://x", "error": "x"}).status_code == 422
    assert client.post("/api/reports", json={"source": "hacker", "url": "https://x.com", "error": "x"}).status_code == 422

    h = _admin(client, monkeypatch)
    client.cookies.clear()          # signed out: no cookie, no token
    assert client.get("/api/admin/reports").status_code == 401
    s = client.get("/api/admin/reports?days=7", headers=h).json()
    assert s["total"] == 4
    yt = s["sites"][0]
    assert yt["site"] == "youtube.com" and yt["n"] == 3
    # The video ID is dropped, so the three errors group as one.
    assert yt["top_error"] == "Sign in to confirm you're not a bot"
    assert s["errors"][0]["n"] == 3
    assert s["recent"][-1]["options"] == {"quality": "1080", "container": "mkv"} or s["recent"][0]["source"] == "app"
    assert client.get("/api/admin/reports?site=vimeo.com", headers=h).json()["total"] == 1
    assert client.get("/api/admin/overview", headers=h).json()["reports_today"] == 4
    assert client.delete("/api/admin/reports?site=vimeo.com", headers=h).json()["deleted"] == 1
    assert client.delete("/api/admin/reports", headers=h).json()["deleted"] == 3


def test_report_rate_limit(client, monkeypatch):
    reports.clear()
    monkeypatch.setattr(reports, "RATE_PER_HOUR", 2)
    body = {"source": "app", "url": "https://vimeo.com/1", "error": "x"}
    assert client.post("/api/reports", json=body).status_code == 204
    assert client.post("/api/reports", json=body).status_code == 204
    assert client.post("/api/reports", json=body).status_code == 429


def test_site_names():
    assert reports.site_of("https://m.youtube.com/watch?v=x") == "youtube.com"
    assert reports.site_of("https://youtu.be/x") == "youtube.com"
    assert reports.site_of("https://www.instagram.com/p/x") == "instagram.com"
    assert reports.site_of("https://x.com/a/status/1") == "twitter.com"


def test_spike_alert(client):
    reports.clear()
    for i in range(3):
        reports.add(source="app", site="tiktok.com", url="https://tiktok.com/x", error="e", ip=f"1.1.1.{i}")
    texts = [a["text"] for a in main_alerts()]
    assert any("tiktok.com: 3 people" in t for t in texts)
    reports.clear()


def main_alerts():
    from app import upkeep
    return upkeep.alerts()


def test_job_sponsorblock_and_chapters(client):
    j = client.post("/api/jobs", json={"url": URL, "sponsorblock": "remove", "split_chapters": True}).json()
    wait_done(client, j["id"])
    o = client.calls["options"]
    assert o.sponsorblock == "remove"
    assert "no sponsors" in j["label"]
    # The fake video has no chapters, so nothing is split.
    assert o.split_chapters is False
    assert client.post("/api/jobs", json={"url": URL, "sponsorblock": "nope"}).status_code == 422
