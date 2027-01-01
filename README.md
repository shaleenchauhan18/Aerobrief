# AeroBrief

Live flight dispatch, METAR/TAF decoding and approach minima for 16 Indian airports, with a page for each step.

> **Training and study use only.** AeroBrief is not approved for operational flight planning.

**Live demo:** [aerobrief-zh3d.onrender.com](https://aerobrief-zh3d.onrender.com). It runs on Render's free plan, so the first visit after a quiet spell can take a minute while the server wakes up.

![Animated tour: the go/no-go result, the meaning of QNH, forecast charts, the last 12 hours of reports, the route map zoomed to a runway, ranked alternates and a practice decision](docs/screenshots/demo.gif)

The tour above uses sample weather, not current conditions, except for the last 12 hours, which are real reports for Delhi from 1 January 2027.

![Overview with the go/no-go result, Delhi weather and forecast visibility](docs/screenshots/dashboard.png)

## The problem

Before a flight, a dispatcher has to answer a few linked questions. Is the weather above minima? Which runway suits the wind, and is the crosswind within limits? How much fuel is needed, and where can the flight divert?

The answers are spread across coded reports, runway charts, performance tables and hand calculations. Winter fog in north India makes this harder, because visibility can fall from haze to below CAT I within a few hours.

AeroBrief brings those answers together, shows how each was reached, and exports them as a one or two page brief.

## Features

- **Weather:** live METAR and TAF, raw and decoded, with flight category and ILS status.
- **Runway wind:** headwind and crosswind for every runway end, the best runway, and an SVG wind-rose.
- **Atmosphere and risk:** pressure and density altitude, cloud base, radiation fog and icing.
- **Route map:** great-circle route over satellite imagery, with airports coloured by flight category. **Zoom to** the selected airport shows its runways from above. The free imagery is from 2016 and has gaps around Lucknow.
- **Go/no-go check:** one result for the planned flight, with the reasons for the aircraft and each airport.
- **Departure time:** leave now or at any of the next 23 full hours, with a go/no-go result for each hour and the best time to leave.
- **Flight at a glance:** current weather at the departure, destination and alternate.
- **Network status:** how many of the 16 airports are VFR, MVFR, IFR and LIFR now.
- **Fuel planner:** Cessna 172S, Airbus A320 and Boeing 737-800, with alternate and reserve fuel.
- **Alternate finder:** airports within 250 NM ranked by distance and the weather forecast for when the flight would get there.
- **Indian time beside UTC:** on every page. The PDF brief and coded reports stay in UTC.
- **Tap to explain:** words with a dotted underline, such as QNH, ILS, IFR and crosswind, open a short plain-language meaning by click, touch or keyboard.
- **Keyboard and screen readers:** the keyboard focus stays in place while weather reloads, each page has its own title, and weather warnings are read aloud.
- **Share a flight:** a link that opens the same route, aircraft, cruise altitude, payload and chosen alternate, leaving now with current weather. It holds no personal data, and a link with any mistake in it is refused whole.
- **Practice decisions:** seven fixed-weather scenarios on fog, crosswind, storms, low cloud and choosing an alternate, marked by the same rules as the go/no-go check.
- **Forecast charts:** 24 hours of visibility and wind, shaded below IFR and CAT I minima.
- **Last 12 hours:** the visibility and wind the airport really reported, on the same scales as the forecast. Missing reports stay as gaps, and sample weather has no past.
- **Calculators:** top of descent, true airspeed and wind correction angle.
- **Dispatch brief:** printable PDF with the route, weather, runway wind, fuel and risk alerts.

![Exported one-page dispatch brief](docs/screenshots/dispatch-brief.png)

## Screenshots

| Page | Preview |
|---|---|
| **Flight plan:** route map, weights and fuel | ![Delhi to Mumbai route over satellite imagery, with the fuel breakdown](docs/screenshots/flight-plan.png) |
| **Weather:** decoded METAR, atmosphere and risks | ![Decoded weather for Delhi with fog and icing risk](docs/screenshots/weather.png) |
| **Forecast:** visibility and wind from the TAF, beside the last 12 hours | ![Forecast charts for Delhi with IFR and CAT I limits, above charts of what was reported over the last 12 hours](docs/screenshots/forecast.png) |
| **Runways:** compass and wind for every runway end | ![Runway compass and wind table for Delhi](docs/screenshots/runways.png) |
| **Alternates:** ranked by distance and arrival weather | ![Ranked alternates near Mumbai](docs/screenshots/alternates.png) |
| **Practice:** decisions with fixed weather | ![Practice scenario with three departure choices](docs/screenshots/practice.png) |

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI[app.js dashboard]
        VIS[Wind-rose, map and charts]
        E6B[Calculators]
        BRIEF[Dispatch brief and print CSS]
    end
    subgraph Server[FastAPI server]
        API[main.py routes]
        CACHE[(TTL cache)]
        PARSER[metar_parser.py]
        CALC[calculations.py]
        DATA[(Airports and sample weather)]
    end
    AWC[AviationWeather.gov]

    UI --> VIS
    UI --> E6B
    UI --> BRIEF
    UI -->|JSON over HTTP| API
    API --> CACHE
    CACHE -->|on a miss| AWC
    API --> PARSER
    API --> CALC
    API --> DATA
```

The backend keeps weather for five minutes, and simultaneous requests for the same data share one upstream call. If AviationWeather.gov doesn't answer, the backend asks once more, then shows the last real report with its age, and tries again after 30 seconds. It also ignores an answer that is older than a report it already has. It shows clearly labelled sample data only if it has had no real answer for that airport since it started, because past reports are kept in memory. The frontend is plain HTML, CSS and JavaScript with no build step, and the map shows satellite imagery over a locally stored coastline, so the route still appears if the imagery is unavailable.

### API

| Method and path | Purpose |
|---|---|
| `GET /api/weather/{icao}` | Raw and decoded weather, runway winds and risks |
| `GET /api/weather/{icao}/history` | Wind and visibility reported over the last 12 hours. Live only; `available` is false if the service has never answered |
| `GET /api/overview` | Current conditions at every airport |
| `POST /api/flight-plan` | Distance, time, fuel and weights |
| `POST /api/route/alternates` | Ranked alternates near a destination |
| `GET /api/scenarios` | Practice flights with fixed weather |
| `GET /api/airports`, `GET /api/aircraft` | Reference data |
| `GET /api/health` | Health check |

Interactive documentation is served at `/docs`.

## Formulas

| Quantity | Formula |
|---|---|
| Headwind, crosswind | `V × cos(wind − runway)`, `V × sin(wind − runway)`, both true |
| Pressure altitude (ft) | `elevation + (1013.25 − QNH) × 27` |
| ISA temperature (°C) | `15 − 1.98 × PA / 1000` |
| Density altitude (ft) | `PA + 118.8 × (OAT − ISA)` |
| Cloud base (ft AGL) | `(T − Td) / 2.5 × 1000` |
| Radiation fog risk | `T − Td ≤ 2 °C` and wind `≤ 6 kt` |
| Distance (NM) | Haversine: `2R × asin(√(sin²(Δφ/2) + cos φ₁ × cos φ₂ × sin²(Δλ/2)))`, `R = 3440.065` |
| Block fuel | `taxi + trip + 5% of trip + alternate + final reserve` |
| Final reserve | 45 min holding for the Cessna, 30 min for the jets |
| Alternate score | `50 × (1 − distance / 250) + 50 × smallest weather margin` |
| Top of descent (NM) | `height to lose / (tan(angle) × 6076)` |
| Wind correction angle | `asin(wind speed / TAS × sin(wind − course))` |

True airspeed uses the compressible-flow equations with the ISA pressure at altitude, treating indicated airspeed as calibrated.

### Go/no-go check

The check uses the chosen departure time, or now, and takes the worst result from the aircraft and its three airports.

| Result | When |
|---|---|
| No-go | A weight, fuel or range limit is exceeded; at the departure or destination, crosswind is over the limit, a thunderstorm is reported, or visibility or cloud is too low for the best runway or the aircraft; or there is a high risk of airframe icing for the Cessna |
| Can't tell | The departure or destination has no METAR, or its wind or visibility is missing, or the METAR is over 3 hours old |
| Go with caution | A value is close to a limit, a fog, icing or storm cloud risk is present, the report is old, low cloud or visibility has no ILS to support it, low visibility needs an approved crew and aircraft, the arrival forecast is missing, or the alternate is unsuitable |
| Go | None of these apply |

Forecasts count from now to one hour ahead at the departure, within an hour of arrival at the destination, and within an hour of reaching the alternate, which is judged by the alternate finder.

### Leaving later

A flight leaving now is judged on current METARs, plus any forecast below CAT I limits. A later flight is judged only on the TAFs: the worst state allowed, including `TEMPO` and `PROB`, from departure to an hour after it and within an hour of arrival. If a TAF does not cover the time, the result is "Can't tell". If the airport is outside limits now and the time is under 2 hours away, a good forecast is still a caution. Fog, icing and density altitude risks need a temperature, so they are assessed only when leaving now. The hourly strip leaves out the alternate, which is checked once an hour is chosen. Indian airports issue 9-hour TAFs between their 30-hour ones, so after the newest TAF ends, the longest one from the last two 30-hour rounds (05, 11, 17 and 23 UTC) fills in, and those hours are marked `*`. An airport that issued no longer TAF leaves later hours empty. The charts and the PDF brief use only the newest TAF.

### Weather at arrival

With an aircraft given, the alternate finder assumes the flight leaves at the chosen time, or now, flies to the destination and then diverts. Each airport is judged on the worst weather its TAF allows within an hour of reaching it, including `TEMPO` and `PROB` groups and both sides of a `BECMG` change. If the TAF does not cover that time, the current METAR is used and the result says so, or the airport counts as unknown if the arrival is more than 4 hours away. Sample data is read at the time its reports were made.

If the planner's alternate is left blank, it takes the highest-scoring suitable airport that the aircraft has the fuel and weight limits for, using the aircraft's own crosswind limit.

### Weather thresholds

| Flight category | Visibility | Ceiling |
|---|---|---|
| LIFR | below 1 SM | below 500 ft |
| IFR | 1 to below 3 SM | 500 to below 1,000 ft |
| MVFR | 3 to 5 SM | 1,000 to 3,000 ft |
| VFR | above 5 SM | above 3,000 ft |

| ILS status | RVR, or visibility if no RVR | Ceiling |
|---|---|---|
| CAT I | 800 m or more | 200 ft or more |
| LVP Alert | 550 to 799 m | not used |
| CAT II | 300 to 549 m | 100 to 199 ft |
| CAT III | below 300 m | below 100 ft |

In both tables the worse of the two values decides the result.

## Run it locally

You need Python 3.11 or later. AviationWeather.gov needs no API key.

Windows (PowerShell):

```powershell
python -m venv venv
.\venv\Scripts\python -m pip install -r backend\requirements.txt
.\venv\Scripts\python -m uvicorn backend.main:app --port 8000
```

macOS or Linux:

```bash
python3 -m venv venv
venv/bin/python -m pip install -r backend/requirements.txt
venv/bin/python -m uvicorn backend.main:app --port 8000
```

Open http://localhost:8000.

To save a brief, choose **Export Dispatch Brief**, then **Save as PDF** in the print window. Turn off "Headers and footers" there for the cleanest result.

### Tests

```powershell
.\venv\Scripts\python -m pip install -r requirements-dev.txt
.\venv\Scripts\python -m pytest
node --test
```

The JavaScript tests need Node.js 22.7 or later.

[![Test results on GitHub](https://github.com/shaleenchauhan18/Aerobrief/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/shaleenchauhan18/Aerobrief/actions/workflows/tests.yml)

GitHub runs both sets of tests on every push and pull request, with the Python version that Render uses. See [`tests.yml`](.github/workflows/tests.yml).

## Deploy to Render

[`render.yaml`](render.yaml) describes a free web service with a health check at `/api/health`.

1. Push this repository to GitHub.
2. In Render, choose **New > Blueprint** and pick the repository.

Render's free services sleep when idle, so the first visit after a quiet spell is slow.

### Settings

| Setting | Default | Purpose |
|---|---|---|
| `ALLOWED_ORIGINS` | empty | Comma-separated origins allowed to call the API from another website. The bundled frontend doesn't need it. |
| `PYTHON_VERSION` | `3.14.6` | Python version used by Render. Change it in `tests.yml` too |

Each weather request has 4 seconds to connect and 5 seconds per read, is tried twice, and has 12 seconds overall before the last real report or sample data is used. The browser gives up on the server after 30 seconds.

## Known limits

- **Bhubaneswar:** published sources disagree on its landing systems. Runway 14 is listed as CAT I, unconfirmed, and runway 32 with no ILS. The unlit 4,524 ft runway 05/23 is left out.
- **ILS categories:** most are unconfirmed and marked `*`. `ils_verified` in [`airports.json`](backend/data/airports.json) records which ones are confirmed. Check AIP India.
- **Aircraft figures:** typical planning values, not flight manual data.
- **Fuel:** assumes still air and a direct route.
- **Alternates:** arrival times assume still air, and a TAF covers only the area around its airport. If no airport within 250 NM is confirmed suitable, a blank alternate falls back to the nearest one with a long enough runway, whatever its weather.
- **Goa:** Dabolim is `VOGO`. The former code `VAGO` also works.

## Data sources

Weather: [AviationWeather.gov](https://aviationweather.gov/data/api/). Runways: [OurAirports](https://ourairports.com/data/) (public domain). Magnetic variation: World Magnetic Model 2025. Coastline: [Natural Earth](https://www.naturalearthdata.com/) (public domain), simplified and stored in `frontend/land.json`. Satellite imagery: [NASA GIBS](https://earthdata.nasa.gov/gibs) Blue Marble, and [EOxCloudless](https://cloudless.eox.at) 2016 by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2016 & 2017), CC BY 4.0. Typefaces: [Hind](https://fonts.google.com/specimen/Hind), by Indian Type Foundry, and [B612 Mono](https://b612-font.com/), from the family designed for Airbus cockpit displays, for raw reports.
