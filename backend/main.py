import asyncio
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path as FilePath
from typing import Annotated, Literal

import httpx
from fastapi import FastAPI, HTTPException, Path, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import AwareDatetime, BaseModel, Field, StringConstraints

from .cache import TTLCache
from .calculations import (
    AIRCRAFT, ALTERNATE_MINIMA, MAX_ALTERNATE_DISTANCE_NM, Aircraft, aircraft_presets, airport_distance_nm,
    analyse_atmosphere, analyse_forecast, analyse_runways, leg_profile, nearest_alternate, plan_flight, rank_alternates,
)
from .metar_parser import DecodedMetar, DecodedTaf, decode_metar, decode_taf

ROOT = FilePath(__file__).resolve().parent
API_BASE = "https://aviationweather.gov/api/data"
LIVE_TTL = 300
FALLBACK_TTL = 30
LONGER_FORECAST_TTL = 1800
LONGER_FORECAST_HOURS = (23, 17, 11, 5)  # UTC hours when Indian airports may issue a 30-hour TAF
UPSTREAM_TIMEOUT = httpx.Timeout(5.0, connect=4.0)
UPSTREAM_ATTEMPTS = 2
UPSTREAM_DEADLINE_SECONDS = 12.0

logger = logging.getLogger("aerobrief")
cache = TTLCache()
# The last answer for each product and station, kept for when the service fails. None means no report was issued.
last_reports: dict[tuple[str, str], tuple[str | None, datetime]] = {}
OLDEST_USABLE_METAR = timedelta(hours=3)
LATEST_DEPARTURE = timedelta(hours=48)
HISTORY_HOURS = 12
# Past reports received for each station, by observation time, and when the service last answered.
last_history: dict[str, tuple[dict[datetime, DecodedMetar], datetime]] = {}

DATASET = json.loads((ROOT / "data" / "airports.json").read_text(encoding="utf-8"))
SAMPLES = json.loads((ROOT / "data" / "samples.json").read_text(encoding="utf-8"))
SCENARIOS = json.loads((ROOT / "data" / "scenarios.json").read_text(encoding="utf-8"))
AIRPORTS = DATASET["airports"]
AIRPORT_INDEX = {
    code: airport for airport in AIRPORTS for code in (airport["icao"], *airport["aliases"])
}

Icao = Annotated[
    str, StringConstraints(strip_whitespace=True, to_upper=True, pattern=r"^[A-Za-z]{4}$")
]


def parse_origins(value: str) -> list[str]:
    """Read a comma-separated list of origins, such as "https://a.example,https://b.example"."""
    return [origin.strip().rstrip("/") for origin in value.split(",") if origin.strip()]


def configure_cors(application: FastAPI, origins: list[str]) -> None:
    """The bundled frontend is same-origin, so other origins get access only when listed."""
    if origins:
        application.add_middleware(
            CORSMiddleware,
            allow_origins=origins,
            allow_methods=["GET", "POST"],
            allow_headers=["Content-Type"],
            allow_credentials=False,
            max_age=600,
        )


