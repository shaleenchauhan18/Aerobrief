import re
from datetime import datetime, timedelta, timezone
from typing import Literal

from pydantic import BaseModel

METERS_PER_SM = 1609.344
HPA_PER_INHG = 33.8638866667
KT_PER_MPS = 1.943844
KT_PER_KMH = 0.539957

FlightCategory = Literal["VFR", "MVFR", "IFR", "LIFR"]
ILSStatus = Literal["CAT I", "LVP Alert", "CAT II", "CAT III"]

DESCRIPTORS = {
    "MI": "shallow", "PR": "partial", "BC": "patches of", "DR": "low drifting",
    "BL": "blowing", "SH": "showers of", "TS": "thunderstorm", "FZ": "freezing",
}
PHENOMENA = {
    "DZ": "drizzle", "RA": "rain", "SN": "snow", "SG": "snow grains",
    "IC": "ice crystals", "PL": "ice pellets", "GR": "hail", "GS": "small hail",
    "UP": "unknown precipitation", "BR": "mist", "FG": "fog", "FU": "smoke",
    "VA": "volcanic ash", "DU": "widespread dust", "SA": "sand", "HZ": "haze",
    "PY": "spray", "PO": "dust whirls", "SQ": "squalls", "FC": "funnel cloud",
    "SS": "sandstorm", "DS": "duststorm",
}
PRECIPITATION = {"DZ", "RA", "SN", "SG", "IC", "PL", "GR", "GS", "UP"}
COVER = {
    "FEW": "Few", "SCT": "Scattered", "BKN": "Broken", "OVC": "Overcast",
    "VV": "Vertical visibility",
}
CEILING_COVER = {"BKN", "OVC", "VV"}

WIND_RE = re.compile(r"^(\d{3}|VRB|///)P?(\d{2,3}|//)(?:GP?(\d{2,3}))?(KT|MPS|KMH)$")
SECTOR_RE = re.compile(r"^(\d{3})V(\d{3})$")
VIS_M_RE = re.compile(r"^(\d{4})(NDV|N|NE|E|SE|S|SW|W|NW)?$")
VIS_SM_RE = re.compile(r"^([PM])?(\d+)(?:/(\d+))?SM$")
RVR_RE = re.compile(
    r"^R(\d{2}[LCR]?)/([PM])?(\d{4})(?:V([PM])?(\d{4}))?(FT)?/?([UDN])?$"
)
CLOUD_RE = re.compile(r"^(FEW|SCT|BKN|OVC|VV)(\d{3}|///)(CB|TCU|///)?$")
TEMP_RE = re.compile(r"^(M?\d{2})/(M?\d{2}|//)?$")
PRESSURE_RE = re.compile(r"^([QA])(\d{4})$")
WEATHER_RE = re.compile(
    rf"^(\+|-|VC|RE)?({'|'.join(DESCRIPTORS)})?((?:{'|'.join(PHENOMENA)})*)$"
)
REPORT_TIME_RE = re.compile(r"^(\d{2})(\d{2})(\d{2})Z$")
PERIOD_RE = re.compile(r"^(\d{2})(\d{2})/(\d{2})(\d{2})$")
FM_RE = re.compile(r"^FM(\d{2})(\d{2})(\d{2})$")
TREND_MARKERS = {"NOSIG", "BECMG", "TEMPO"}
NO_CLOUD_CODES = {"NSC", "NCD", "SKC", "CLR"}


class Wind(BaseModel):
    direction_deg: int | None = None
    variable: bool = False
    calm: bool = False
    speed_kt: float
    gust_kt: float | None = None
    sector_from_deg: int | None = None
    sector_to_deg: int | None = None


class Visibility(BaseModel):
    meters: int
    statute_miles: float
    qualifier: Literal["at least", "less than"] | None = None
    minimum_meters: int | None = None
    minimum_direction: str | None = None


class RVR(BaseModel):
    runway: str
    meters: int
    max_meters: int | None = None
    qualifier: Literal["at least", "less than"] | None = None
    trend: Literal["improving", "deteriorating", "no change"] | None = None


class CloudLayer(BaseModel):
    cover: str
    description: str
    base_ft_agl: int | None = None
    convective: Literal["CB", "TCU"] | None = None


