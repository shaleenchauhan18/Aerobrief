import math
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta

from .metar_parser import (
    PRECIPITATION, Conditions, DecodedMetar, DecodedTaf, Wind, adds_hours, expected_conditions,
    forecast_segments,
)

STANDARD_PRESSURE_HPA = 1013.25
FEET_PER_HPA = 27.0
ISA_LAPSE_C_PER_1000FT = 1.98
EARTH_RADIUS_NM = 3440.065
CONTINGENCY_RATE = 0.05
MAX_ALTERNATE_DISTANCE_NM = 250
MAX_TAILWIND_KT = 10
ARRIVAL_WINDOW = timedelta(hours=1)
METAR_OUTLOOK = timedelta(hours=4)
ALTERNATE_MINIMA = {
    True: {"visibility_m": 1500, "ceiling_ft": 400},
    False: {"visibility_m": 3000, "ceiling_ft": 1000},
}
FULL_MARGIN = {"visibility_m": 8000, "ceiling_ft": 3000}
ILS_RANK = {None: 0, "CAT I": 1, "CAT II": 2, "CAT III": 3}
REQUIRED_ILS_RANK = {"CAT I": 1, "LVP Alert": 1, "CAT II": 2, "CAT III": 3}


@dataclass(frozen=True)
class Aircraft:
    id: str
    name: str
    crosswind_limit_kt: int
    cruise_tas_kt: int
    climb_tas_kt: int
    descent_tas_kt: int
    climb_rate_fpm: int
    descent_rate_fpm: int
    cruise_burn_kgh: float
    climb_burn_kgh: float
    descent_burn_kgh: float
    holding_burn_kgh: float
    taxi_fuel_kg: float
    reserve_minutes: int
    empty_weight_kg: int
    max_payload_kg: int
    max_takeoff_kg: int
    max_landing_kg: int
    fuel_capacity_kg: int
    fuel_density_kg_l: float
    reference_weight_kg: int
    burn_weight_exponent: float
    ceiling_ft: int
    default_altitude_ft: int
    default_payload_kg: int
    alternate_altitude_ft: int
    min_runway_ft: int
    piston: bool = False


AIRCRAFT = {
    aircraft.id: aircraft
    for aircraft in (
        Aircraft(
            id="C172", name="Cessna 172S", crosswind_limit_kt=15,
            cruise_tas_kt=120, climb_tas_kt=80, descent_tas_kt=110,
            climb_rate_fpm=500, descent_rate_fpm=500,
            cruise_burn_kgh=24, climb_burn_kgh=34, descent_burn_kgh=18, holding_burn_kgh=20,
            taxi_fuel_kg=4, reserve_minutes=45,
            empty_weight_kg=767, max_payload_kg=390, max_takeoff_kg=1157, max_landing_kg=1157,
            fuel_capacity_kg=144, fuel_density_kg_l=0.72,
            reference_weight_kg=1100, burn_weight_exponent=0.3,
            ceiling_ft=14000, default_altitude_ft=7500, default_payload_kg=170,
            alternate_altitude_ft=6500, min_runway_ft=2000, piston=True,
        ),
        Aircraft(
            id="A320", name="Airbus A320", crosswind_limit_kt=38,
            cruise_tas_kt=450, climb_tas_kt=380, descent_tas_kt=340,
            climb_rate_fpm=2000, descent_rate_fpm=1800,
            cruise_burn_kgh=2450, climb_burn_kgh=4800, descent_burn_kgh=800, holding_burn_kgh=2200,
            taxi_fuel_kg=200, reserve_minutes=30,
            empty_weight_kg=42600, max_payload_kg=19900, max_takeoff_kg=78000, max_landing_kg=66000,
            fuel_capacity_kg=19000, fuel_density_kg_l=0.785,
            reference_weight_kg=68000, burn_weight_exponent=0.7,
            ceiling_ft=39800, default_altitude_ft=35000, default_payload_kg=15000,
            alternate_altitude_ft=20000, min_runway_ft=6500,
        ),
        Aircraft(
            id="B738", name="Boeing 737-800", crosswind_limit_kt=33,
            cruise_tas_kt=453, climb_tas_kt=385, descent_tas_kt=340,
            climb_rate_fpm=2000, descent_rate_fpm=1800,
            cruise_burn_kgh=2500, climb_burn_kgh=4900, descent_burn_kgh=820, holding_burn_kgh=2250,
            taxi_fuel_kg=200, reserve_minutes=30,
            empty_weight_kg=41413, max_payload_kg=21319, max_takeoff_kg=79016, max_landing_kg=66361,
            fuel_capacity_kg=20894, fuel_density_kg_l=0.785,
            reference_weight_kg=69000, burn_weight_exponent=0.7,
            ceiling_ft=41000, default_altitude_ft=35000, default_payload_kg=15500,
            alternate_altitude_ft=20000, min_runway_ft=6500,
        ),
    )
}