class FrontendFiles(StaticFiles):
    """Make browsers revalidate, so a new release never mixes with cached files from the old one."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


class UpstreamError(Exception):
    pass


class FlightPlanRequest(BaseModel):
    aircraft: Literal["C172", "A320", "B738"]
    departure: Icao
    destination: Icao
    alternate: Icao | None = Field(None, description="Chosen from the weather on arrival if omitted")
    altitude_ft: int = Field(ge=1000, le=45000)
    payload_kg: float = Field(ge=0, le=100000)
    sample: bool = Field(False, description="Choose the alternate from built-in sample data")
    departure_at: AwareDatetime | None = Field(None, description="Now if omitted or already past")


class AlternatesRequest(BaseModel):
    destination: Icao
    crosswind_limit_kt: float = Field(gt=0, le=60)
    departure: Icao | None = Field(None, description="Excluded from the results")
    aircraft: Literal["C172", "A320", "B738"] | None = Field(
        None, description="Applies its minimum runway length, and judges weather at its arrival time"
    )
    altitude_ft: int | None = Field(
        None, ge=1000, le=45000, description="Cruise altitude; the aircraft's usual one if omitted"
    )
    max_distance_nm: float = Field(MAX_ALTERNATE_DISTANCE_NM, gt=0, le=MAX_ALTERNATE_DISTANCE_NM)
    sample: bool = False
    departure_at: AwareDatetime | None = Field(None, description="Now if omitted or already past")


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with httpx.AsyncClient(
        timeout=UPSTREAM_TIMEOUT,
        limits=httpx.Limits(max_connections=10, max_keepalive_connections=5),
        follow_redirects=True,
    ) as client:
        app.state.http = client
        yield


app = FastAPI(
    title="AeroBrief",
    description="Live flight dispatch, METAR/TAF decoding and approach minima. Not for operational use.",
    version="3.0.0",
    lifespan=lifespan,
)
configure_cors(app, parse_origins(os.getenv("ALLOWED_ORIGINS", "")))


def find_airport(icao: str) -> dict:
    airport = AIRPORT_INDEX.get(icao.upper())
    if airport is None:
        raise HTTPException(404, f"{icao.upper()} is not in the AeroBrief airport dataset")
    return airport


async def request_with_retry(url: str, params: dict) -> httpx.Response:
    """Ask again when the service does not answer or has a server error; most such failures are brief."""
    for attempt in range(1, UPSTREAM_ATTEMPTS + 1):
        final = attempt == UPSTREAM_ATTEMPTS
        try:
            response = await app.state.http.get(url, params=params)
        except httpx.TransportError:
            if final:
                raise
        else:
            if final or response.status_code < 500:
                return response


async def ask_service(product: Literal["metar", "taf"], params: dict) -> str:
    """The service's raw text, or an empty string if it has no report."""
    try:
        async with asyncio.timeout(UPSTREAM_DEADLINE_SECONDS):
            response = await request_with_retry(f"{API_BASE}/{product}", params)
        response.raise_for_status()
    except (httpx.HTTPError, TimeoutError) as error:
        raise UpstreamError(f"{product} request failed: {type(error).__name__}") from error
    return "" if response.status_code == 204 else response.text.strip()


def split_reports(product: Literal["metar", "taf"], text: str) -> list[str]:
    pattern = r"^(?:METAR|SPECI)\s" if product == "metar" else r"^TAF\s"
    blocks = (" ".join(block.split()) for block in re.split(rf"(?m)(?={pattern})", text))
    return [block for block in blocks if re.match(pattern, block)]


async def fetch_reports(
    product: Literal["metar", "taf"], stations: list[str], at: datetime | None = None
) -> dict[str, str]:
    """Fetch raw reports keyed by station, newest or as they stood `at` a time. Stations without one are omitted."""
    params = {"ids": ",".join(stations), "format": "raw"}
    if at:
        params["date"] = f"{at:%Y-%m-%dT%H:%M:%SZ}"
    answer = await ask_service(product, params)
    if not answer:
        if at is None:
            remember(product, stations, {})
        return {}

    reports: dict[str, str] = {}
    for text in split_reports(product, answer):
        station = next((s for s in stations if re.search(rf"\b{s}\b", text[:24])), None)
        if station:
            reports.setdefault(station, text)
    if not reports:
        raise UpstreamError(f"{product} response was not recognised")
    if at is None:
        reports = keep_newest(product, reports)
        remember(product, stations, reports)
    return reports


def issue_time(raw: str) -> datetime | None:
    try:
        return decode_taf(raw).issued_at if raw.startswith("TAF") else decode_metar(raw).observed_at
    except ValueError:
        return None


def is_older(raw: str, other: str | None) -> bool:
    mine, theirs = issue_time(raw), issue_time(other) if other else None
    return bool(mine and theirs and mine < theirs)


def keep_newest(product: str, reports: dict[str, str]) -> dict[str, str]:
    """The service sometimes answers with an old report, so never go back from one already received."""
    kept = {}
    for station, raw in reports.items():
        known, _ = last_reports.get((product, station), (None, None))
        if is_older(raw, known):
            logger.warning("%s: ignored an old %s: %s", station, product, raw[:32])
        kept[station] = known if is_older(raw, known) else raw
    return kept


