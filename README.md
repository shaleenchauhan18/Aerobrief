# AeroBrief

Live flight dispatch dashboard for 15 Indian airports: METAR/TAF decoding, runway wind analysis, atmospheric risk and fuel planning. For training and study only, not operational use.

## Run

```powershell
python -m venv venv
.\venv\Scripts\python -m pip install -r backend\requirements.txt
.\venv\Scripts\python -m uvicorn backend.main:app --port 8000
```

Open http://localhost:8000. API documentation is at http://localhost:8000/docs.

## Test

```powershell
.\venv\Scripts\python -m pip install -r requirements-dev.txt
.\venv\Scripts\python -m pytest
node --test
```

`node --test` covers the forecast timeline and E6B maths and needs Node.js 22 or later.

## Notes

- Weather comes from AviationWeather.gov and is cached for five minutes. If it is unreachable, clearly labelled sample data is shown.
- Wind components use true headings, matching METAR wind. The wind-rose shows both wind and runway as magnetic.
- Goa Dabolim is `VOGO`; the former code `VAGO` is accepted as an alias.
- In `airports.json`, `ils_verified: false` means the ILS category for that runway end has not been confirmed. Check AIP India.
- Alternates are ranked within 250 NM: half the score is distance, half is the smallest of the visibility, ceiling and crosswind margins. They use current METARs, not the forecast at arrival.
- TAF charts show the worse value while a `BECMG` change is under way. Shading includes `TEMPO` and `PROB` conditions.
- Aircraft figures are typical planning values. Fuel estimates assume still air.
