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
from pydantic import BaseModel, Field, StringConstraints

from .cache import TTLCache
from .calculations import (
    AIRCRAFT, ALTERNATE_MINIMA, MAX_ALTERNATE_DISTANCE_NM, Aircraft, aircraft_presets, airport_distance_nm,
    analyse_atmosphere, analyse_runways, leg_profile, nearest_alternate, plan_flight, rank_alternates,
)
from .metar_parser import DecodedMetar, DecodedTaf, decode_metar, decode_taf

ROOT = FilePath(__file__).resolve().parent
API_BASE = "https://aviationweather.gov/api/data"
LIVE_TTL = 300
FALLBACK_TTL = 30
UPSTREAM_TIMEOUT = httpx.Timeout(8.0, connect=4.0)
UPSTREAM_DEADLINE_SECONDS = 12.0

logger = logging.getLogger("aerobrief")
cache = TTLCache()

DATASET = json.loads((ROOT / "data" / "airports.json").read_text(encoding="utf-8"))
SAMPLES = json.loads((ROOT / "data" / "samples.json").read_text(encoding="utf-8"))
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


async def fetch_reports(product: Literal["metar", "taf"], stations: list[str]) -> dict[str, str]:
    """Fetch raw reports keyed by station. Stations with no current report are omitted."""
    try:
        async with asyncio.timeout(UPSTREAM_DEADLINE_SECONDS):
            response = await app.state.http.get(
                f"{API_BASE}/{product}", params={"ids": ",".join(stations), "format": "raw"}
            )
        response.raise_for_status()
    except (httpx.HTTPError, TimeoutError) as error:
        raise UpstreamError(f"{product} request failed: {type(error).__name__}") from error
    if response.status_code == 204 or not response.text.strip():
        return {}

    pattern = r"^(?:METAR|SPECI)\s" if product == "metar" else r"^TAF\s"
    reports: dict[str, str] = {}
    for block in re.split(rf"(?m)(?={pattern})", response.text):
        text = " ".join(block.split())
        station = next((s for s in stations if re.search(rf"\b{s}\b", text[:24])), None)
        if station and re.match(pattern, text):
            reports.setdefault(station, text)
    if not reports:
        raise UpstreamError(f"{product} response was not recognised")
    return reports


def build_briefing(
    airport: dict, raw_metar: str | None, raw_taf: str | None, source: str, notices: list[str]
) -> dict:
    metar = taf = None
    if raw_metar:
        try:
            metar = decode_metar(raw_metar)
        except ValueError:
            logger.exception("Could not decode METAR %r", raw_metar)
            notices.append("The METAR could not be decoded; see the raw report.")
    else:
        notices.append("No current METAR is available for this station.")
    if raw_taf:
        try:
            taf = decode_taf(raw_taf)
        except ValueError:
            logger.exception("Could not decode TAF %r", raw_taf)
            notices.append("The TAF could not be decoded; see the raw report.")

    return {
        "airport": airport,
        "source": source,
        "fetched_at": datetime.now(timezone.utc),
        "notices": notices,
        "raw": {"metar": raw_metar, "taf": raw_taf},
        "metar": metar,
        "taf": taf,
        "runway_analysis": analyse_runways(
            airport["runways"], metar.wind if metar else None, metar.ils_status if metar else None
        ),
        "atmosphere": analyse_atmosphere(metar, airport["elevation_ft"]) if metar else None,
    }


def sample_briefing(airport: dict, notice: str) -> dict:
    sample = SAMPLES[airport["icao"]]
    return build_briefing(airport, sample["metar"], sample["taf"], "sample", [notice])


async def load_weather(airport: dict) -> tuple[dict, float]:
    icao = airport["icao"]
    metars, tafs = await asyncio.gather(
        fetch_reports("metar", [icao]), fetch_reports("taf", [icao]), return_exceptions=True
    )
    for result in (metars, tafs):
        if isinstance(result, UpstreamError):
            logger.warning("%s: %s", icao, result)
        elif isinstance(result, BaseException):
            raise result
    if isinstance(metars, UpstreamError):
        notice = "Live weather is unreachable. Showing built-in sample data, not current conditions."
        return sample_briefing(airport, notice), FALLBACK_TTL

    notices, ttl = [], LIVE_TTL
    if isinstance(tafs, UpstreamError):
        notices.append("The TAF service is unreachable; showing the METAR only.")
        tafs, ttl = {}, FALLBACK_TTL
    elif icao not in tafs:
        notices.append("No current TAF is available for this station.")
    return build_briefing(airport, metars.get(icao), tafs.get(icao), "live", notices), ttl


