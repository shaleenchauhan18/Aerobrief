import asyncio
import json
import re
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import main
from backend.cache import TTLCache

METAR = "METAR VIDP 220700Z 16006KT 2300 HZ FEW100 23/11 Q1016 NOSIG\n"
TAF = "TAF VIDP 220500Z 2206/2312 VRB02KT 1500 HZ NSC \n  BECMG 2209/2211 11004KT 3000 HZ\n"


class Upstream:
    def __init__(self):
        self.calls = 0
        self.earlier = httpx.Response(204)
        self.earlier_calls = 0
        self.history = httpx.Response(204)
        self.history_calls = 0
        self.metar = httpx.Response(200, text=METAR)
        self.taf = httpx.Response(200, text=TAF)

    def __call__(self, request):
        if "date" in request.url.params:
            self.earlier_calls += 1
            if isinstance(self.earlier, Exception):
                raise self.earlier
            return httpx.Response(self.earlier.status_code, text=self.earlier.text)
        if "hours" in request.url.params:
            self.history_calls += 1
            if isinstance(self.history, Exception):
                raise self.history
            return httpx.Response(self.history.status_code, text=self.history.text)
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
    main.last_reports.clear()
    main.last_history.clear()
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


def past_metar(hours_ago, body="16006KT 2300 HZ Q1016", station="VIDP"):
    """A report `hours_ago` full hours before the current one."""
    time = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0) - timedelta(hours=hours_ago)
    return f"METAR {station} {time:%d%H%M}Z {body}\n"


def history(client):
    return client.get("/api/weather/vidp/history").json()


def visibilities(body):
    return [report["visibility"] and report["visibility"]["meters"] for report in body["observations"]]


def test_history_is_oldest_first_cached_and_limited_to_twelve_hours(client, upstream):
    upstream.history = httpx.Response(200, text="".join([
        past_metar(0, "16006KT 3000 HZ Q1016"), past_metar(5, "16006G18KT Q1016"),
        past_metar(5, "COR 16007G19KT 0400 FG Q1016"), past_metar(12, "00000KT 0200 FG Q1016"),
        past_metar(13, "00000KT 0100 FG Q1016"), past_metar(2, "00000KT 9999 Q1016", "VABB"),
    ]))
    body = history(client)
    assert body["source"] == "live" and body["available"] and body["delayed_since"] is None
    assert visibilities(body) == [200, 400, 3000]
    assert body["observations"][1]["wind"]["gust_kt"] == 19
    assert history(client) == body and upstream.history_calls == 1
    assert client.get("/api/weather/ZZZZ/history").status_code == 404


def test_history_keeps_missing_values_and_hours_missing(client, upstream):
    assert history(client)["observations"] == [] and history(client)["available"]
    main.cache.clear()
    upstream.history = httpx.Response(200, text=past_metar(1, "///// //// Q1016") + past_metar(6))
    body = history(client)
    assert visibilities(body) == [2300, None] and body["observations"][1]["wind"] is None


@pytest.mark.parametrize("failure", [
    httpx.ReadTimeout("slow"), httpx.Response(503), httpx.Response(200, text="<html>maintenance</html>"),
])
def test_history_outage_keeps_real_reports_and_never_uses_samples(client, upstream, failure):
    upstream.history = failure
    first = history(client)
    assert not first["available"] and first["observations"] == [] and first["source"] == "live"
    main.cache.clear()
    upstream.history = httpx.Response(200, text=past_metar(1) + past_metar(2))
    real = history(client)
    main.cache.clear()
    upstream.history = failure
    delayed = history(client)
    assert delayed["delayed_since"] and delayed["observations"] == real["observations"]
    main.cache.clear()
    upstream.history = httpx.Response(200, text=past_metar(2))
    assert history(client)["observations"] == real["observations"]


def test_history_failure_leaves_the_current_weather_alone(client, upstream):
    upstream.history = httpx.ReadTimeout("slow")
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "live" and body["metar"] and upstream.history_calls == 0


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
    body = client.get("/api/overview").json()
    assert body["source"] == "live" and set(body["stations"]) == {"VIDP"}
    station = body["stations"]["VIDP"]
    assert station["flight_category"] == "IFR" and station["qnh_hpa"] == 1016
    assert station["wind"]["speed_kt"] == 6 and station["visibility"]["meters"] == 2300
    main.cache.clear()
    upstream.metar = httpx.ReadTimeout("slow")
    delayed = client.get("/api/overview").json()
    assert delayed["source"] == "live" and delayed["delayed_since"] and delayed["stations"] == body["stations"]
    main.cache.clear()
    main.last_reports.clear()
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