def wind_components(
    direction_true: float, speed_kt: float, runway_true: float
) -> tuple[float, float]:
    """Return (headwind, crosswind). Negative headwind is a tailwind; positive crosswind is from the right."""
    angle = math.radians(direction_true - runway_true)
    return speed_kt * math.cos(angle), speed_kt * math.sin(angle)


def _tenth(value: float) -> float:
    return round(value, 1) + 0.0


def analyse_runways(runways: list[dict], wind: Wind | None, ils_status: str | None) -> dict:
    directional = wind is not None and wind.direction_deg is not None
    results = []
    for runway in runways:
        for end in runway["ends"]:
            row = {
                "runway": end["ident"],
                "strip": runway["id"],
                "heading_true": end["heading_true"],
                "heading_magnetic": end["heading_magnetic"],
                "length_ft": runway["length_ft"],
                "ils": end["ils"],
                "ils_verified": end["ils_verified"],
                "headwind_kt": None,
                "tailwind_kt": None,
                "crosswind_kt": None,
                "crosswind_from": None,
                "gust_crosswind_kt": None,
                "max_crosswind_kt": None,
                "below_ils_capability": (
                    None if ils_status is None
                    else REQUIRED_ILS_RANK[ils_status] > ILS_RANK[end["ils"]]
                ),
                "best": False,
            }
            if wind is not None:
                peak = max(wind.speed_kt, wind.gust_kt or 0)
                row["max_crosswind_kt"] = _tenth(peak)
            if directional:
                head, cross = wind_components(
                    wind.direction_deg, wind.speed_kt, end["heading_true"]
                )
                _, peak_cross = wind_components(wind.direction_deg, peak, end["heading_true"])
                side = "right" if cross > 0 else "left"
                row.update(
                    headwind_kt=_tenth(head),
                    tailwind_kt=_tenth(max(0.0, -head)),
                    crosswind_kt=_tenth(abs(cross)),
                    crosswind_from=side if abs(cross) >= 0.05 else None,
                    gust_crosswind_kt=_tenth(abs(peak_cross)) if wind.gust_kt else None,
                    max_crosswind_kt=_tenth(abs(peak_cross)),
                )
            elif wind is not None and wind.calm:
                row.update(headwind_kt=0.0, tailwind_kt=0.0, crosswind_kt=0.0)
            results.append(row)

    if wind is None or not results:
        return {"runways": results, "best_runway": None, "basis": "Wind not reported"}

    def capability(row: dict) -> tuple[int, int]:
        return ILS_RANK[row["ils"]], row["length_ft"]

    if directional:
        best = max(results, key=lambda row: (round(row["headwind_kt"]), *capability(row)))
        basis = "Greatest headwind, then ILS category and length"
    else:
        best = max(results, key=capability)
        basis = f"Wind {'calm' if wind.calm else 'variable'}: chosen on ILS category and length only"
    best["best"] = True
    return {"runways": results, "best_runway": best["runway"], "basis": basis}


def analyse_forecast(
    taf: DecodedTaf | None, runways: list[dict], longer: DecodedTaf | None = None
) -> list[dict]:
    """Each stretch of the TAF with the states it allows and the best runway in each.

    After the TAF ends, an earlier but longer one fills in, marked with `longer`.
    """
    if taf is None:
        return []
    results = []
    parts = [(taf, *segment) for segment in forecast_segments(taf)]
    if adds_hours(longer, taf):
        parts += [
            (longer, max(start, taf.valid_to), end, states)
            for start, end, states in forecast_segments(longer) if end > taf.valid_to
        ]
    for source, start, end, states in parts:
        rows = []
        for state in states:
            analysis = analyse_runways(runways, state.wind, state.ils_status)["runways"]
            rows.append({**state.model_dump(), "runway": next((row for row in analysis if row["best"]), None)})
        results.append({
            "from": start, "to": end, "states": rows,
            "longer": source is not taf, "issued_at": source.issued_at,
        })
    return results


