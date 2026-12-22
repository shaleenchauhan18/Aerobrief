import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from backend import main
from backend.cache import TTLCache

METAR = "METAR VIDP 220700Z 16006KT 2300 HZ FEW100 23/11 Q1016 NOSIG\n"
TAF = "TAF VIDP 220500Z 2206/2312 VRB02KT 1500 HZ NSC \n  BECMG 2209/2211 11004KT 3000 HZ\n"


class Upstream:
    def __init__(self):
        self.calls = 0
        self.metar = httpx.Response(200, text=METAR)
        self.taf = httpx.Response(200, text=TAF)

    def __call__(self, request):
        self.calls += 1
        reply = self.metar if request.url.path.endswith("metar") else self.taf
        if isinstance(reply, Exception):
            raise reply
        return httpx.Response(reply.status_code, text=reply.text)


@pytest.fixture
def upstream():
    return Upstream()


@pytest.fixture
def client(upstream):
    main.cache.clear()
    with TestClient(main.app) as test_client:
        main.app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
        yield test_client
    main.cache.clear()


def test_live_weather_is_cached(client, upstream):
    first, second = (client.get("/api/weather/vidp").json() for _ in range(2))
    assert first["source"] == "live" and not first["cached"] and second["cached"]
    assert upstream.calls == 2
    assert first["metar"]["flight_category"] == "IFR" and len(first["taf"]["periods"]) == 2
    assert first["raw"]["metar"] == METAR.strip()
    assert first["runway_analysis"]["best_runway"]


@pytest.mark.parametrize("failure", [
    httpx.ReadTimeout("slow"), httpx.ConnectError("down"), httpx.Response(503),
    httpx.Response(200, text="<html>maintenance</html>"),
])
def test_metar_failure_uses_labelled_sample(client, upstream, failure):
    upstream.metar = failure
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "sample" and "sample" in body["notices"][0]
    assert body["metar"] and body["taf"]


def test_no_metar_is_not_replaced_by_sample(client, upstream):
    upstream.metar = httpx.Response(204)
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "live" and body["metar"] is None and body["taf"]
    assert "No current METAR" in body["notices"][0]


def test_taf_failure_keeps_live_metar(client, upstream):
    upstream.taf = httpx.ReadTimeout("slow")
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "live" and body["metar"] and body["taf"] is None


def test_station_validation(client, upstream):
    assert client.get("/api/weather/ZZZZ").status_code == 404
    assert client.get("/api/weather/VI1").status_code == 422
    assert upstream.calls == 0


def test_goa_alias(client):
    body = client.get("/api/weather/VAGO?sample=true").json()
    assert body["airport"]["icao"] == "VOGO" and body["source"] == "sample"


def test_samples_cover_every_airport(client):
    for airport in main.AIRPORTS:
        body = client.get(f"/api/weather/{airport['icao']}?sample=true").json()
        assert body["metar"]["icao"] == airport["icao"] and body["metar"]["unparsed"] == []


def test_overview(client, upstream):
    assert client.get("/api/overview").json() == {"source": "live", "categories": {"VIDP": "IFR"}}
    main.cache.clear()
    upstream.metar = httpx.ReadTimeout("slow")
    assert client.get("/api/overview").json()["source"] == "sample"


def plan(client, **changes):
    body = {"aircraft": "A320", "departure": "VIDP", "destination": "VABB",
            "altitude_ft": 35000, "payload_kg": 15000}
    return client.post("/api/flight-plan", json={**body, **changes})


def test_flight_plan(client):
    body = plan(client).json()
    assert body["feasible"] and body["alternate"] == "VAPO" and body["alternate_auto_selected"]
    assert plan(client, alternate="VAAH").json()["alternate"] == "VAAH"


@pytest.mark.parametrize("changes, status", [
    ({"destination": "VIDP"}, 422), ({"alternate": "VABB"}, 422), ({"destination": "ZZZZ"}, 404),
    ({"altitude_ft": 1500}, 422), ({"payload_kg": -1}, 422), ({"aircraft": "B747"}, 422),
])
def test_flight_plan_rejections(client, changes, status):
    assert plan(client, **changes).status_code == status


def test_docs_and_health(client):
    assert client.get("/docs").status_code == 200
    assert client.get("/api/health").json() == {"status": "ok", "airports": 15}


def test_cache_expiry_and_single_flight():
    now = [0.0]
    cache = TTLCache(max_entries=2, clock=lambda: now[0])
    loads = []

    async def loader():
        loads.append(1)
        await asyncio.sleep(0)
        return "value", 300

    async def scenario():
        await asyncio.gather(*(cache.get_or_load("k", loader) for _ in range(20)))
        assert len(loads) == 1
        now[0] = 299
        assert cache.get("k") == "value"
        now[0] = 300
        assert cache.get("k") is None

    asyncio.run(scenario())
    for key in "abc":
        cache.set(key, 1, 10)
    assert cache.get("a") is None and cache.get("c") == 1
