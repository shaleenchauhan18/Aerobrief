import json
from datetime import datetime, timedelta, timezone
import math
from pathlib import Path

import pytest

from backend.calculations import (
    AIRCRAFT, airport_distance_nm, analyse_atmosphere, analyse_runways, cloud_base_agl,
    assess_alternate, assess_on_arrival, density_altitude, nearest_alternate, plan_flight, pressure_altitude,
    rank_alternates, wind_components,
)
from backend.metar_parser import Wind, decode_metar, decode_taf, expected_conditions

AIRPORTS = json.loads(
    (Path(__file__).parent.parent / "backend/data/airports.json").read_text(encoding="utf-8")
)["airports"]
BY_ICAO = {a["icao"]: a for a in AIRPORTS}


def strip(ident_a, heading, ident_b, length=10000, ils=(None, None)):
    ends = [
        {"ident": i, "heading_true": h, "heading_magnetic": h, "ils": c, "ils_verified": False}
        for i, h, c in zip((ident_a, ident_b), (heading, (heading + 180) % 360), ils)
    ]
    return {"id": f"{ident_a}/{ident_b}", "length_ft": length, "ends": ends}


@pytest.mark.parametrize("direction, speed, runway, head, cross", [
    (90, 10, 90, 10, 0), (270, 10, 90, -10, 0), (180, 10, 90, 0, 10), (360, 10, 90, 0, -10),
    (120, 20, 90, 17.32, 10), (10, 20, 350, 18.79, 6.84),
])
def test_wind_components(direction, speed, runway, head, cross):
    assert wind_components(direction, speed, runway) == pytest.approx((head, cross), abs=0.01)


def test_best_runway_follows_headwind():
    result = analyse_runways([strip("09", 90, "27")], Wind(direction_deg=260, speed_kt=12, gust_kt=24), "CAT I")
    rows = {r["runway"]: r for r in result["runways"]}
    assert result["best_runway"] == "27"
    assert rows["27"]["headwind_kt"] == 11.8 and rows["27"]["crosswind_from"] == "left"
    assert rows["09"]["tailwind_kt"] == 11.8 and rows["09"]["crosswind_from"] == "right"
    assert rows["27"]["crosswind_kt"] == 2.1 and rows["27"]["max_crosswind_kt"] == 4.2


@pytest.mark.parametrize("wind", [Wind(speed_kt=0, calm=True), Wind(speed_kt=3, variable=True)])
def test_no_direction_uses_ils(wind):
    result = analyse_runways([strip("09", 90, "27", ils=(None, "CAT III"))], wind, "CAT II")
    rows = {r["runway"]: r for r in result["runways"]}
    assert result["best_runway"] == "27" and "ILS" in result["basis"]
    assert rows["09"]["below_ils_capability"] and not rows["27"]["below_ils_capability"]


def test_missing_wind_has_no_best_runway():
    assert analyse_runways([strip("09", 90, "27")], None, None)["best_runway"] is None


def test_altitudes():
    assert pressure_altitude(1000, 1013.25) == 1000
    assert pressure_altitude(777, 1003.25) == pytest.approx(1047)
    assert density_altitude(0, 15) == 0
    assert density_altitude(0, 35) == pytest.approx(2376)
    assert cloud_base_agl(25, 20) == 2000 and cloud_base_agl(5, 5) == 0


@pytest.mark.parametrize("body, risk, level", [
    ("VRB06KT 3000 BR 10/08", True, "HIGH"), ("09007KT 3000 BR 10/08", False, "LOW"),
    ("VRB02KT 3000 BR 10/07", False, "LOW"), ("00000KT 0200 FG 10/10", True, "ACTIVE"),
    ("3000 BR 10/08", None, "UNKNOWN"),
])
def test_fog(body, risk, level):
    fog = analyse_atmosphere(decode_metar(f"METAR VIDP 220700Z {body} Q1013"), 777)["fog"]
    assert (fog["radiation_fog_risk"], fog["level"]) == (risk, level)