NETWORK = """METAR VIDP 220700Z 16006KT 2300 HZ FEW100 23/11 Q1016 NOSIG
METAR VIJP 220700Z 27008KT 6000 NSC 24/09 Q1017 NOSIG
METAR VIGR 220630Z 24005KT 0800 FG 12/12 Q1019
"""


def alternates(client, **changes):
    body = {"destination": "VIDP", "crosswind_limit_kt": 38, "aircraft": "A320"}
    return client.post("/api/route/alternates", json={**body, **changes})


def test_alternates_rank_live_weather_in_one_request(client, upstream):
    upstream.metar = httpx.Response(200, text=NETWORK)
    upstream.taf = httpx.Response(204)
    body = alternates(client).json()
    status = {a["icao"]: a["status"] for a in body["alternates"]}
    assert body["source"] == "live" and body["alternates"][0]["icao"] == "VIJP"
    assert status == {"VIJP": "suitable", "VIAR": "unknown", "VILK": "unknown", "VIGR": "unsuitable"}
    assert all(a["distance_nm"] <= 250 for a in body["alternates"])
    client.get("/api/overview")
    alternates(client)
    assert upstream.calls == 2  # one for METARs and one for TAFs, however many airports


def network_taf(body, icao="VIJP"):
    """A TAF valid from two hours ago for a day, whatever the date."""
    start = datetime.now(timezone.utc) - timedelta(hours=2)
    return f"TAF {icao} {start:%d%H}00Z {start:%d%H}/{start + timedelta(days=1):%d%H} {body}\n"


def find(body, icao):
    return next(a for a in body["alternates"] if a["icao"] == icao)


def test_alternates_use_the_forecast_on_arrival(client, upstream):
    upstream.metar = httpx.Response(200, text=NETWORK)
    upstream.taf = httpx.Response(200, text=network_taf("27008KT 0400 FG") + network_taf("27008KT 6000 NSC", "VILK"))
    body = alternates(client, departure="VABB").json()
    foggy, clear = find(body, "VIJP"), find(body, "VILK")
    assert foggy["status"] == "unsuitable" and foggy["basis"] == "forecast"
    assert clear["status"] == "suitable" and clear["arrival_at"] > body["destination_arrival_at"]
    assert find(alternates(client, aircraft=None).json(), "VIJP")["basis"] == "metar"


def test_alternates_fall_back_to_metars_without_forecasts(client, upstream):
    upstream.metar = httpx.Response(200, text=NETWORK)
    upstream.taf = httpx.ReadTimeout("slow")
    item = find(alternates(client).json(), "VIJP")
    assert item["status"] == "suitable" and item["basis"] == "metar"
    assert "No forecast" in item["cautions"][-1]


def test_blank_alternate_uses_arrival_weather(client, upstream):
    now = datetime.now(timezone.utc)
    upstream.metar = httpx.Response(200, text="".join(
        f"METAR {icao} {now:%d%H}00Z 27005KT CAVOK 20/10 Q1013\n" for icao in ("VAPO", "VAAH", "VOGO")
    ))
    near = plan(client).json()
    assert near["alternate"] == "VAPO" and near["alternate_basis"] == "weather"
    main.cache.clear()
    upstream.taf = httpx.Response(200, text=network_taf("27008KT 0400 FG", "VAPO"))
    foggy = plan(client).json()
    assert foggy["alternate"] == "VOGO" and foggy["feasible"] and foggy["alternate_auto_selected"]
    ranked = alternates(client, destination="VABB", departure="VIDP").json()["alternates"]
    assert ranked[0]["icao"] == "VOGO"
    chosen = plan(client, alternate="VAPO").json()
    assert chosen["alternate"] == "VAPO" and chosen["alternate_basis"] == "requested"


def test_blank_alternate_prefers_one_the_fuel_allows(client, upstream, monkeypatch):
    upstream.metar = httpx.Response(200, text="METAR VAPO 220700Z 27005KT CAVOK 20/10 Q1013\n"
                                              "METAR VAAH 220700Z 27005KT CAVOK 20/10 Q1013\n")
    upstream.taf = httpx.Response(204)
    original = main.plan_flight

    def limited(preset, departure, destination, alternate, *rest):
        result = original(preset, departure, destination, alternate, *rest)
        return {**result, "feasible": alternate["icao"] != "VAPO"}

    monkeypatch.setattr(main, "plan_flight", limited)
    assert plan(client).json()["alternate"] == "VAAH"