def pressure_altitude(elevation_ft: float, qnh_hpa: float) -> float:
    return elevation_ft + (STANDARD_PRESSURE_HPA - qnh_hpa) * FEET_PER_HPA


def density_altitude(pressure_altitude_ft: float, oat_c: float) -> float:
    isa_c = 15 - ISA_LAPSE_C_PER_1000FT * pressure_altitude_ft / 1000
    return pressure_altitude_ft + 118.8 * (oat_c - isa_c)


def cloud_base_agl(temperature_c: float, dewpoint_c: float) -> float:
    return max(0.0, (temperature_c - dewpoint_c) / 2.5 * 1000)


def relative_humidity(temperature_c: float, dewpoint_c: float) -> float:
    def vapour_pressure(t: float) -> float:
        return math.exp(17.625 * t / (243.04 + t))

    return min(100.0, 100 * vapour_pressure(dewpoint_c) / vapour_pressure(temperature_c))


def fog_risk(metar: DecodedMetar) -> dict:
    present = any(
        "FG" in w.phenomena and not w.recent and not w.vicinity for w in metar.weather
    )
    spread = (
        None if metar.temperature_c is None or metar.dewpoint_c is None
        else metar.temperature_c - metar.dewpoint_c
    )
    wind = metar.wind.speed_kt if metar.wind else None
    at_risk = None if spread is None or wind is None else spread <= 2 and wind <= 6
    if present:
        level, detail = "ACTIVE", "Fog is being reported now"
    elif at_risk is None:
        level, detail = "UNKNOWN", "Temperature, dew point or wind not reported"
    elif at_risk:
        level, detail = "HIGH", f"Spread {spread}°C with {wind:g} kt wind"
    else:
        level, detail = "LOW", f"Spread {spread}°C with {wind:g} kt wind"
    return {"radiation_fog_risk": at_risk, "fog_present": present, "level": level, "detail": detail}


def airframe_icing_risk(metar: DecodedMetar) -> dict:
    temperature = metar.temperature_c
    if temperature is None:
        return {"level": "UNKNOWN", "detail": "Temperature not reported", "freezing_level_ft_agl": None}
    freezing_level = max(0, round(temperature / ISA_LAPSE_C_PER_1000FT * 1000, -2))
    current = [w for w in metar.weather if not w.recent]
    freezing_precipitation = any(
        w.descriptor == "FZ" and PRECIPITATION & set(w.phenomena) for w in current
    )
    moisture = any(
        (PRECIPITATION | {"FG", "BR"}) & set(w.phenomena) and not w.vicinity for w in current
    )
    if freezing_precipitation:
        level, detail = "SEVERE", "Freezing precipitation reported"
    elif -20 <= temperature <= 0 and moisture:
        level, detail = "HIGH", "Visible moisture at or below freezing at the surface"
    elif any(
        layer.convective or (layer.base_ft_agl or 0) >= freezing_level for layer in metar.clouds
    ):
        level, detail = "MODERATE", "Reported cloud reaches or may extend above the freezing level"
    else:
        level, detail = "LOW", "No reported cloud at or above the freezing level"
    return {"level": level, "detail": detail, "freezing_level_ft_agl": int(freezing_level)}


def carburettor_icing_risk(temperature_c: float, dewpoint_c: float) -> dict:
    humidity = relative_humidity(temperature_c, dewpoint_c)
    if -5 <= temperature_c <= 20 and humidity >= 80:
        level = "HIGH"
    elif -10 <= temperature_c <= 32 and humidity >= 60:
        level = "MODERATE"
    else:
        level = "LOW"
    return {"level": level, "relative_humidity_pct": round(humidity)}


