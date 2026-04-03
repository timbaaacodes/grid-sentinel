# Grid Sentinel PT ⚡

Real-time substation disturbance probability and risk monitoring for the Portuguese electrical grid.

 ![Risk Map](https://img.shields.io/badge/status-active-3ddc84) ![License](https://img.shields.io/badge/license-academic-5eaaff)

## Features

- **Interactive Risk Map** — Portugal-wide view of substations, color-coded by risk class with hover details
- **Analytics Dashboard** — KPIs, risk distribution, disturbance probability ranking, criticality vs. disturbance scatter plot
- **Weather & Hazards** — Network-wide hazard exposure (9 natural hazards), weather risk rankings, spatial flags
- **Criticality Index** — Full table with population/enterprise/POI scores and composite index
- **Detailed Popups** — Per-station view with gauges, weather, hazard bars, and auto-derived risk reasons

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Start dev server
npm run dev

# 3. Open http://localhost:5173
```

## Data Pipeline

### Option A: Static JSON (recommended for deployment)

Export your predictions DataFrame to JSON using the included script:

```bash
python export_to_json.py predictions.csv public/substations.json
```

The script:
- Reads your full 158-column CSV
- Groups by `station_name`, keeping only the latest forecast date
- Extracts lat/lon from the `geometry` column if needed
- Writes a clean JSON array with only the columns the dashboard uses

### Option B: CSV Upload

Users can also upload a CSV directly through the dashboard's upload button. It auto-groups by station and picks the latest date.

### Option C: Pandas direct export

```python
import json

# Your predictions DataFrame
cols = [
    "station_name", "installation_code", "type_of_installation",
    "lat", "lon", "date", "elevation_m",
    "hu", "tg", "tx", "tn", "fg", "rr", "rain_sum",
    "probability", "risk_class", "criticality_index",
    "population_served", "pop_score", "ent_score", "poi_score",
    "weather_stress_index", "weather_risk_score",
    "hazard_activation_score", "total_hazard_risk",
    "river flood_encoded", "urban flood_encoded", "coastal flood_encoded",
    "landslide_encoded", "wildfire_encoded", "extreme heat_encoded",
    "earthquake_encoded", "tsunami_encoded", "water scarcity_encoded",
    "distance_to_coast", "distance_to_urban_center",
    "is_coastal_region", "fire_weather", "flood_prone",
]

latest = df.sort_values("date").groupby("station_name").last().reset_index()
latest[cols].to_json("public/substations.json", orient="records", force_ascii=False, indent=2)
```

## Deploy to Vercel

```bash
# 1. Push to GitHub
git init
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/YOUR_USER/grid-sentinel.git
git push -u origin main

# 2. Go to https://vercel.com/new
# 3. Import your repo — Vercel auto-detects Vite
# 4. Click Deploy → live in ~30 seconds
```

### Alternative: Netlify

```bash
npm run build       # Creates dist/ folder
# Drag dist/ folder to https://app.netlify.com/drop
```

### Alternative: GitHub Pages

Uncomment the `base` line in `vite.config.js`:
```js
base: '/grid-sentinel/',
```
Then:
```bash
npm run build
# Push dist/ to gh-pages branch
```

## Updating Data

To refresh forecasts:
1. Run your model pipeline to produce a new CSV
2. Run `python export_to_json.py new_predictions.csv public/substations.json`
3. Commit and push — Vercel/Netlify auto-redeploy

For automated updates, add this to a cron job or CI/CD pipeline.

## Project Structure

```
grid-sentinel/
├── public/
│   └── substations.json      ← Your data goes here
├── src/
│   ├── App.jsx                ← Main dashboard (all views)
│   └── main.jsx               ← React entry point
├── export_to_json.py          ← DataFrame → JSON converter
├── index.html
├── package.json
├── vite.config.js
└── README.md
```

## Tech Stack

- **React 18** + **Vite 5** — fast dev server and optimized builds
- **Pure CSS-in-JS** — no external UI libraries, zero config
- **JetBrains Mono** + **Inter** — clean, technical typography

## License

Academic / research use. Built for the Portuguese electrical grid risk monitoring project.