class WeatherPhenomenon(BaseModel):
    code: str
    description: str
    recent: bool = False
    vicinity: bool = False
    phenomena: list[str] = []
    descriptor: str | None = None


class Conditions(BaseModel):
    wind: Wind | None = None
    visibility: Visibility | None = None
    cavok: bool = False
    rvr: list[RVR] = []
    weather: list[WeatherPhenomenon] = []
    weather_ended: bool = False
    clouds: list[CloudLayer] = []
    sky_clear: bool = False
    ceiling_ft_agl: int | None = None
    temperature_c: int | None = None
    dewpoint_c: int | None = None
    qnh_hpa: float | None = None
    qnh_inhg: float | None = None
    unparsed: list[str] = []


class DecodedMetar(Conditions):
    icao: str
    report_type: str = "METAR"
    observed_at: datetime | None = None
    automatic: bool = False
    corrected: bool = False
    trend: str | None = None
    remarks: str | None = None
    flight_category: FlightCategory | None = None
    ils_status: ILSStatus | None = None


class TafPeriod(Conditions):
    change: str
    probability_pct: int | None = None
    valid_from: datetime | None = None
    valid_to: datetime | None = None


class DecodedTaf(BaseModel):
    icao: str
    issued_at: datetime | None = None
    valid_from: datetime | None = None
    valid_to: datetime | None = None
    cancelled: bool = False
    periods: list[TafPeriod] = []


class ExpectedConditions(Conditions):
    """One state a TAF allows for at a given time."""
    flight_category: FlightCategory | None = None
    ils_status: ILSStatus | None = None


def resolve_time(
    day: int, hour: int, minute: int = 0, reference: datetime | None = None
) -> datetime | None:
    """Attach the month that puts a day/hour group closest to the reference time."""
    reference = reference or datetime.now(timezone.utc)
    month_start = reference.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    candidates = []
    for start in (
        (month_start - timedelta(days=1)).replace(day=1),
        month_start,
        (month_start + timedelta(days=32)).replace(day=1),
    ):
        try:
            base = start.replace(day=day)
        except ValueError:
            continue
        candidates.append(base + timedelta(hours=hour, minutes=minute))
    return min(candidates, key=lambda c: abs(c - reference), default=None)


def expected_conditions(taf: DecodedTaf, start: datetime, end: datetime) -> list[ExpectedConditions]:
    """Every distinct state the TAF allows for between two times, or an empty list if it does not cover them.

    While a BECMG change is under way both the old and new states count. TEMPO and PROB groups add
    states without changing the prevailing one. Groups inherit whatever they do not mention.
    """
    if not (taf.periods and taf.valid_from and taf.valid_to and taf.valid_from <= start and end <= taf.valid_to):
        return []

    def apply(state: dict, period: TafPeriod) -> dict:
        state = dict(state)
        if period.visibility:
            state["visibility"] = period.visibility
        if period.clouds or period.sky_clear:
            state.update(clouds=period.clouds, sky_clear=period.sky_clear, ceiling_ft_agl=period.ceiling_ft_agl)
        if period.wind:
            state["wind"] = period.wind
        if period.weather or period.weather_ended or period.cavok:
            state["weather"] = period.weather
        return state

    times = {start} | {
        time for period in taf.periods for time in (period.valid_from, period.valid_to)
        if time and start < time < end
    }
    found: list[dict] = []
    for time in sorted(times):
        prevailing: list[dict] = [{}]
        temporary: list[TafPeriod] = []
        for period in taf.periods:
            if period.valid_from is None or time < period.valid_from:
                continue
            ongoing = period.valid_to is not None and time < period.valid_to
            if period.change == "TEMPO" or period.change.startswith("PROB"):
                if ongoing:
                    temporary.append(period)
                continue
            changed = [apply(state, period) for state in prevailing]
            prevailing = prevailing + changed if period.change == "BECMG" and ongoing else changed
        for state in prevailing + [apply(state, period) for state in prevailing for period in temporary]:
            if state not in found:
                found.append(state)

    results = []
    for state in found:
        visibility = state["visibility"].meters if state.get("visibility") else None
        ceiling = state.get("ceiling_ft_agl")
        results.append(ExpectedConditions(
            **state,
            flight_category=classify_flight_category(visibility, ceiling),
            ils_status=classify_ils_status(visibility, ceiling),
        ))
    return results