def analyse_atmosphere(metar: DecodedMetar, elevation_ft: float) -> dict:
    result = {
        "pressure_altitude_ft": None, "density_altitude_ft": None, "isa_deviation_c": None,
        "estimated_cloud_base_ft_agl": None, "temperature_spread_c": None,
        "carburettor_icing": None,
        "fog": fog_risk(metar), "icing": airframe_icing_risk(metar),
    }
    temperature, dewpoint = metar.temperature_c, metar.dewpoint_c
    if metar.qnh_hpa is not None:
        altitude = pressure_altitude(elevation_ft, metar.qnh_hpa)
        result["pressure_altitude_ft"] = round(altitude)
        if temperature is not None:
            isa = 15 - ISA_LAPSE_C_PER_1000FT * altitude / 1000
            result["density_altitude_ft"] = round(density_altitude(altitude, temperature))
            result["isa_deviation_c"] = _tenth(temperature - isa)
    if temperature is not None and dewpoint is not None:
        result["temperature_spread_c"] = temperature - dewpoint
        result["estimated_cloud_base_ft_agl"] = round(cloud_base_agl(temperature, dewpoint))
        result["carburettor_icing"] = carburettor_icing_risk(temperature, dewpoint)
    return result


def great_circle_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (lat1, lon1, lat2, lon2))
    h = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    return 2 * EARTH_RADIUS_NM * math.asin(math.sqrt(h))


def airport_distance_nm(a: dict, b: dict) -> float:
    return great_circle_nm(a["latitude"], a["longitude"], b["latitude"], b["longitude"])


def initial_track(a: dict, b: dict) -> float:
    lat1, lon1, lat2, lon2 = map(
        math.radians, (a["latitude"], a["longitude"], b["latitude"], b["longitude"])
    )
    y = math.sin(lon2 - lon1) * math.cos(lat2)
    x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(lon2 - lon1)
    return math.degrees(math.atan2(y, x)) % 360


def longest_runway_ft(airport: dict) -> int:
    return max(runway["length_ft"] for runway in airport["runways"])


def nearest_alternate(
    destination: dict, departure: dict, airports: list[dict], aircraft: Aircraft
) -> dict:
    candidates = [
        airport for airport in airports
        if airport["icao"] not in {destination["icao"], departure["icao"]}
        and longest_runway_ft(airport) >= aircraft.min_runway_ft
    ]
    return min(candidates, key=lambda airport: airport_distance_nm(destination, airport))


def _margin(value: float | None, minimum: float, full: float) -> float:
    if value is None:
        return 1.0
    return max(0.0, min(1.0, (value - minimum) / (full - minimum)))


def _landing_runway(rows: list[dict], crosswind_limit_kt: float, min_runway_ft: int) -> dict | None:
    usable = [
        row for row in rows
        if row["length_ft"] >= min_runway_ft
        and row["max_crosswind_kt"] is not None
        and row["max_crosswind_kt"] <= crosswind_limit_kt
        and (row["tailwind_kt"] or 0) <= MAX_TAILWIND_KT
    ]
    return max(
        usable,
        key=lambda row: (row["ils"] is not None, row["headwind_kt"] or 0, ILS_RANK[row["ils"]], row["length_ft"]),
        default=None,
    )