def remember(product: str, stations: list[str], reports: dict[str, str]) -> None:
    now = datetime.now(timezone.utc)
    for station in stations:
        last_reports[product, station] = reports.get(station), now


def recall(product: str, stations: list[str]) -> tuple[dict[str, str], datetime] | None:
    """The last real reports and when the oldest was received, or None if any station was never answered for."""
    found = {station: last_reports.get((product, station)) for station in stations}
    if None in found.values():
        return None
    return (
        {station: raw for station, (raw, _) in found.items() if raw},
        min(received for _, received in found.values()),
    )


def build_briefing(
    airport: dict, raw_metar: str | None, raw_taf: str | None, source: str, notices: list[str],
    delayed_since: datetime | None = None, longer_taf: DecodedTaf | None = None,
    reference: datetime | None = None,
) -> dict:
    metar = taf = None
    if raw_metar:
        try:
            metar = decode_metar(raw_metar, reference)
        except ValueError:
            logger.exception("Could not decode METAR %r", raw_metar)
            notices.append("The METAR could not be decoded; see the raw report.")
    else:
        notices.append("No current METAR is available for this station.")
    if raw_taf:
        try:
            taf = decode_taf(raw_taf, reference)
        except ValueError:
            logger.exception("Could not decode TAF %r", raw_taf)
            notices.append("The TAF could not be decoded; see the raw report.")

    return {
        "airport": airport,
        "source": source,
        "delayed_since": delayed_since,
        "fetched_at": datetime.now(timezone.utc),
        "notices": notices,
        "raw": {"metar": raw_metar, "taf": raw_taf},
        "metar": metar,
        "taf": taf,
        "runway_analysis": analyse_runways(
            airport["runways"], metar.wind if metar else None, metar.ils_status if metar else None
        ),
        "forecast": analyse_forecast(taf, airport["runways"], longer_taf),
        "atmosphere": analyse_atmosphere(metar, airport["elevation_ft"]) if metar else None,
    }


def sample_briefing(airport: dict, notice: str) -> dict:
    sample = SAMPLES[airport["icao"]]
    return build_briefing(airport, sample["metar"], sample["taf"], "sample", [notice])


INDIA_OFFSET = timedelta(hours=5, minutes=30)


def both_times(time: datetime) -> str:
    return f"{time + INDIA_OFFSET:%H:%M} IST ({time:%H:%M} UTC)"


def has_expired(raw_taf: str) -> bool:
    try:
        valid_to = decode_taf(raw_taf).valid_to
    except ValueError:
        return True
    return valid_to is None or valid_to <= datetime.now(timezone.utc)


async def load_weather(airport: dict) -> tuple[dict, float]:
    icao = airport["icao"]
    metars, tafs, longer = await asyncio.gather(
        fetch_reports("metar", [icao]), fetch_reports("taf", [icao]), longer_forecasts(), return_exceptions=True
    )
    for result in (metars, tafs, longer):
        if isinstance(result, UpstreamError):
            logger.warning("%s: %s", icao, result)
        elif isinstance(result, BaseException):
            raise result
    notices, ttl, delayed_since = [], LIVE_TTL, None
    if isinstance(metars, UpstreamError):
        recalled = recall("metar", [icao])
        if recalled is None:
            notice = "Live weather is unreachable. Showing built-in sample data, not current conditions."
            return sample_briefing(airport, notice), FALLBACK_TTL
        metars, delayed_since = recalled
        ttl = FALLBACK_TTL
        notices.append(
            f"The weather service is not responding. Showing the last real report, received at {both_times(delayed_since)}."
        )

    if isinstance(tafs, UpstreamError):
        ttl = FALLBACK_TTL
        recalled = recall("taf", [icao])
        tafs = {}
        if recalled and icao in recalled[0] and not has_expired(recalled[0][icao]):
            tafs = recalled[0]
            notices.append(f"The forecast is the last one received, at {both_times(recalled[1])}.")
        else:
            notices.append("The TAF service is unreachable; showing the METAR only.")
    elif icao not in tafs:
        notices.append("No current TAF is available for this station.")
    raw_taf, longer_taf = tafs.get(icao), longer.get(icao)
    if raw_taf and is_older(raw_taf, longer_taf):
        # The service answered with an old TAF, so use the newer one from the last long round and ask again soon.
        raw_taf, ttl = longer_taf, FALLBACK_TTL
    return build_briefing(
        airport, metars.get(icao), raw_taf, "live", notices, delayed_since,
        decode_forecasts({icao: longer_taf}).get(icao) if longer_taf else None,
    ), ttl


