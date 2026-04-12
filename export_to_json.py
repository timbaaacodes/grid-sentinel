"""
export_to_json.py - Convert predictions DataFrame to Grid Sentinel JSON

Usage:
    python export_to_json.py predictions.csv public/data/

Output structure:
    public/data/manifest.json
    public/data/static.json          (station metadata, no WKT geometry)
    public/data/YYYY-MM-DD.json      (per-date weather + risk)
    public/data/wkt/AT_XXXXX.json    (supply area WKT, one file per station)
"""

import os, sys, re, json
import pandas as pd


def extract_lat_lon(geometry_str):
    m = re.search(r"POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)", str(geometry_str))
    return (float(m.group(2)), float(m.group(1))) if m else (None, None)


def load_csv(path):
    if os.path.exists(path):
        print(f"Loading: {path}")
        return pd.read_csv(path)
    base, ext = os.path.splitext(path)
    folder = os.path.dirname(path) or "."
    stem = os.path.basename(base)
    dfs, i = [], 1
    while True:
        chunk = os.path.join(folder, f"{stem}_part{i}{ext}")
        if not os.path.exists(chunk):
            break
        print(f"  chunk: {chunk}")
        dfs.append(pd.read_csv(chunk))
        i += 1
    if not dfs:
        raise FileNotFoundError(f"No file at '{path}' and no chunks found.")
    return pd.concat(dfs, ignore_index=True)


def safe_filename(s):
    """Convert a station code/name to a safe filename slug.
    Must stay in sync with wktFilename() in App.jsx."""
    return re.sub(r"[^\w\-]", "_", str(s).strip())


# ── Columns per category ─────────────────────────────────────────────

WEATHER_COLS = [
    "station_name", "forecast_date",
    "hu", "tg", "tx", "tn", "fg", "rr", "qq", "rain_sum",
    "wind_severity", "rain_severity",
    "is_multi_hazard", "is_severe_multi_hazard",
    "is_freezing", "is_severe_cold", "is_very_hot",
    "is_heavy_rain", "is_strong_wind", "is_storm_wind",
    "is_gale_force", "is_severe_gale", "is_very_dry", "is_very_humid",
    "weather_risk_score",
    "lowland_river_flood", "wind_coastal_risk", "storm_coastal",
    "rain_landslide_risk", "highland_rain_hazard",
    "highland_cold", "highland_wind",
    "lowland_humidity", "lowland_flood",
    "winter_flood_risk", "summer_fire_risk",
    "rr_sum_3d", "rr_sum_7d", "rr_sum_14d",
    "consecutive_rain_days", "consecutive_heavy_rain_days",
    "rain_flood_risk_sum_7d", "flood_days_7d",
    "rr_trend_7d", "temp_trend_7d",
    "probability", "risk_class",
]

# supply_area_wkt is intentionally excluded here.
# It is written to individual wkt/{code}.json files instead,
# and fetched on demand by the app when a station is hovered.
STATIC_COLS = [
    "station_name", "installation_code", "type_of_installation",
    "lat", "lon", "elevation_m",
    "criticality_index", "population_served", "poi_count", "enterprise_count",
    "pop_score", "ent_score", "poi_score",
    "river_flood", "urban_flood", "coastal_flood",
    "landslide", "wildfire", "extreme_heat",
    "earthquake", "tsunami", "water_scarcity",
    "distance_to_coast", "distance_to_center",
    "distance_to_urban_center", "distance_to_nearest_substation",
    "substation_density_5km", "is_coastal_region",
    "is_lowland", "is_highland", "is_mountain",
]