def assess_alternate(
    airport: dict, distance_nm: float, conditions: Conditions | None,
    crosswind_limit_kt: float, min_runway_ft: int,
    max_distance_nm: float = MAX_ALTERNATE_DISTANCE_NM, forecast: bool = False,
) -> dict:
    """Judge one set of conditions, either the current METAR or a state from the forecast."""
    report = "forecast" if forecast else "METAR"
    result = {
        "icao": airport["icao"], "name": airport["name"], "city": airport["city"],
        "distance_nm": _tenth(distance_nm), "status": "unknown", "score": None,
        "weather_margin_pct": None, "flight_category": None, "runway": None,
        "crosswind_kt": None, "ils": None, "ils_verified": False, "minima": None,
        "reasons": [], "cautions": [], "conditions": conditions,
        "basis": report.lower() if conditions else None, "arrival_at": None,
        "longer_forecast_at": None,
    }
    if longest_runway_ft(airport) < min_runway_ft:
        return {**result, "status": "unsuitable",
                "reasons": [f"No runway of at least {min_runway_ft:,} ft"]}
    if conditions is None:
        return {**result, "reasons": ["No current METAR"]}
    result["flight_category"] = conditions.flight_category
    missing = [
        name for name, value in (("wind", conditions.wind), ("visibility", conditions.visibility)) if value is None
    ]
    if missing:
        return {**result, "reasons": [f"{report[0].upper()}{report[1:]} does not report {' or '.join(missing)}"]}

    rows = analyse_runways(airport["runways"], conditions.wind, conditions.ils_status)["runways"]
    runway = _landing_runway(rows, crosswind_limit_kt, min_runway_ft)
    reasons = []
    if runway is None:
        runway = min(
            (row for row in rows if row["length_ft"] >= min_runway_ft),
            key=lambda row: (row["max_crosswind_kt"], row["tailwind_kt"] or 0),
        )
        reasons.append(f"No runway within the {crosswind_limit_kt:g} kt crosswind limit")
    minima = ALTERNATE_MINIMA[runway["ils"] is not None]
    visibility, ceiling = conditions.visibility.meters, conditions.ceiling_ft_agl
    if visibility < minima["visibility_m"]:
        reasons.append(f"Visibility {visibility:,} m is below {minima['visibility_m']:,} m")
    if ceiling is not None and ceiling < minima["ceiling_ft"]:
        reasons.append(f"Ceiling {ceiling:,} ft is below {minima['ceiling_ft']:,} ft")

    margin = min(
        _margin(visibility, minima["visibility_m"], FULL_MARGIN["visibility_m"]),
        _margin(ceiling, minima["ceiling_ft"], FULL_MARGIN["ceiling_ft"]),
        max(0.0, 1 - runway["max_crosswind_kt"] / crosswind_limit_kt),
    )
    proximity = max(0.0, 1 - distance_nm / max_distance_nm)
    cautions = [
        f"{weather.description} {'forecast' if forecast else 'reported'}" for weather in conditions.weather
        if not weather.recent and (weather.descriptor == "TS" or "FG" in weather.phenomena)
    ]
    return {
        **result,
        "status": "unsuitable" if reasons else "suitable",
        "score": round(50 * proximity + 50 * margin),
        "weather_margin_pct": round(100 * margin),
        "runway": runway["runway"],
        "crosswind_kt": runway["max_crosswind_kt"],
        "ils": runway["ils"],
        "ils_verified": runway["ils_verified"],
        "minima": minima,
        "reasons": reasons,
        "cautions": cautions,
    }


def assess_on_arrival(
    airport: dict, distance_nm: float, metar: DecodedMetar | None, taf: DecodedTaf | None,
    now: datetime, arrival: datetime, *limits, longer: DecodedTaf | None = None,
) -> dict:
    """Judge the worst weather forecast within an hour of arrival, or the current METAR without a forecast."""
    current = assess_alternate(airport, distance_nm, metar, *limits)
    states, used = [], None
    start, end = max(now, arrival - ARRIVAL_WINDOW), arrival + ARRIVAL_WINDOW
    if taf and taf.valid_from and taf.valid_to:
        extended = adds_hours(longer, taf)
        if taf.valid_from <= arrival <= taf.valid_to:
            used = taf
        elif extended and taf.valid_to < arrival <= longer.valid_to:
            used = longer
        if used and start < taf.valid_to:
            states += expected_conditions(taf, max(start, taf.valid_from), min(end, taf.valid_to))
        if used and extended and end > taf.valid_to:
            states += expected_conditions(longer, max(start, taf.valid_to), min(end, longer.valid_to))
    if not states:
        if current["conditions"] and arrival - now > METAR_OUTLOOK:
            unknown = assess_alternate(airport, distance_nm, None, *limits)
            if unknown["status"] == "unknown":
                unknown["reasons"] = ["No forecast for the arrival time, and it is too far ahead to use the current METAR"]
            return {**unknown, "arrival_at": arrival}
        if current["conditions"]:
            current["cautions"] = [*current["cautions"], "No forecast for the arrival time; using the current METAR"]
        else:
            current["reasons"] = ["No current METAR, and no forecast for the arrival time"]
        return {**current, "arrival_at": arrival}

    order = {"unsuitable": 0, "unknown": 1, "suitable": 2}
    results = [assess_alternate(airport, distance_nm, state, *limits, forecast=True) for state in states]
    worst = min(results, key=lambda r: (order[r["status"]], r["score"] or 0))
    worst["cautions"] = list(dict.fromkeys(text for result in results for text in result["cautions"]))
    if worst["status"] == "suitable" and current["status"] == "unsuitable":
        worst["cautions"].append("Below limits now, but forecast to improve")
    return {**worst, "arrival_at": arrival, "longer_forecast_at": longer.issued_at if used is longer else None}