def adds_hours(longer: DecodedTaf | None, taf: DecodedTaf | None) -> bool:
    """Whether an earlier TAF still covers time after the newest one ends."""
    return bool(
        taf and longer and taf.valid_to and longer.valid_from and longer.valid_to
        and longer.valid_from <= taf.valid_to < longer.valid_to
    )


def forecast_segments(taf: DecodedTaf) -> list[tuple[datetime, datetime, list[ExpectedConditions]]]:
    """Split a TAF where its groups start and end, with every state it allows in each stretch."""
    if not (taf.valid_from and taf.valid_to):
        return []
    times = sorted({taf.valid_from, taf.valid_to} | {
        time for period in taf.periods for time in (period.valid_from, period.valid_to)
        if time and taf.valid_from < time < taf.valid_to
    })
    return [(start, end, expected_conditions(taf, start, end)) for start, end in zip(times, times[1:])]


def _signed(value: str) -> int:
    return -int(value[1:]) if value.startswith("M") else int(value)


def _qualifier(prefix: str | None) -> str | None:
    return {"P": "at least", "M": "less than"}.get(prefix or "")


def _parse_wind(match: re.Match) -> Wind | None:
    direction, speed, gust, unit = match.groups()
    if speed == "//":
        return None
    factor = {"KT": 1.0, "MPS": KT_PER_MPS, "KMH": KT_PER_KMH}[unit]
    speed_kt = round(int(speed) * factor, 1)
    calm = speed_kt == 0
    return Wind(
        direction_deg=int(direction) if direction.isdigit() and not calm else None,
        variable=direction == "VRB" and not calm,
        calm=calm,
        speed_kt=speed_kt,
        gust_kt=round(int(gust) * factor, 1) if gust else None,
    )


def _visibility(meters: float, qualifier: str | None = None) -> Visibility:
    return Visibility(
        meters=round(meters),
        statute_miles=round(meters / METERS_PER_SM, 2),
        qualifier=qualifier,
    )


def _parse_rvr(match: re.Match) -> RVR:
    runway, low_prefix, low, high_prefix, high, feet, trend = match.groups()
    factor = 0.3048 if feet else 1.0
    return RVR(
        runway=runway,
        meters=round(int(low) * factor),
        max_meters=round(int(high) * factor) if high else None,
        qualifier=_qualifier(low_prefix),
        trend={"U": "improving", "D": "deteriorating", "N": "no change"}.get(trend or ""),
    )


def parse_weather(token: str) -> WeatherPhenomenon | None:
    match = WEATHER_RE.match(token)
    if not match or not (match[2] or match[3]):
        return None
    prefix, descriptor, body = match.groups()
    codes = re.findall("..", body)
    if not codes and descriptor not in {"TS", "SH"}:
        return None
    names = " and ".join(PHENOMENA[c] for c in codes)
    if descriptor == "TS":
        text = f"thunderstorm with {names}" if names else "thunderstorm"
    elif descriptor == "SH":
        text = f"showers of {names}" if names else "showers"
    elif descriptor:
        text = f"{DESCRIPTORS[descriptor]} {names}"
    else:
        text = names
    text = {
        "+": f"heavy {text}", "-": f"light {text}",
        "VC": f"{text} in the vicinity", "RE": f"recent {text}",
    }.get(prefix or "", text)
    return WeatherPhenomenon(
        code=token,
        description=text[0].upper() + text[1:],
        recent=prefix == "RE",
        vicinity=prefix == "VC",
        phenomena=codes,
        descriptor=descriptor,
    )