async def fetch_history(icao: str) -> dict[datetime, DecodedMetar]:
    """One station's METARs since the start of the first hour shown, keyed by observation time."""
    answer = await ask_service("metar", {"ids": icao, "format": "raw", "hours": HISTORY_HOURS + 1})
    reports = [text for text in split_reports("metar", answer) if re.search(rf"\b{icao}\b", text[:24])]
    if answer and not reports:
        raise UpstreamError("past metar response was not recognised")
    found: dict[datetime, DecodedMetar] = {}
    for raw in reports:
        try:
            metar = decode_metar(raw)
        except ValueError:
            logger.exception("Could not decode past METAR %r", raw)
            continue
        # A correction replaces the report it corrects.
        if metar.observed_at and (metar.observed_at not in found or re.search(r"\bCOR\b", raw)):
            found[metar.observed_at] = metar
    return found


async def load_history(airport: dict) -> tuple[dict, float]:
    """Real reports only: a missing hour stays missing, and an outage leaves those already received."""
    icao = airport["icao"]
    now = datetime.now(timezone.utc)
    start = now.replace(minute=0, second=0, microsecond=0) - timedelta(hours=HISTORY_HOURS)
    known, answered_at = last_history.get(icao, ({}, None))
    delayed_since, ttl = None, LIVE_TTL
    try:
        # The service sometimes leaves out reports it gave before, so keep those.
        known, answered_at = {**known, **await fetch_history(icao)}, now
    except UpstreamError as error:
        logger.warning("%s history: %s", icao, error)
        delayed_since, ttl = answered_at, FALLBACK_TTL
    known = {time: metar for time, metar in sorted(known.items()) if time >= start}
    if answered_at:
        last_history[icao] = known, answered_at
    return {
        "icao": icao, "source": "live", "available": answered_at is not None, "delayed_since": delayed_since,
        "from": start, "to": now,
        "observations": [
            {"observed_at": time, "wind": metar.wind, "visibility": metar.visibility} for time, metar in known.items()
        ],
    }, ttl


async def load_network() -> tuple[dict, float]:
    stations = [airport["icao"] for airport in AIRPORTS]
    try:
        reports = await fetch_reports("metar", stations)
        delayed_since, ttl = None, LIVE_TTL
    except UpstreamError as error:
        logger.warning("Network: %s", error)
        recalled = recall("metar", stations)
        if recalled is None:
            return sample_network(), FALLBACK_TTL
        (reports, delayed_since), ttl = recalled, FALLBACK_TTL
    return {"source": "live", "delayed_since": delayed_since, "reports": decode_reports(reports)}, ttl


def sample_network() -> dict:
    reports = {icao: sample["metar"] for icao, sample in SAMPLES.items()}
    return {"source": "sample", "delayed_since": None, "reports": decode_reports(reports)}


async def longer_forecasts() -> dict[str, str]:
    forecasts, _ = await cache.get_or_load("longer-forecasts", load_longer_forecasts)
    return forecasts