def rank_alternates(
    destination: dict, airports: list[dict], reports: dict[str, DecodedMetar],
    crosswind_limit_kt: float, min_runway_ft: int = 0,
    max_distance_nm: float = MAX_ALTERNATE_DISTANCE_NM, exclude: frozenset[str] = frozenset(),
    forecasts: dict[str, DecodedTaf] | None = None,
    longer_forecasts: dict[str, DecodedTaf] | None = None, now: datetime | None = None,
    arrival_at: Callable[[dict, float], datetime] | None = None,
) -> list[dict]:
    """Suitable airports first by score, then those without weather, then unsuitable ones by distance.

    With `arrival_at`, each airport is judged on the forecast for the time the flight would reach it.
    """
    results = []
    limits = (crosswind_limit_kt, min_runway_ft, max_distance_nm)
    for airport in airports:
        if airport["icao"] == destination["icao"] or airport["icao"] in exclude:
            continue
        distance = airport_distance_nm(destination, airport)
        if distance > max_distance_nm:
            continue
        metar = reports.get(airport["icao"])
        if arrival_at is None:
            results.append(assess_alternate(airport, distance, metar, *limits))
        else:
            taf = (forecasts or {}).get(airport["icao"])
            results.append(assess_on_arrival(
                airport, distance, metar, taf, now, arrival_at(airport, distance), *limits,
                longer=(longer_forecasts or {}).get(airport["icao"]),
            ))
    order = {"suitable": 0, "unknown": 1, "unsuitable": 2}
    results.sort(key=lambda r: (
        order[r["status"]],
        -r["score"] if r["status"] == "suitable" else 0,
        r["distance_nm"],
    ))
    return results


def leg_profile(
    aircraft: Aircraft, distance_nm: float, altitude_ft: float,
    departure_ft: float, arrival_ft: float,
) -> dict:
    """Still-air climb, cruise and descent at reference weight, lowering cruise if the leg is short."""

    def climb_descent(level: float) -> tuple[float, float, float]:
        climb_h = max(0.0, level - departure_ft) / aircraft.climb_rate_fpm / 60
        descent_h = max(0.0, level - arrival_ft) / aircraft.descent_rate_fpm / 60
        return (
            climb_h, descent_h,
            climb_h * aircraft.climb_tas_kt + descent_h * aircraft.descent_tas_kt,
        )

    level = altitude_ft
    climb_h, descent_h, covered = climb_descent(level)
    if covered > distance_nm:
        low, high = min(departure_ft, arrival_ft), altitude_ft
        for _ in range(40):
            level = (low + high) / 2
            if climb_descent(level)[2] > distance_nm:
                high = level
            else:
                low = level
        level = low
        climb_h, descent_h, covered = climb_descent(level)
    cruise_h = max(0.0, distance_nm - covered) / aircraft.cruise_tas_kt
    return {
        "altitude_ft": level,
        "hours": climb_h + cruise_h + descent_h,
        "fuel_kg": (
            climb_h * aircraft.climb_burn_kgh
            + cruise_h * aircraft.cruise_burn_kgh
            + descent_h * aircraft.descent_burn_kgh
        ),
    }