async def load_network() -> tuple[dict, float]:
    try:
        reports = await fetch_reports("metar", [airport["icao"] for airport in AIRPORTS])
        source, ttl = "live", LIVE_TTL
    except UpstreamError as error:
        logger.warning("Network: %s", error)
        return sample_network(), FALLBACK_TTL
    return {"source": source, "reports": decode_reports(reports)}, ttl


def sample_network() -> dict:
    reports = {icao: sample["metar"] for icao, sample in SAMPLES.items()}
    return {"source": "sample", "reports": decode_reports(reports)}


async def load_forecasts() -> tuple[dict[str, DecodedTaf], float]:
    try:
        reports = await fetch_reports("taf", [airport["icao"] for airport in AIRPORTS])
    except UpstreamError as error:
        logger.warning("Forecasts: %s", error)
        return {}, FALLBACK_TTL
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


async def network_forecasts(network: dict) -> tuple[dict[str, DecodedTaf], datetime]:
    """Forecasts to go with the network's METARs, and the time to treat as now.

    Sample reports have fixed times, so they are read at the time they were made.
    """
    if network["source"] == "sample":
        forecasts = decode_forecasts({icao: sample["taf"] for icao, sample in SAMPLES.items()})
        return forecasts, max(metar.observed_at for metar in network["reports"].values())
    forecasts, _ = await cache.get_or_load("forecasts", load_forecasts)
    return forecasts, datetime.now(timezone.utc)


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


async def find_alternates(
    destination: dict, departure: dict | None, preset: Aircraft | None, altitude_ft: int | None,
    crosswind_limit_kt: float, max_distance_nm: float, sample: bool,
) -> tuple[list[dict], str, datetime | None]:
    """Ranked alternates, the weather source, and the arrival time at the destination if an aircraft is given."""
    network = await network_weather(sample)
    arrival, timing = None, {}
    if preset:
        altitude = altitude_ft or preset.default_altitude_ft
        forecasts, now = await network_forecasts(network)
        arrival = now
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

        timing = {"forecasts": forecasts, "now": now, "arrival_at": arrival_at}
    alternates = rank_alternates(
        destination, AIRPORTS, network["reports"], crosswind_limit_kt,
        preset.min_runway_ft if preset else 0, max_distance_nm,
        frozenset({departure["icao"]} if departure else ()), **timing,
    )
    return alternates, network["source"], arrival


@app.post("/api/flight-plan", tags=["planning"], summary="Distance, time and fuel estimate")
async def flight_plan(request: FlightPlanRequest) -> dict:
    preset = AIRCRAFT[request.aircraft]
    departure = find_airport(request.departure)
    destination = find_airport(request.destination)
    if departure is destination:
        raise HTTPException(422, "Departure and destination must be different airports")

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
        ranked, source, _ = await find_alternates(
            destination, departure, preset, request.altitude_ft, preset.crosswind_limit_kt,
            MAX_ALTERNATE_DISTANCE_NM, request.sample,
        )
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
    }


@app.post("/api/route/alternates", tags=["planning"], summary="Ranked alternates near a destination")
async def route_alternates(request: AlternatesRequest) -> dict:
    destination = find_airport(request.destination)
    alternates, source, arrival = await find_alternates(
        destination, find_airport(request.departure) if request.departure else None,
        AIRCRAFT[request.aircraft] if request.aircraft else None, request.altitude_ft,
        request.crosswind_limit_kt, request.max_distance_nm, request.sample,
    )
    return {
        "destination": destination["icao"],
        "source": source,
        "destination_arrival_at": arrival,
        "crosswind_limit_kt": request.crosswind_limit_kt,
        "max_distance_nm": request.max_distance_nm,
        "minima": {"with_ils": ALTERNATE_MINIMA[True], "without_ils": ALTERNATE_MINIMA[False]},
        "alternates": alternates,
    }


app.mount("/", FrontendFiles(directory=ROOT.parent / "frontend", html=True), name="frontend")