async def load_longer_forecasts() -> tuple[dict[str, str], float]:
    """Each airport's longest-lasting TAF from the last two rounds of 30-hour issues.

    Airports issue 9-hour TAFs in between, and those replace the longer ones as the newest.
    """
    stations = [airport["icao"] for airport in AIRPORTS]
    now = datetime.now(timezone.utc)
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    rounds = [
        start for day in (0, 1) for hour in LONGER_FORECAST_HOURS
        if (start := midnight - timedelta(days=day) + timedelta(hours=hour)) <= now
    ][:2]
    results = await asyncio.gather(
        *(fetch_reports("taf", stations, at=min(now, start + timedelta(hours=1))) for start in rounds),
        return_exceptions=True,
    )
    best: dict[str, tuple[datetime, str]] = {}
    ttl = LONGER_FORECAST_TTL
    for result in results:
        if isinstance(result, UpstreamError):
            logger.warning("Longer forecasts: %s", result)
            ttl = FALLBACK_TTL
            recalled = recall("longer-taf", stations)
            result = recalled[0] if recalled else {}
        elif isinstance(result, BaseException):
            raise result
        for icao, taf in decode_forecasts(result).items():
            if taf.valid_to and taf.valid_to > now and (icao not in best or taf.valid_to > best[icao][0]):
                best[icao] = taf.valid_to, result[icao]
    longest = {icao: raw for icao, (_, raw) in best.items()}
    if ttl == LONGER_FORECAST_TTL:
        remember("longer-taf", stations, longest)
    return longest, ttl


async def load_forecasts() -> tuple[dict[str, DecodedTaf], float]:
    stations = [airport["icao"] for airport in AIRPORTS]
    try:
        reports = await fetch_reports("taf", stations)
    except UpstreamError as error:
        logger.warning("Forecasts: %s", error)
        recalled = recall("taf", stations)
        return decode_forecasts(recalled[0]) if recalled else {}, FALLBACK_TTL
    return decode_forecasts(reports), LIVE_TTL


def decode_forecasts(raw_reports: dict[str, str]) -> dict[str, DecodedTaf]:
    decoded = {}
    for icao, raw in raw_reports.items():
        try:
            decoded[icao] = decode_taf(raw)
        except ValueError:
            logger.exception("Could not decode TAF %r", raw)
    return decoded


def decode_reports(raw_reports: dict[str, str]) -> dict[str, DecodedMetar]:
    decoded = {}
    for icao, raw in raw_reports.items():
        try:
            decoded[icao] = decode_metar(raw)
        except ValueError:
            logger.exception("Could not decode METAR %r", raw)
    return decoded


async def network_weather(sample: bool) -> dict:
    if sample:
        return sample_network()
    network, _ = await cache.get_or_load("network", load_network)
    return network


def weather_time(sample: bool) -> datetime:
    """The time to treat as now. Sample reports have fixed times, so sample flights start when they were made."""
    if sample:
        return max(metar.observed_at for metar in sample_network()["reports"].values())
    return datetime.now(timezone.utc)


def departure_delay(departure_at: datetime | None, sample: bool) -> timedelta:
    delay = max(timedelta(0), departure_at - weather_time(sample)) if departure_at else timedelta(0)
    if delay > LATEST_DEPARTURE:
        raise HTTPException(422, "Departure must be within 48 hours")
    return delay


async def network_forecasts(network: dict) -> tuple[dict[str, DecodedTaf], datetime]:
    """Forecasts to go with the network's METARs, and the time to treat as now."""
    if network["source"] == "sample":
        forecasts = decode_forecasts({icao: sample["taf"] for icao, sample in SAMPLES.items()})
        return forecasts, weather_time(sample=True)
    forecasts, _ = await cache.get_or_load("forecasts", load_forecasts)
    return forecasts, weather_time(sample=False)


@app.get("/api/health", tags=["system"])
async def health() -> dict:
    return {"status": "ok", "airports": len(AIRPORTS)}


@app.get("/api/airports", tags=["reference"])
async def airports() -> dict:
    return DATASET


@app.get("/api/aircraft", tags=["reference"])
async def aircraft() -> list[dict]:
    return aircraft_presets()


@app.get("/api/overview", tags=["weather"], summary="Current conditions at every airport")
async def overview(sample: bool = False) -> dict:
    network = await network_weather(sample)
    return {
        "source": network["source"],
        "delayed_since": network["delayed_since"],
        "stations": {
            icao: {
                "flight_category": metar.flight_category,
                "wind": metar.wind,
                "visibility": metar.visibility,
                "qnh_hpa": metar.qnh_hpa,
                "observed_at": metar.observed_at,
            }
            for icao, metar in network["reports"].items()
        },
    }