def plan_flight(
    aircraft: Aircraft, departure: dict, destination: dict, alternate: dict,
    altitude_ft: int, payload_kg: float,
) -> dict:
    distance = airport_distance_nm(departure, destination)
    alternate_distance = airport_distance_nm(destination, alternate)
    trip = leg_profile(
        aircraft, distance, altitude_ft, departure["elevation_ft"], destination["elevation_ft"]
    )
    diversion = leg_profile(
        aircraft, alternate_distance, min(altitude_ft, aircraft.alternate_altitude_ft),
        destination["elevation_ft"], alternate["elevation_ft"],
    )
    holding = aircraft.holding_burn_kgh * aircraft.reserve_minutes / 60

    factor = 1.0
    for _ in range(25):
        trip_fuel = trip["fuel_kg"] * factor
        alternate_fuel = diversion["fuel_kg"] * factor
        reserve_fuel = holding * factor
        contingency_fuel = trip_fuel * CONTINGENCY_RATE
        takeoff_fuel = trip_fuel + contingency_fuel + alternate_fuel + reserve_fuel
        takeoff_weight = aircraft.empty_weight_kg + payload_kg + takeoff_fuel
        # Bounded so an infeasible request still converges to a reportable result.
        ratio = min(takeoff_weight, aircraft.max_takeoff_kg * 1.5) / aircraft.reference_weight_kg
        factor = ratio ** aircraft.burn_weight_exponent

    block_fuel = takeoff_fuel + aircraft.taxi_fuel_kg
    landing_weight = takeoff_weight - trip_fuel

    problems, notes = [], []
    if payload_kg > aircraft.max_payload_kg:
        problems.append(f"Payload exceeds the {aircraft.max_payload_kg:,} kg maximum")
    if block_fuel > aircraft.fuel_capacity_kg:
        problems.append(f"Block fuel exceeds the {aircraft.fuel_capacity_kg:,} kg tank capacity")
    if takeoff_weight > aircraft.max_takeoff_kg:
        problems.append(f"Take-off weight exceeds the {aircraft.max_takeoff_kg:,} kg maximum")
    if landing_weight > aircraft.max_landing_kg:
        problems.append(f"Landing weight exceeds the {aircraft.max_landing_kg:,} kg maximum")
    if altitude_ft > aircraft.ceiling_ft:
        problems.append(f"Cruise altitude is above the {aircraft.ceiling_ft:,} ft ceiling")
    for airport in (departure, destination, alternate):
        if longest_runway_ft(airport) < aircraft.min_runway_ft:
            problems.append(f"{airport['icao']} runway is shorter than {aircraft.min_runway_ft:,} ft")
    if trip["altitude_ft"] < altitude_ft - 1:
        notes.append(
            f"Leg too short to reach the requested altitude; planned to {trip['altitude_ft']:,.0f} ft"
        )
    notes.append("Still-air estimate: no enroute wind, routing or approach allowance")

    fuel = {
        "taxi": round(aircraft.taxi_fuel_kg),
        "trip": round(trip_fuel),
        "contingency": round(contingency_fuel),
        "alternate": round(alternate_fuel),
        "final_reserve": round(reserve_fuel),
    }
    if aircraft.piston:
        fuel = {
            "taxi": _tenth(aircraft.taxi_fuel_kg),
            "trip": _tenth(trip_fuel),
            "contingency": _tenth(contingency_fuel),
            "alternate": _tenth(alternate_fuel),
            "final_reserve": _tenth(reserve_fuel),
        }
    block = _tenth(sum(fuel.values())) if aircraft.piston else sum(fuel.values())
    return {
        "aircraft": aircraft.id,
        "departure": departure["icao"],
        "destination": destination["icao"],
        "alternate": alternate["icao"],
        "distance_nm": _tenth(distance),
        "alternate_distance_nm": _tenth(alternate_distance),
        "initial_track_true": round(initial_track(departure, destination)) % 360,
        "cruise_altitude_ft": altitude_ft,
        "planned_altitude_ft": round(trip["altitude_ft"]),
        "ete_minutes": round(trip["hours"] * 60),
        "reserve_minutes": aircraft.reserve_minutes,
        "fuel_kg": {**fuel, "block": block},
        "block_fuel_litres": round(block / aircraft.fuel_density_kg_l),
        "weights_kg": {
            "takeoff": round(takeoff_weight),
            "landing": round(landing_weight),
            "max_takeoff": aircraft.max_takeoff_kg,
            "max_landing": aircraft.max_landing_kg,
        },
        "feasible": not problems,
        "problems": problems,
        "notes": notes,
    }


def aircraft_presets() -> list[dict]:
    return [asdict(aircraft) for aircraft in AIRCRAFT.values()]