def _parse_conditions(tokens: list[str]) -> dict:
    data: dict = {"rvr": [], "weather": [], "clouds": [], "unparsed": []}
    index = 0
    while index < len(tokens):
        token = tokens[index]
        following = tokens[index + 1] if index + 1 < len(tokens) else ""
        index += 1

        if token.isdigit() and len(token) == 1 and VIS_SM_RE.match(following):
            fraction = VIS_SM_RE.match(following)
            if fraction[3] and int(fraction[3]):
                miles = int(token) + int(fraction[2]) / int(fraction[3])
                data["visibility"] = _visibility(miles * METERS_PER_SM)
                index += 1
                continue

        if match := WIND_RE.match(token):
            data["wind"] = _parse_wind(match)
        elif (match := SECTOR_RE.match(token)) and data.get("wind"):
            data["wind"].sector_from_deg = int(match[1])
            data["wind"].sector_to_deg = int(match[2])
        elif token == "CAVOK":
            data["cavok"] = True
            data["sky_clear"] = True
            data["visibility"] = _visibility(10000, "at least")
        elif match := VIS_M_RE.match(token):
            meters, direction = int(match[1]), match[2]
            if data.get("visibility") and direction and direction != "NDV":
                data["visibility"].minimum_meters = meters
                data["visibility"].minimum_direction = direction
            elif not data.get("visibility"):
                data["visibility"] = (
                    _visibility(10000, "at least") if meters == 9999 else _visibility(meters)
                )
            else:
                data["unparsed"].append(token)
        elif (match := VIS_SM_RE.match(token)) and match[3] != "0":
            miles = int(match[2]) / int(match[3] or 1)
            data["visibility"] = _visibility(miles * METERS_PER_SM, _qualifier(match[1]))
        elif match := RVR_RE.match(token):
            data["rvr"].append(_parse_rvr(match))
        elif match := CLOUD_RE.match(token):
            cover, base, convective = match.groups()
            data["clouds"].append(
                CloudLayer(
                    cover=cover,
                    description=COVER[cover],
                    base_ft_agl=int(base) * 100 if base.isdigit() else None,
                    convective=convective if convective in {"CB", "TCU"} else None,
                )
            )
        elif token in NO_CLOUD_CODES:
            data["sky_clear"] = True
        elif match := TEMP_RE.match(token):
            data["temperature_c"] = _signed(match[1])
            if match[2] and match[2] != "//":
                data["dewpoint_c"] = _signed(match[2])
        elif match := PRESSURE_RE.match(token):
            value = int(match[2])
            hpa = value if match[1] == "Q" else value / 100 * HPA_PER_INHG
            data["qnh_hpa"] = round(hpa, 1)
            data["qnh_inhg"] = round(hpa / HPA_PER_INHG, 2)
        elif weather := parse_weather(token):
            data["weather"].append(weather)
        elif token == "NSW":
            data["weather_ended"] = True
        elif token not in {"//", "////", "//////"} and not token.startswith(("TX", "TN")):
            data["unparsed"].append(token)

    bases = [
        layer.base_ft_agl
        for layer in data["clouds"]
        if layer.cover in CEILING_COVER and layer.base_ft_agl is not None
    ]
    data["ceiling_ft_agl"] = min(bases, default=None)
    return data


def classify_flight_category(
    visibility_m: float | None, ceiling_ft: float | None
) -> FlightCategory | None:
    if visibility_m is None and ceiling_ft is None:
        return None
    # One decimal keeps the ICAO equivalents (1600 m, 4800 m) on the 1 and 3 SM boundaries.
    miles = float("inf") if visibility_m is None else round(visibility_m / METERS_PER_SM, 1)
    ceiling = float("inf") if ceiling_ft is None else ceiling_ft
    if miles < 1 or ceiling < 500:
        return "LIFR"
    if miles < 3 or ceiling < 1000:
        return "IFR"
    if miles <= 5 or ceiling <= 3000:
        return "MVFR"
    return "VFR"


def classify_ils_status(
    visual_range_m: float | None, ceiling_ft: float | None
) -> ILSStatus | None:
    if visual_range_m is None and ceiling_ft is None:
        return None
    visual_range = float("inf") if visual_range_m is None else visual_range_m
    ceiling = float("inf") if ceiling_ft is None else ceiling_ft
    if visual_range < 300 or ceiling < 100:
        return "CAT III"
    if visual_range < 550 or ceiling < 200:
        return "CAT II"
    if visual_range < 800:
        return "LVP Alert"
    return "CAT I"


