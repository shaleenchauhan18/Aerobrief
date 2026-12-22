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
```

## Notes

- Weather comes from AviationWeather.gov and is cached for five minutes. If it is unreachable, clearly labelled sample data is shown.
- Wind components use true headings, matching METAR wind. The wind-rose shows both wind and runway as magnetic.
- Goa Dabolim is `VOGO`; the former code `VAGO` is accepted as an alias.
- In `airports.json`, `ils_verified: false` means the ILS category for that runway end has not been confirmed. Check AIP India.
- Aircraft figures are typical planning values. Fuel estimates assume still air.