def test_blank_alternate_falls_back_to_nearest(client, upstream):
    upstream.metar, upstream.taf = httpx.Response(204), httpx.Response(204)
    body = plan(client).json()
    assert body["alternate"] == "VAPO" and body["alternate_basis"] == "nearest"
    assert plan(client, destination="VECC").json()["alternate"] == "VEBS"
    assert plan(client, sample=True).json()["alternate_weather_source"] == "sample"


def test_departure_time_moves_the_arrival_weather(client, upstream):
    now = datetime.now(timezone.utc)
    clears, end = now + timedelta(hours=6), now + timedelta(hours=7)
    upstream.metar = httpx.Response(200, text=f"METAR VIJP {now:%d%H%M}Z 27005KT CAVOK 20/10 Q1013\n")
    upstream.taf = httpx.Response(200, text=network_taf(
        f"27008KT 0400 FG BECMG {clears:%d%H}/{end:%d%H} 6000 NSW NSC"
    ))
    later = (now + timedelta(hours=10)).isoformat()
    soon, after = (alternates(client, departure="VABB", departure_at=at).json() for at in (None, later))
    assert find(soon, "VIJP")["status"] == "unsuitable" and find(after, "VIJP")["status"] == "suitable"
    assert after["destination_arrival_at"] > soon["destination_arrival_at"]
    leaving = {"departure": "VABB", "destination": "VIDP"}
    assert plan(client, **leaving).json()["alternate_basis"] == "nearest"
    body = plan(client, **leaving, departure_at=later).json()
    assert body["alternate"] == "VIJP" and body["alternate_basis"] == "weather" and body["departure_at"]
    past = plan(client, departure_at=(now - timedelta(hours=1)).isoformat()).json()
    assert past["departure_at"] is None
    assert plan(client, departure_at=(now + timedelta(days=3)).isoformat()).status_code == 422
    assert plan(client, departure_at="2026-12-22T10:00:00").status_code == 422


def test_a_longer_earlier_forecast_fills_later_hours(client, upstream):
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    start, end, last = now - timedelta(hours=1), now + timedelta(hours=8), now + timedelta(hours=26)
    metar = f"METAR VIJP {now:%d%H%M}Z 27005KT CAVOK 20/10 Q1013\n"
    short = f"TAF VIJP {start:%d%H}00Z {start:%d%H}/{end:%d%H} 27008KT 6000 NSC\n"
    fog = now + timedelta(hours=20)
    earlier = now - timedelta(hours=4)
    longer = (f"TAF VIJP {earlier:%d%H}00Z {earlier:%d%H}/{last:%d%H} 27008KT 5000 NSC "
              f"FM{fog:%d%H}00 27003KT 0300 FG\n")
    upstream.metar, upstream.taf = httpx.Response(200, text=metar), httpx.Response(200, text=short)
    upstream.earlier = httpx.Response(200, text=longer)
    parts = client.get("/api/weather/VIJP").json()["forecast"]
    assert [part["longer"] for part in parts] == [False, True, True]
    assert parts[0]["to"] == parts[1]["from"] and parts[1]["issued_at"] != parts[0]["issued_at"]
    assert parts[0]["states"][0]["visibility"]["meters"] == 6000

    def arriving(hours):
        at = (now + timedelta(hours=hours)).isoformat()
        return find(alternates(client, departure="VABB", departure_at=at).json(), "VIJP")

    assert arriving(3)["status"] == "suitable" and arriving(3)["longer_forecast_at"] is None
    assert arriving(12)["status"] == "suitable" and arriving(12)["longer_forecast_at"]
    assert arriving(21)["status"] == "unsuitable"
    assert upstream.earlier_calls == 2  # both rounds, once for all airports

    main.cache.clear()
    upstream.earlier = httpx.ReadTimeout("slow")
    assert client.get("/api/weather/VIJP").json()["forecast"][-1]["longer"]
    main.cache.clear()
    main.last_reports.clear()
    body = client.get("/api/weather/VIJP").json()
    assert body["source"] == "live" and not any(part["longer"] for part in body["forecast"])


