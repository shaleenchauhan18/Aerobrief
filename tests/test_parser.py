from datetime import datetime, timezone

import pytest

from backend.metar_parser import (
    classify_flight_category, classify_ils_status, decode_metar, decode_taf, parse_weather,
    resolve_time,
)

NOW = datetime(2026, 12, 22, 7, 5, tzinfo=timezone.utc)


def metar(body: str):
    return decode_metar(f"METAR VIDP 220700Z {body}", NOW)


def test_live_report():
    m = metar("16006KT 2300 HZ FEW100 23/11 Q1016 NOSIG")
    assert (m.icao, m.wind.direction_deg, m.wind.speed_kt) == ("VIDP", 160, 6)
    assert (m.visibility.meters, m.visibility.statute_miles) == (2300, 1.43)
    assert (m.temperature_c, m.dewpoint_c, m.qnh_hpa, m.qnh_inhg) == (23, 11, 1016, 30.0)
    assert m.clouds[0].base_ft_agl == 10000 and m.ceiling_ft_agl is None
    assert m.weather[0].description == "Haze"
    assert m.observed_at == datetime(2026, 12, 22, 7, tzinfo=timezone.utc)
    assert (m.flight_category, m.ils_status, m.trend, m.unparsed) == ("IFR", "CAT I", "NOSIG", [])


def test_cavok_and_correction():
    m = metar("COR 09011KT CAVOK 28/06 Q1017 NOSIG")
    assert m.corrected and m.cavok and m.flight_category == "VFR"
    assert m.visibility.meters == 10000 and m.visibility.qualifier == "at least"


@pytest.mark.parametrize("body, runway, metres, high, qualifier, trend", [
    ("R27/1800", "27", 1800, None, None, None),
    ("R28R/P2000N", "28R", 2000, None, "at least", "no change"),
    ("R10/M0050D", "10", 50, None, "less than", "deteriorating"),
    ("R29L/0275V0500U", "29L", 275, 500, None, "improving"),
    ("R09/1000FT", "09", 305, None, None, None),
])
def test_rvr(body, runway, metres, high, qualifier, trend):
    r = metar(f"VRB02KT 0400 {body} FG").rvr[0]
    assert (r.runway, r.meters, r.max_meters, r.qualifier, r.trend) == (
        runway, metres, high, qualifier, trend)


def test_dense_fog_uses_lowest_rvr():
    m = metar("00000KT 0150 R28/0600 R29L/0275 FG VV001 M02/M03 Q1018")
    assert m.wind.calm and m.wind.direction_deg is None
    assert (m.temperature_c, m.dewpoint_c) == (-2, -3)
    assert (m.ceiling_ft_agl, m.flight_category, m.ils_status) == (100, "LIFR", "CAT III")


def test_thunderstorm_gusts_and_sector():
    m = metar("24018G32KT 200V280 1500 +TSRA BKN012 FEW030CB 25/24 Q1002 TEMPO 0800 FG")
    assert (m.wind.gust_kt, m.wind.sector_from_deg, m.wind.sector_to_deg) == (32, 200, 280)
    assert m.weather[0].description == "Heavy thunderstorm with rain"
    assert m.clouds[1].convective == "CB" and m.ceiling_ft_agl == 1200
    assert m.visibility.meters == 1500 and len(m.weather) == 1


def test_us_units():
    m = decode_metar("SPECI KJFK 220651Z AUTO 31010KT 1 1/2SM OVC005 05/03 A2992 RMK AO2", NOW)
    assert m.automatic and m.visibility.statute_miles == 1.5
    assert m.qnh_hpa == 1013.2 and m.qnh_inhg == 29.92 and m.remarks == "AO2"
    assert metar("00000KT P6SM CLR").visibility.qualifier == "at least"
    assert metar("00000KT 1/4SM FG").visibility.statute_miles == 0.25


def test_metres_per_second_and_directional_visibility():
    m = metar("27010MPS 4000 1200SW BR")
    assert m.wind.speed_kt == 19.4
    assert (m.visibility.meters, m.visibility.minimum_meters) == (4000, 1200)


def test_missing_groups_stay_null():
    m = metar("/////KT //// // ////// 23/// Q////")
    assert m.wind is None and m.visibility is None and m.qnh_hpa is None and m.dewpoint_c is None
    assert m.flight_category is None and m.ils_status is None
    assert metar("NIL").wind is None


@pytest.mark.parametrize("raw", ["", "METAR", "<html>error</html>"])
def test_rejects_garbage(raw):
    with pytest.raises(ValueError):
        decode_metar(raw)


@pytest.mark.parametrize("code, text", [
    ("FG", "Fog"), ("BR", "Mist"), ("HZ", "Haze"), ("RA", "Rain"), ("MIFG", "Shallow fog"),
    ("TSRA", "Thunderstorm with rain"), ("-SHRA", "Light showers of rain"),
    ("+RASN", "Heavy rain and snow"), ("VCTS", "Thunderstorm in the vicinity"),
    ("RETS", "Recent thunderstorm"), ("FZDZ", "Freezing drizzle"), ("BCFG", "Patches of fog"),
])
def test_weather_codes(code, text):
    assert parse_weather(code).description == text


@pytest.mark.parametrize("vis, ceiling, category", [
    (1500, None, "LIFR"), (1600, None, "IFR"), (4700, None, "IFR"), (4800, None, "MVFR"),
    (8000, None, "MVFR"), (9999, None, "VFR"), (9999, 499, "LIFR"), (9999, 500, "IFR"),
    (9999, 999, "IFR"), (9999, 1000, "MVFR"), (9999, 3000, "MVFR"), (9999, 3100, "VFR"),
    (None, None, None),
])
def test_flight_category_boundaries(vis, ceiling, category):
    assert classify_flight_category(vis, ceiling) == category


@pytest.mark.parametrize("vis, ceiling, status", [
    (800, 200, "CAT I"), (799, None, "LVP Alert"), (550, None, "LVP Alert"), (549, None, "CAT II"),
    (300, None, "CAT II"), (299, None, "CAT III"), (5000, 199, "CAT II"), (5000, 99, "CAT III"),
    (250, 5000, "CAT III"), (None, None, None),
])
def test_ils_boundaries(vis, ceiling, status):
    assert classify_ils_status(vis, ceiling) == status


def test_taf_periods():
    taf = decode_taf(
        "TAF VIDP 220500Z 2206/2312 VRB02KT 1500 HZ NSC BECMG 2221/2223 0800 MIFG "
        "TEMPO 2301/2303 0400 FG PROB30 TEMPO 2303/2305 0200 FG FM230600 07005KT 3000 HZ", NOW)
    assert [p.change for p in taf.periods] == ["BASE", "BECMG", "TEMPO", "PROB TEMPO", "FM"]
    assert taf.periods[3].probability_pct == 30
    assert taf.periods[2].visibility.meters == 400
    assert taf.valid_to == datetime(2026, 12, 23, 12, tzinfo=timezone.utc)
    assert taf.periods[4].valid_from == datetime(2026, 12, 23, 6, tzinfo=timezone.utc)


def test_cancelled_taf():
    assert decode_taf("TAF AMD VIDP 220500Z 2206/2312 CNL", NOW).cancelled


def test_month_rollover_and_hour_24():
    new_year = datetime(2027, 1, 1, 0, 10, tzinfo=timezone.utc)
    assert resolve_time(31, 23, 30, new_year) == datetime(2026, 12, 31, 23, 30, tzinfo=timezone.utc)
    assert resolve_time(31, 24, 0, new_year) == datetime(2027, 1, 1, tzinfo=timezone.utc)
