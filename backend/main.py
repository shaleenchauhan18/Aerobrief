import asyncio
import json
import logging
import re
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path as FilePath
from typing import Annotated, Literal

import httpx
from fastapi import FastAPI, HTTPException, Path, Query
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints

from .cache import TTLCache
from .calculations import (
    AIRCRAFT, aircraft_presets, analyse_atmosphere, analyse_runways, nearest_alternate, plan_flight,
)
from .metar_parser import decode_metar, decode_taf

ROOT = FilePath(__file__).resolve().parent
API_BASE = "https://aviationweather.gov/api/data"
LIVE_TTL = 300
FALLBACK_TTL = 30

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


class UpstreamError(Exception):
    pass


class FlightPlanRequest(BaseModel):
    aircraft: Literal["C172", "A320", "B738"]
    departure: Icao
    destination: Icao
    alternate: Icao | None = None
    altitude_ft: int = Field(ge=1000, le=45000)
    payload_kg: float = Field(ge=0, le=100000)


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
        app.state.http = client
        yield


app = FastAPI(
    title="AeroBrief",
    description="Live flight dispatch, METAR/TAF decoding and approach minima. Not for operational use.",
    version="1.0.0",
    lifespan=lifespan,
)


def find_airport(icao: str) -> dict:
    airport = AIRPORT_INDEX.get(icao.upper())
    if airport is None:
        raise HTTPException(404, f"{icao.upper()} is not in the AeroBrief airport dataset")
    return airport


async def fetch_reports(product: Literal["metar", "taf"], stations: list[str]) -> dict[str, str]:
    """Fetch raw reports keyed by station. Stations with no current report are omitted."""
    try:
        response = await app.state.http.get(
            f"{API_BASE}/{product}", params={"ids": ",".join(stations), "format": "raw"}
        )
        response.raise_for_status()
    except httpx.HTTPError as error:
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


async def load_overview() -> tuple[dict, float]:
    try:
        reports = await fetch_reports("metar", [airport["icao"] for airport in AIRPORTS])
        source, ttl = "live", LIVE_TTL
    except UpstreamError as error:
        logger.warning("Overview: %s", error)
        reports = {icao: sample["metar"] for icao, sample in SAMPLES.items()}
        source, ttl = "sample", FALLBACK_TTL
    return {"source": source, "categories": categorise(reports)}, ttl


def categorise(reports: dict[str, str]) -> dict[str, str | None]:
    categories = {}
    for icao, raw in reports.items():
        try:
            categories[icao] = decode_metar(raw).flight_category
        except ValueError:
            categories[icao] = None
    return categories


@app.get("/api/health", tags=["system"])
async def health() -> dict:
    return {"status": "ok", "airports": len(AIRPORTS)}


@app.get("/api/airports", tags=["reference"])
async def airports() -> dict:
    return DATASET


@app.get("/api/aircraft", tags=["reference"])
async def aircraft() -> list[dict]:
    return aircraft_presets()


@app.get("/api/overview", tags=["weather"], summary="Flight category for every airport")
async def overview(sample: bool = False) -> dict:
    if sample:
        reports = {icao: entry["metar"] for icao, entry in SAMPLES.items()}
        return {"source": "sample", "categories": categorise(reports)}
    result, _ = await cache.get_or_load("overview", load_overview)
    return result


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


@app.post("/api/flight-plan", tags=["planning"], summary="Distance, time and fuel estimate")
async def flight_plan(request: FlightPlanRequest) -> dict:
    preset = AIRCRAFT[request.aircraft]
    departure = find_airport(request.departure)
    destination = find_airport(request.destination)
    if departure is destination:
        raise HTTPException(422, "Departure and destination must be different airports")
    if request.alternate:
        alternate = find_airport(request.alternate)
        if alternate is destination:
            raise HTTPException(422, "The alternate must be different from the destination")
    else:
        alternate = nearest_alternate(destination, departure, AIRPORTS, preset)
    highest = max(a["elevation_ft"] for a in (departure, destination, alternate))
    if request.altitude_ft < highest + 1000:
        raise HTTPException(422, f"Cruise altitude must be at least {highest + 1000:,} ft on this route")
    result = plan_flight(
        preset, departure, destination, alternate, request.altitude_ft, request.payload_kg
    )
    return {**result, "alternate_auto_selected": request.alternate is None}


app.mount("/", StaticFiles(directory=ROOT.parent / "frontend", html=True), name="frontend")