def export_wkt(static_df, wkt_dir):
    """Write one wkt/{installation_code}.json per station that has WKT data."""
    if "supply_area_wkt" not in static_df.columns:
        print("  ! supply_area_wkt column not found - skipping WKT export")
        return 0

    os.makedirs(wkt_dir, exist_ok=True)
    written = skipped = 0

    for _, row in static_df.iterrows():
        wkt_val = row.get("supply_area_wkt")
        if not wkt_val or str(wkt_val).strip() in ("", "nan", "None"):
            skipped += 1
            continue

        code = row.get("installation_code")
        if not code or str(code).strip() in ("", "nan", "None"):
            code = row.get("station_name", f"station_{written}")

        fname = safe_filename(str(code)) + ".json"
        payload = {
            "installation_code": str(code),
            "station_name": str(row.get("station_name", "")),
            "wkt": str(wkt_val).strip(),
        }
        with open(os.path.join(wkt_dir, fname), "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        written += 1

    total_mb = sum(
        os.path.getsize(os.path.join(wkt_dir, fn))
        for fn in os.listdir(wkt_dir) if fn.endswith(".json")
    ) / 1024 / 1024
    print(f"  + wkt/ - {written} files written, {skipped} skipped ({total_mb:.1f} MB total)")
    return written


def export(input_path, output_dir):
    df = load_csv(input_path)
    print(f"  -> {len(df)} rows, {len(df.columns)} columns")

    df.columns = [c.strip() for c in df.columns]
    renames = {
        "installation code": "installation_code",
        "type of installation": "type_of_installation",
        "river flood_encoded": "river_flood",
        "urban flood_encoded": "urban_flood",
        "coastal flood_encoded": "coastal_flood",
        "landslide_encoded": "landslide",
        "wildfire_encoded": "wildfire",
        "extreme heat_encoded": "extreme_heat",
        "earthquake_encoded": "earthquake",
        "tsunami_encoded": "tsunami",
        "water scarcity_encoded": "water_scarcity",
    }
    for old, new in renames.items():
        if old in df.columns and new not in df.columns:
            df.rename(columns={old: new}, inplace=True)

    if "forecast_date" in df.columns and "date" not in df.columns:
        df.rename(columns={"forecast_date": "date"}, inplace=True)
    elif "forecast_date" in df.columns:
        df["date"] = df["forecast_date"]
    df["date"] = pd.to_datetime(df["date"]).dt.strftime("%Y-%m-%d")
    df["forecast_date"] = df["date"]

    if "lat" not in df.columns or "lon" not in df.columns:
        if "geometry" in df.columns:
            print("  -> Extracting lat/lon from geometry")
            coords = df["geometry"].apply(extract_lat_lon)
            df["lat"] = coords.apply(lambda x: x[0])
            df["lon"] = coords.apply(lambda x: x[1])

    dates = sorted(df["date"].unique())
    stations = df["station_name"].nunique() if "station_name" in df.columns else "?"
    print(f"  -> {stations} stations x {len(dates)} dates")

    os.makedirs(output_dir, exist_ok=True)

    for d in dates:
        day = df[df["date"] == d]
        cols = [c for c in WEATHER_COLS if c in day.columns]
        recs = json.loads(day[cols].to_json(orient="records", force_ascii=False))
        p = os.path.join(output_dir, f"{d}.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(recs, f, ensure_ascii=False)
        mb = os.path.getsize(p) / 1024 / 1024
        print(f"  + {d}.json - {len(recs)} stations ({mb:.2f} MB)")

    static = df.sort_values("date").groupby("station_name").first().reset_index()
    cols = [c for c in STATIC_COLS if c in static.columns]
    recs = json.loads(static[cols].to_json(orient="records", force_ascii=False))
    p = os.path.join(output_dir, "static.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(recs, f, ensure_ascii=False)
    mb = os.path.getsize(p) / 1024 / 1024
    print(f"  + static.json - {len(recs)} stations ({mb:.2f} MB)")

    wkt_dir = os.path.join(output_dir, "wkt")
    wkt_count = export_wkt(static, wkt_dir)

    # Copy MeteoAlarm warnings JSON (produced by run_model.py) into output
    import shutil
    meteoalarm_src = os.path.join(
        os.path.dirname(os.path.abspath(input_path)), "DATA", "09_LIVE_DATA", "meteoalarm.json"
    )
    # Also check relative to script location
    if not os.path.exists(meteoalarm_src):
        meteoalarm_src = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "DATA", "09_LIVE_DATA", "meteoalarm.json"
        )
    meteoalarm_dst = os.path.join(output_dir, "meteoalarm.json")
    if os.path.exists(meteoalarm_src):
        shutil.copy2(meteoalarm_src, meteoalarm_dst)
        print(f"  + meteoalarm.json (copied from {meteoalarm_src})")
    else:
        # Write an empty array so the frontend doesn't 404
        with open(meteoalarm_dst, "w") as f:
            json.dump([], f)
        print(f"  + meteoalarm.json (empty — no source found at {meteoalarm_src})")

    manifest = {
        "dates": dates,
        "stations": len(recs),
        "wkt_available": wkt_count > 0,
        "model_run": dates[-1] if dates else None,
    }
    with open(os.path.join(output_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"  + manifest.json")

    print(f"\nDone. Output written to: {output_dir}")
    print(f"  static.json : {os.path.getsize(os.path.join(output_dir, 'static.json')) / 1024 / 1024:.1f} MB (no WKT)")
    print(f"  wkt/        : {wkt_count} supply area files, fetched on demand")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python export_to_json.py <input.csv> <output_dir>")
        print("  e.g. python export_to_json.py predictions.csv public/data/")
        sys.exit(1)
    export(sys.argv[1], sys.argv[2])