@pytest.mark.parametrize("body, level", [
    ("3000 FZRA M01/M02", "SEVERE"), ("3000 SN M05/M06", "HIGH"), ("9999 BKN200 20/10", "MODERATE"),
    ("9999 FEW020 25/10", "LOW"), ("9999 FEW020", "UNKNOWN"), ("9999 NSC M05/M20", "LOW"),
])
def test_icing(body, level):
    metar = decode_metar(f"METAR VIDP 220700Z 09010KT {body} Q1013")
    assert analyse_atmosphere(metar, 777)["icing"]["level"] == level


def test_distance():
    assert airport_distance_nm(BY_ICAO["VIDP"], BY_ICAO["VABB"]) == pytest.approx(614, abs=2)


@pytest.mark.parametrize("aircraft", AIRCRAFT)
def test_every_route_balances(aircraft):
    preset = AIRCRAFT[aircraft]
    for dep in AIRPORTS:
        for dest in AIRPORTS:
            if dep is dest:
                continue
            alternate = nearest_alternate(dest, dep, AIRPORTS, preset)
            plan = plan_flight(preset, dep, dest, alternate, preset.default_altitude_ft, preset.default_payload_kg)
            fuel = dict(plan["fuel_kg"])
            block = fuel.pop("block")
            assert block == pytest.approx(sum(fuel.values()), abs=0.01)
            assert fuel["contingency"] == pytest.approx(fuel["trip"] * 0.05, abs=1)
            assert all(math.isfinite(v) and v > 0 for v in fuel.values())
            assert plan["ete_minutes"] > 0 and alternate["icao"] not in {dep["icao"], dest["icao"]}
            if aircraft != "C172":
                assert plan["feasible"], plan["problems"]


def test_limits_and_payload_effect():
    a320, dep, dest, alt = AIRCRAFT["A320"], *(BY_ICAO[i] for i in ("VIDP", "VABB", "VAAH"))
    light = plan_flight(a320, dep, dest, alt, 35000, 5000)
    heavy = plan_flight(a320, dep, dest, alt, 35000, 25000)
    assert heavy["fuel_kg"]["trip"] > light["fuel_kg"]["trip"]
    assert light["feasible"] and not heavy["feasible"]
    c172 = plan_flight(AIRCRAFT["C172"], dep, BY_ICAO["VOTV"], BY_ICAO["VOCI"], 15000, 170)
    assert any("tank" in p for p in c172["problems"]) and any("ceiling" in p for p in c172["problems"])


def test_reserve_times():
    assert {k: a.reserve_minutes for k, a in AIRCRAFT.items()} == {"C172": 45, "A320": 30, "B738": 30}


def alternate(body, limit=38, min_runway=6500, distance=100):
    airport = {"icao": "TEST", "name": "Test", "city": "Test",
               "runways": [strip("09", 90, "27", ils=(None, "CAT I"))]}
    metar = decode_metar(f"METAR VIDP 220700Z {body} 20/10 Q1013") if body else None
    return assess_alternate(airport, distance, metar, limit, min_runway)


@pytest.mark.parametrize("body, status", [
    ("27010KT 1500 HZ NSC", "suitable"), ("27010KT 1400 HZ NSC", "unsuitable"),
    ("27010KT 5000 BKN004", "suitable"), ("27010KT 5000 BKN003", "unsuitable"),
    ("09020KT 2900 HZ NSC", "unsuitable"), ("09020KT 3000 HZ NSC", "suitable"),
    ("18030G40KT CAVOK", "unsuitable"), ("18030G38KT CAVOK", "suitable"),
    ("27010KT NSC", "unknown"), (None, "unknown"),
])
def test_alternate_suitability(body, status):
    assert alternate(body)["status"] == status


def test_alternate_runway_choice_and_limits():
    assert alternate("09005KT CAVOK")["runway"] == "27"
    assert alternate("09015KT CAVOK")["runway"] == "09"
    assert alternate("18020KT CAVOK", limit=15)["status"] == "unsuitable"
    assert alternate("27010KT CAVOK", min_runway=12000)["status"] == "unsuitable"
    assert alternate("27010KT 3000 TSRA BKN020")["cautions"] == ["Thunderstorm with rain reported"]