def decode_metar(raw: str, reference: datetime | None = None) -> DecodedMetar:
    tokens = raw.strip().rstrip("=").split()
    header: dict = {}
    if tokens and tokens[0] in {"METAR", "SPECI"}:
        header["report_type"] = tokens.pop(0)
    if tokens and tokens[0] == "COR":
        header["corrected"] = True
        tokens.pop(0)
    if not tokens or not re.fullmatch(r"[A-Z][A-Z0-9]{3}", tokens[0]):
        raise ValueError("METAR has no station identifier")
    header["icao"] = tokens.pop(0)

    if tokens and (match := REPORT_TIME_RE.match(tokens[0])):
        header["observed_at"] = resolve_time(*map(int, match.groups()), reference)
        tokens.pop(0)
    while tokens and tokens[0] in {"AUTO", "COR", "NIL"}:
        flag = tokens.pop(0)
        header["automatic"] = header.get("automatic", False) or flag == "AUTO"
        header["corrected"] = header.get("corrected", False) or flag == "COR"

    if "RMK" in tokens:
        split = tokens.index("RMK")
        header["remarks"] = " ".join(tokens[split + 1:]) or None
        tokens = tokens[:split]
    split = next((i for i, token in enumerate(tokens) if token in TREND_MARKERS), None)
    if split is not None:
        header["trend"] = " ".join(tokens[split:])
        tokens = tokens[:split]

    report = DecodedMetar(**header, **_parse_conditions(tokens))
    visibility = report.visibility.meters if report.visibility else None
    visual_range = min((r.meters for r in report.rvr), default=visibility)
    report.flight_category = classify_flight_category(visibility, report.ceiling_ft_agl)
    report.ils_status = classify_ils_status(visual_range, report.ceiling_ft_agl)
    return report


def _parse_validity(
    match: re.Match, reference: datetime | None
) -> tuple[datetime | None, datetime | None]:
    day_from, hour_from, day_to, hour_to = map(int, match.groups())
    return (
        resolve_time(day_from, hour_from, reference=reference),
        resolve_time(day_to, hour_to, reference=reference),
    )


def _split_taf_groups(tokens: list[str]) -> list[list[str]]:
    groups: list[list[str]] = [[]]
    for token in tokens:
        starts_group = token in {"BECMG", "TEMPO"} or token.startswith("PROB") or FM_RE.match(token)
        continues_prob = (
            token == "TEMPO" and len(groups[-1]) == 1 and groups[-1][0].startswith("PROB")
        )
        if starts_group and not continues_prob:
            groups.append([])
        groups[-1].append(token)
    return groups


def decode_taf(raw: str, reference: datetime | None = None) -> DecodedTaf:
    tokens = raw.replace("=", " ").split()
    while tokens and tokens[0] in {"TAF", "AMD", "COR"}:
        tokens.pop(0)
    if not tokens or not re.fullmatch(r"[A-Z][A-Z0-9]{3}", tokens[0]):
        raise ValueError("TAF has no station identifier")
    taf = DecodedTaf(icao=tokens.pop(0))

    if tokens and (match := REPORT_TIME_RE.match(tokens[0])):
        taf.issued_at = resolve_time(*map(int, match.groups()), reference)
        tokens.pop(0)
    reference = taf.issued_at or reference
    if tokens and (match := PERIOD_RE.match(tokens[0])):
        taf.valid_from, taf.valid_to = _parse_validity(match, reference)
        tokens.pop(0)
    if not tokens or tokens[0] in {"CNL", "NIL"}:
        taf.cancelled = bool(tokens) and tokens[0] == "CNL"
        return taf
    if "RMK" in tokens:
        tokens = tokens[:tokens.index("RMK")]

    for index, group in enumerate(_split_taf_groups(tokens)):
        header: dict = {"change": "BASE", "valid_from": taf.valid_from, "valid_to": taf.valid_to}
        if index:
            marker = group.pop(0)
            if match := FM_RE.match(marker):
                header["change"] = "FM"
                header["valid_from"] = resolve_time(*map(int, match.groups()), reference)
            elif marker.startswith("PROB"):
                header["change"] = "PROB"
                header["probability_pct"] = int(marker[4:]) if marker[4:].isdigit() else None
                if group and group[0] == "TEMPO":
                    header["change"] = "PROB TEMPO"
                    group.pop(0)
            else:
                header["change"] = marker
            if group and (match := PERIOD_RE.match(group[0])):
                header["valid_from"], header["valid_to"] = _parse_validity(match, reference)
                group.pop(0)
        taf.periods.append(TafPeriod(**header, **_parse_conditions(group)))
    return taf