@app.get("/api/weather/{icao}", tags=["weather"], summary="Raw and decoded weather with analysis")
async def weather(
    icao: Annotated[str, Path(pattern=r"^[A-Za-z]{4}$", examples=["VIDP"])],
    sample: Annotated[bool, Query(description="Return built-in sample data")] = False,
) -> dict:
    airport = find_airport(icao)
    if sample:
        return {
            **sample_briefing(airport, "Sample mode is on. These are not current conditions."),
            "cached": False,
        }
    briefing, cached = await cache.get_or_load(
        f"weather:{airport['icao']}", lambda: load_weather(airport)
    )
    return {**briefing, "cached": cached}


@app.get("/api/weather/{icao}/history", tags=["weather"], summary="Wind and visibility over the last 12 hours")
async def weather_history(
    icao: Annotated[str, Path(pattern=r"^[A-Za-z]{4}$", examples=["VIDP"])],
) -> dict:
    airport = find_airport(icao)
    history, _ = await cache.get_or_load(f"history:{airport['icao']}", lambda: load_history(airport))
    return history


async def find_alternates(
    destination: dict, departure: dict | None, preset: Aircraft | None, altitude_ft: int | None,
    crosswind_limit_kt: float, max_distance_nm: float, sample: bool, delay: timedelta,
) -> tuple[list[dict], dict, datetime | None]:
    """Ranked alternates, the network weather used, and the arrival time at the destination if an aircraft is given."""
    network = await network_weather(sample)
    reports = network["reports"]
    if network["delayed_since"]:
        oldest = datetime.now(timezone.utc) - OLDEST_USABLE_METAR
        reports = {i: metar for i, metar in reports.items() if metar.observed_at and metar.observed_at >= oldest}
    arrival, timing = None, {}
    if preset:
        altitude = altitude_ft or preset.default_altitude_ft
        forecasts, now = await network_forecasts(network)
        longer = decode_forecasts(await longer_forecasts()) if network["source"] == "live" else {}
        for icao, taf in longer.items():
            newest = forecasts.get(icao)
            if newest and newest.issued_at and taf.issued_at and newest.issued_at < taf.issued_at:
                forecasts = {**forecasts, icao: taf}
        arrival = now + delay
        if departure and departure is not destination:
            arrival += timedelta(hours=leg_profile(
                preset, airport_distance_nm(departure, destination), altitude,
                departure["elevation_ft"], destination["elevation_ft"],
            )["hours"])

        def arrival_at(airport: dict, distance: float) -> datetime:
            diversion = leg_profile(
                preset, distance, min(altitude, preset.alternate_altitude_ft),
                destination["elevation_ft"], airport["elevation_ft"],
            )
            return arrival + timedelta(hours=diversion["hours"])

        timing = {"forecasts": forecasts, "longer_forecasts": longer, "now": now, "arrival_at": arrival_at}
    alternates = rank_alternates(
        destination, AIRPORTS, reports, crosswind_limit_kt,
        preset.min_runway_ft if preset else 0, max_distance_nm,
        frozenset({departure["icao"]} if departure else ()), **timing,
    )
    return alternates, network, arrival