def test_an_old_answer_never_replaces_a_newer_report(client, upstream):
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)

    def metar(age):
        return httpx.Response(200, text=f"METAR VIDP {now - timedelta(hours=age):%d%H%M}Z 27005KT 5000 NSC 20/10 Q1013\n")

    def taf(age):
        start = now - timedelta(hours=age)
        return httpx.Response(200, text=f"TAF VIDP {start:%d%H}00Z {start:%d%H}/{start + timedelta(hours=9):%d%H} 27008KT 6000 NSC\n")

    upstream.metar, upstream.taf = metar(0), taf(1)
    new = client.get("/api/weather/VIDP").json()["raw"]
    main.cache.clear()
    upstream.metar, upstream.taf = metar(5), taf(40)
    assert client.get("/api/weather/VIDP").json()["raw"] == new

    # Just after a restart nothing newer is known, except what the last long round holds.
    main.cache.clear()
    main.last_reports.clear()
    upstream.earlier = taf(4)
    body = client.get("/api/weather/VIDP").json()
    assert body["raw"]["taf"] == " ".join(upstream.earlier.text.split())
    assert body["forecast"] and not any(part["longer"] for part in body["forecast"])


def test_forecast_stretches_carry_runways(client):
    body = client.get("/api/weather/VIDP?sample=true").json()
    first = body["forecast"][0]
    assert first["states"][0]["visibility"]["meters"] == 200 and first["states"][0]["ils_status"] == "CAT III"
    assert first["states"][0]["runway"]["best"]
    assert all(a["to"] == b["from"] for a, b in zip(body["forecast"], body["forecast"][1:]))


def test_sample_alternates_use_sample_time(client):
    body = alternates(client, sample=True, departure="VABB").json()
    assert body["destination_arrival_at"][8:10] == "22"
    assert {a["basis"] for a in body["alternates"]} == {"forecast"}


def test_alternates_options(client, upstream):
    upstream.metar = httpx.ReadTimeout("slow")
    assert alternates(client).json()["source"] == "sample"
    codes = {a["icao"] for a in alternates(client, departure="VIJP").json()["alternates"]}
    assert "VIJP" not in codes and "VIDP" not in codes
    assert alternates(client, destination="VAGO", sample=True).json()["destination"] == "VOGO"
    assert alternates(client, destination="VIDP", max_distance_nm=50).json()["alternates"] == []
    assert [a["icao"] for a in alternates(client, destination="VECC").json()["alternates"]] == ["VEBS"]


@pytest.mark.parametrize("changes, status", [
    ({"destination": "ZZZZ"}, 404), ({"destination": "VI"}, 422), ({"crosswind_limit_kt": 0}, 422),
    ({"max_distance_nm": 400}, 422), ({"departure": "ZZZZ"}, 404), ({"aircraft": "B747"}, 422),
])
def test_alternates_rejections(client, changes, status):
    assert alternates(client, **changes).status_code == status


def test_a_brief_failure_is_retried(client, upstream):
    failures = {"metar": httpx.ReadTimeout("slow"), "taf": httpx.Response(503)}

    def flaky(request):
        failure = failures.pop(request.url.path.rsplit("/", 1)[-1], None)
        if isinstance(failure, Exception):
            raise failure
        return failure or upstream(request)

    main.app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(flaky))
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "live" and body["metar"] and body["taf"] and body["delayed_since"] is None


def test_an_outage_shows_the_last_real_report(client, upstream):
    now = datetime.now(timezone.utc)
    upstream.metar = httpx.Response(200, text=f"METAR VIDP {now:%d%H%M}Z 16006KT 2300 HZ FEW100 23/11 Q1016\n")
    upstream.taf = httpx.Response(200, text=network_taf("27008KT 6000 NSC", "VIDP"))
    real = client.get("/api/weather/VIDP").json()
    main.cache.clear()
    upstream.metar = upstream.taf = httpx.ReadTimeout("slow")
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "live" and body["raw"] == real["raw"] and body["delayed_since"]
    assert "last real report" in body["notices"][0] and " IST (" in body["notices"][0] and "forecast" in body["notices"][1]
    assert client.get("/api/weather/VABB").json()["source"] == "sample"


def test_an_outage_keeps_no_report_and_drops_an_expired_forecast(client, upstream):
    start, end = (datetime.now(timezone.utc) - timedelta(hours=hours) for hours in (12, 3))
    upstream.metar = httpx.Response(204)
    upstream.taf = httpx.Response(200, text=f"TAF VIDP {start:%d%H}00Z {start:%d%H}/{end:%d%H} 27008KT 6000 NSC\n")
    assert client.get("/api/weather/VIDP").json()["taf"]
    main.cache.clear()
    upstream.metar = upstream.taf = httpx.ReadTimeout("slow")
    body = client.get("/api/weather/VIDP").json()
    assert body["source"] == "live" and body["metar"] is None and body["taf"] is None