def test_ranking_weighs_distance_and_weather():
    near = alternate("27010KT CAVOK", distance=50)["score"]
    assert near > alternate("27010KT CAVOK", distance=200)["score"]
    assert near > alternate("27010KT 2000 HZ NSC", distance=50)["score"]
    clear = decode_metar("METAR VIDP 220700Z 27005KT CAVOK 20/10 Q1013")
    ranked = rank_alternates(BY_ICAO["VIDP"], AIRPORTS, {i: clear for i in BY_ICAO}, 38, 6500)
    scores = [r["score"] for r in ranked]
    assert scores == sorted(scores, reverse=True) and len(ranked) == 4


UTC_DAY = datetime(2026, 12, 22, tzinfo=timezone.utc)
FORECAST = (
    "TAF VIJP 220500Z 2206/2312 27005KT 6000 NSC TEMPO 2210/2212 1000 TSRA "
    "BECMG 2214/2216 0400 FG BECMG 2220/2222 5000 NSW"
)


@pytest.mark.parametrize("start, end, visibilities", [
    (7, 9, {6000}), (9, 11, {6000, 1000}), (14, 15, {6000, 400}), (16, 18, {400}), (22, 23, {5000}),
    (2, 4, set()), (35, 40, set()),
])
def test_expected_conditions(start, end, visibilities):
    taf = decode_taf(FORECAST, UTC_DAY)
    states = expected_conditions(taf, UTC_DAY + timedelta(hours=start), UTC_DAY + timedelta(hours=end))
    assert {state.visibility.meters for state in states} == visibilities
    assert all(state.wind.speed_kt == 5 for state in states)
    if start == 22:
        assert states[0].weather == []


@pytest.mark.parametrize("now, arrival, status, caution", [
    (7, 8, "suitable", None), (8, 10, "unsuitable", "Thunderstorm with rain forecast"),
    (13, 17, "unsuitable", "Fog forecast"), (20, 24, "suitable", None),
    (33, 37, "suitable", "No forecast for the arrival time; using the current METAR"),
])
def test_alternate_on_arrival(now, arrival, status, caution):
    metar = decode_metar("METAR VIJP 220700Z 27005KT CAVOK 20/10 Q1013")
    result = assess_on_arrival(
        BY_ICAO["VIJP"], 100, metar, decode_taf(FORECAST, UTC_DAY),
        UTC_DAY + timedelta(hours=now), UTC_DAY + timedelta(hours=arrival), 38, 6500,
    )
    assert result["status"] == status
    assert caution is None or caution in result["cautions"]


def test_a_distant_arrival_needs_a_forecast():
    metar = decode_metar("METAR VIJP 220700Z 27005KT CAVOK 20/10 Q1013")
    result = assess_on_arrival(
        BY_ICAO["VIJP"], 100, metar, None, UTC_DAY, UTC_DAY + timedelta(hours=5), 38, 6500,
    )
    assert result["status"] == "unknown" and "too far ahead" in result["reasons"][0]


def test_dataset():
    required = {"VIDP", "VABB", "VOBL", "VOMM", "VECC", "VOHS", "VAAH", "VIAR", "VIJP", "VILK",
                "VOGO", "VOCI", "VOTV", "VAPO", "VIGR", "VEBS"}
    assert set(BY_ICAO) == required and "VAGO" in BY_ICAO["VOGO"]["aliases"]
    for airport in AIRPORTS:
        assert 6 < airport["latitude"] < 36 and 68 < airport["longitude"] < 98
        for runway in airport["runways"]:
            low, high = runway["ends"]
            assert abs((high["heading_true"] - low["heading_true"]) % 360 - 180) < 0.2
            assert 6000 <= runway["length_ft"] <= 15000
            for end in (low, high):
                magnetic = (end["heading_true"] - airport["magnetic_variation"]) % 360
                assert abs((magnetic - end["heading_magnetic"] + 180) % 360 - 180) < 0.11
                nominal = int(end["ident"][:2]) * 10
                assert abs((magnetic - nominal + 180) % 360 - 180) < 10