@app.post("/api/flight-plan", tags=["planning"], summary="Distance, time and fuel estimate")
async def flight_plan(request: FlightPlanRequest) -> dict:
    preset = AIRCRAFT[request.aircraft]
    departure = find_airport(request.departure)
    destination = find_airport(request.destination)
    if departure is destination:
        raise HTTPException(422, "Departure and destination must be different airports")
    now = weather_time(request.sample)
    delay = departure_delay(request.departure_at, request.sample)

    def minimum_altitude(alternate: dict) -> int:
        return max(a["elevation_ft"] for a in (departure, destination, alternate)) + 1000

    def plan(alternate: dict) -> dict:
        return plan_flight(preset, departure, destination, alternate, request.altitude_ft, request.payload_kg)

    source = None
    if request.alternate:
        basis, alternate = "requested", find_airport(request.alternate)
        if alternate is destination:
            raise HTTPException(422, "The alternate must be different from the destination")
    else:
        ranked, network, _ = await find_alternates(
            destination, departure, preset, request.altitude_ft, preset.crosswind_limit_kt,
            MAX_ALTERNATE_DISTANCE_NM, request.sample, delay,
        )
        source = network["source"]
        suitable = [
            airport for airport in (AIRPORT_INDEX[a["icao"]] for a in ranked if a["status"] == "suitable")
            if request.altitude_ft >= minimum_altitude(airport)
        ]
        # A farther airport can score best yet need more fuel than the aircraft can carry.
        alternate = next((a for a in suitable if plan(a)["feasible"]), suitable[0] if suitable else None)
        basis = "weather" if alternate else "nearest"
        alternate = alternate or nearest_alternate(destination, departure, AIRPORTS, preset)
    if request.altitude_ft < minimum_altitude(alternate):
        raise HTTPException(
            422, f"Cruise altitude must be at least {minimum_altitude(alternate):,} ft on this route"
        )
    return {
        **plan(alternate),
        "alternate_auto_selected": request.alternate is None,
        "alternate_basis": basis,
        "alternate_weather_source": source,
        "weather_time": now,
        "departure_at": request.departure_at if delay else None,
    }


@app.post("/api/route/alternates", tags=["planning"], summary="Ranked alternates near a destination")
async def route_alternates(request: AlternatesRequest) -> dict:
    destination = find_airport(request.destination)
    alternates, network, arrival = await find_alternates(
        destination, find_airport(request.departure) if request.departure else None,
        AIRCRAFT[request.aircraft] if request.aircraft else None, request.altitude_ft,
        request.crosswind_limit_kt, request.max_distance_nm, request.sample,
        departure_delay(request.departure_at, request.sample),
    )
    return {
        "destination": destination["icao"],
        "source": network["source"],
        "delayed_since": network["delayed_since"],
        "destination_arrival_at": arrival,
        "crosswind_limit_kt": request.crosswind_limit_kt,
        "max_distance_nm": request.max_distance_nm,
        "minima": {"with_ils": ALTERNATE_MINIMA[True], "without_ils": ALTERNATE_MINIMA[False]},
        "alternates": alternates,
    }


def build_scenario(scenario: dict) -> dict:
    """A practice flight with fixed weather, decoded and planned like a live one but at its own time."""
    now = datetime.fromisoformat(scenario["time"])
    preset = AIRCRAFT[scenario["aircraft"]]
    stations = {
        icao: build_briefing(
            AIRPORT_INDEX[icao], raw["metar"], raw["taf"], "sample", [], reference=now
        )
        for icao, raw in scenario["reports"].items()
    }
    departure, destination, alternate = (
        AIRPORT_INDEX[scenario[role]] for role in ("departure", "destination", "alternate")
    )
    plan = plan_flight(
        preset, departure, destination, alternate, preset.default_altitude_ft, preset.default_payload_kg
    )
    options = [AIRPORT_INDEX[choice["alternate"]] for choice in scenario["choices"] if "alternate" in choice]
    arrival = now + timedelta(minutes=plan["ete_minutes"])
    alternates = rank_alternates(
        destination, options, {icao: station["metar"] for icao, station in stations.items()},
        preset.crosswind_limit_kt, preset.min_runway_ft,
        forecasts={icao: station["taf"] for icao, station in stations.items()}, now=now,
        arrival_at=lambda airport, distance: arrival + timedelta(hours=leg_profile(
            preset, distance, preset.alternate_altitude_ft, destination["elevation_ft"], airport["elevation_ft"],
        )["hours"]),
    )
    return {
        **{key: value for key, value in scenario.items() if key not in {"reports", "answer"}},
        "plan": plan, "stations": stations, "alternates": alternates,
    }


@app.get("/api/scenarios", tags=["training"], summary="Practice flights with fixed weather")
async def scenarios() -> list[dict]:
    return [build_scenario(scenario) for scenario in SCENARIOS]


app.mount("/", FrontendFiles(directory=ROOT.parent / "frontend", html=True), name="frontend")