def test_an_outage_ranks_alternates_on_recent_real_reports(client, upstream):
    now = datetime.now(timezone.utc)
    upstream.taf = httpx.Response(204)
    for age, status in ((timedelta(minutes=30), "suitable"), (timedelta(hours=5), "unknown")):
        upstream.metar = httpx.Response(200, text=f"METAR VIJP {now - age:%d%H%M}Z 27008KT 6000 NSC 24/09 Q1017\n")
        assert client.get("/api/overview").json()["delayed_since"] is None
        main.cache.clear()
        upstream.metar = httpx.ReadTimeout("slow")
        body = alternates(client).json()
        assert body["source"] == "live" and body["delayed_since"]
        assert find(body, "VIJP")["status"] == status
        main.cache.clear()
        main.last_reports.clear()


def test_scenarios_decode_fully_at_their_own_time(client, upstream):
    scenarios = client.get("/api/scenarios").json()
    assert len(scenarios) == len(main.SCENARIOS) and upstream.calls == 0
    for scenario in scenarios:
        assert scenario["plan"]["feasible"] and "answer" not in scenario
        for station in scenario["stations"].values():
            reports = [station["metar"], *station["taf"]["periods"]]
            assert not station["notices"] and not any(report["unparsed"] for report in reports)
            assert station["metar"]["observed_at"] == scenario["time"]


def test_the_page_and_readme_give_the_right_number_of_scenarios():
    root = Path(__file__).resolve().parents[1]
    number = {5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine"}[len(main.SCENARIOS)]
    assert f"{number.capitalize()} made-up flights" in (root / "frontend" / "index.html").read_text(encoding="utf-8")
    assert f"{number} fixed-weather scenarios" in (root / "README.md").read_text(encoding="utf-8")


@pytest.mark.skipif(not shutil.which("node"), reason="needs Node to run the page's marking rules")
def test_scenario_answers_match_the_go_no_go_rules(client):
    """Changing a threshold must not leave a scenario teaching the wrong answer."""
    data = {"scenarios": client.get("/api/scenarios").json(), "aircraft": client.get("/api/aircraft").json()}
    result = subprocess.run(
        ["node", str(Path(__file__).with_name("mark_scenarios.mjs"))], input=json.dumps(data),
        capture_output=True, text=True, encoding="utf-8", check=True, timeout=30,
    )
    assert json.loads(result.stdout) == [[scenario["answer"]] for scenario in main.SCENARIOS]


def test_slow_response_hits_overall_deadline(client, monkeypatch):
    async def stall(request):
        await asyncio.sleep(5)

    monkeypatch.setattr(main, "UPSTREAM_DEADLINE_SECONDS", 0.05)
    main.app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(stall))
    assert client.get("/api/weather/VIDP").json()["source"] == "sample"


def test_cors_is_closed_by_default(client):
    response = client.get("/api/health", headers={"Origin": "https://other.example"})
    assert "access-control-allow-origin" not in response.headers


def test_cors_allows_only_listed_origins():
    origins = main.parse_origins(" https://a.example/ , ,https://b.example")
    assert origins == ["https://a.example", "https://b.example"] and main.parse_origins("") == []
    application = FastAPI()
    main.configure_cors(application, origins)
    preflight = {"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
    with TestClient(application) as cors_client:
        allowed = cors_client.options("/", headers={"Origin": "https://a.example", **preflight})
        refused = cors_client.options("/", headers={"Origin": "https://c.example", **preflight})
    assert allowed.status_code == 200
    assert allowed.headers["access-control-allow-origin"] == "https://a.example"
    assert "access-control-allow-origin" not in refused.headers


def test_frontend_files_are_revalidated(client):
    page = client.get("/")
    assert page.headers["cache-control"] == "no-cache"
    assert client.get("/", headers={"If-None-Match": page.headers["etag"]}).status_code == 304


def test_docs_and_health(client):
    assert client.get("/docs").status_code == 200
    assert client.get("/api/health").json() == {"status": "ok", "airports": 16}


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


def test_github_uses_the_python_version_of_render():
    root = Path(__file__).parents[1]
    render = re.search(r"key: PYTHON_VERSION\s+value: (\S+)", (root / "render.yaml").read_text("utf-8"))
    workflow = re.search(r'python-version: "(.+)"', (root / ".github/workflows/tests.yml").read_text("utf-8"))
    assert workflow[1] == render[1]
