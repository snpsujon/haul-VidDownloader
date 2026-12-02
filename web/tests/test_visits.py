import pytest
from fastapi.testclient import TestClient

from app import config, geo, main, store, visits

CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
SAMSUNG = "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36"
EDGE_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"
ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY_HEADERS", True)
    monkeypatch.setattr(config, "ADMIN_PASSWORD", "pw")
    with TestClient(main.app) as c:
        visits.clear()
        yield c


def admin(c):
    return {"X-Admin-Token": c.post("/api/admin/login", json={"password": "pw"}).json()["token"]}


def view(c, ip, ua, cc=None, **body):
    h = {"User-Agent": ua, "X-Forwarded-For": ip}
    if cc:
        h["CF-IPCountry"] = cc
    return c.post("/api/pv", json={"p": "/", **body}, headers=h)


@pytest.mark.parametrize("ua,touch,want", [
    (CHROME_WIN, False, ("Desktop", "Windows", "Chrome")),
    (SAFARI_IPHONE, True, ("Phone", "iOS", "Safari")),
    (SAMSUNG, True, ("Phone", "Android", "Samsung Internet")),
    (EDGE_MAC, False, ("Desktop", "macOS", "Edge")),
    (FIREFOX_LINUX, False, ("Desktop", "Linux", "Firefox")),
    (ANDROID_TABLET, True, ("Tablet", "Android", "Chrome")),
    ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", True,
     ("Tablet", "iPadOS", "Safari")),
])
def test_parse_ua(ua, touch, want):
    p = visits.parse_ua(ua, touch=touch)
    assert (p["device"], p["os"], p["browser"]) == want


def test_bots_and_referrers():
    assert visits.is_bot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")
    assert visits.is_bot("curl/8.4.0") and visits.is_bot("")
    assert not visits.is_bot(CHROME_WIN)
    assert visits.referrer_host("https://www.google.com/search?q=x", None, "haul.example") == "google.com"
    assert visits.referrer_host("https://haul.example/about", None, "haul.example") == ""
    assert visits.referrer_host(None, "https://haul.example/?utm_source=Reddit", "haul.example") == "reddit"
    assert visits.clean_path("/privacy.html?x=1") == "/privacy" and visits.clean_path("/index.html") == "/"


def test_page_views_make_a_report(client):
    for _ in range(3):
        assert view(client, "8.8.8.8", CHROME_WIN, "US", r="https://www.google.com/").status_code == 204
    view(client, "1.1.1.1", SAFARI_IPHONE, "BD", p="/privacy.html", l="bn-BD", t=True)
    view(client, "1.1.1.2", SAMSUNG, "BD", p="/youtube-downloader")
    view(client, "9.9.9.9", "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)", "US")   # bot: skipped
    r = client.get("/api/admin/stats?days=7", headers=admin(client)).json()
    v = r["visits"]
    assert v["totals"] == {"visitors": 3, "views": 5, "visits": 3}
    assert v["online"] == 3 and sum(v["hours"]) == 5 and len(v["series"]) == 7 and v["series"][-1]["views"] == 5
    by = {c["key"]: c for c in v["countries"]}
    assert by["BD"]["visitors"] == 2 and by["US"] == {"key": "US", "visitors": 1, "views": 3}
    assert {d["key"]: d["visitors"] for d in v["devices"]} == {"Phone": 2, "Desktop": 1}
    assert {d["key"] for d in v["browsers"]} == {"Chrome", "Safari", "Samsung Internet"}
    assert {d["key"] for d in v["referrers"]} == {"google.com", ""}
    assert {d["key"] for d in v["pages"]} == {"/", "/privacy", "/youtube-downloader"}
    assert "bn" in {d["key"] for d in v["langs"]}
    # No IP addresses are stored for visits.
    with store._lock:
        rows = [dict(x) for x in store._conn.execute("SELECT * FROM visits").fetchall()]
    assert rows and not any("8.8.8.8" in str(x) or "1.1.1.1" in str(x) for x in rows)

    # One country
    r = client.get("/api/admin/stats?days=7&country=bd", headers=admin(client)).json()
    assert r["country"] == "BD" and r["visits"]["totals"]["visitors"] == 2 and r["visits"]["countries"] == []
    assert {d["key"] for d in r["visits"]["os"]} == {"iOS", "Android"}
    today = client.get("/api/admin/stats?days=1", headers=admin(client)).json()["visits"]
    assert len(today["series"]) == 24 and sum(x["views"] for x in today["series"]) == 5
    assert client.get("/api/admin/stats?country=1x", headers=admin(client)).status_code == 400
    assert client.delete("/api/admin/stats/visits", headers=admin(client)).json()["deleted"] == 5


def test_visit_stats_off(client, monkeypatch):
    monkeypatch.setattr(config, "VISIT_STATS", False)
    view(client, "8.8.8.8", CHROME_WIN)
    assert client.get("/api/admin/stats", headers=admin(client)).json()["visits"]["totals"]["views"] == 0


def test_country_from_database(client, monkeypatch):
    """Without Cloudflare the country comes from the database, and old rows get filled in."""
    class Reader:
        def get(self, ip):
            return {"country": {"iso_code": "DE"}} if ip.startswith("5.") else None

        def close(self):
            pass
    monkeypatch.setattr(geo, "_open", lambda: Reader())
    monkeypatch.setattr(geo, "_reader", Reader())
    geo._lookup.cache_clear()
    assert geo.country("5.1.2.3") == "DE" and geo.country("10.0.0.1") is None and geo.country("nope") is None
    view(client, "5.1.2.3", CHROME_WIN)
    assert client.get("/api/admin/stats", headers=admin(client)).json()["visits"]["countries"][0]["key"] == "DE"
    store.log_install("helper", "windows", "5.9.9.9", None)
    assert store.backfill_countries(geo.country) >= 1
    s = client.get("/api/admin/stats", headers=admin(client)).json()
    assert {"country": "DE", "n": 1, "updates": 0} in s["install_countries"]
    geo._lookup.cache_clear()


def test_app_update_downloads_count_separately(client):
    """An APK the app downloads to update itself counts as an update, with its country."""
    from tests.test_api import make_apk
    h = admin(client)
    client.post("/api/admin/releases/android", headers=h, files=[("apks", ("app-arm64-v8a-release.apk", make_apk(["arm64-v8a"])))])
    url = client.get("/app/version.json").json()["apks"]["arm64-v8a"]["url"]
    path = "/app/" + url.rsplit("/app/", 1)[1]
    before = client.get("/api/admin/stats", headers=h).json()["installs"]["totals"]
    client.get(path, headers={"User-Agent": "Dalvik/2.1.0 (Linux; U; Android 14; SM-S918B Build/UP1A)", "CF-IPCountry": "BD"})
    client.get(path, headers={"User-Agent": CHROME_WIN, "CF-IPCountry": "BD"})
    s = client.get("/api/admin/stats", headers=h).json()
    t = s["installs"]["totals"]
    assert t["update"] == before.get("update", 0) + 1 and t["android"] == before.get("android", 0) + 1
    bd = next(c for c in s["install_countries"] if c["country"] == "BD")
    assert bd["updates"] >= 1 and bd["n"] >= 1
    assert any(d["kind"] == "update" and d["detail"] == "arm64-v8a" for d in s["installs"]["detail"])
    assert s["installs"]["daily"][-1]["update"] >= 1
    client.delete("/api/admin/releases/android", headers=h)
