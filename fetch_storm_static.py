"""
fetch_storm_static.py — Generate static storm demo data for Jan 28–31 2026
===========================================================================

Mirrors daily_run() in run_model.py exactly, but:
  • Fetches weather from the Open-Meteo ARCHIVE API for Jan 1–31 2026
    (wider window so 14-day rolling features are populated on Jan 28)
  • Targets forecast dates Jan 28–31 2026 instead of today+3
  • Writes output to public/data/storm/ instead of predictions.csv

Run once from the repo root (with the grid-sentinel conda env active):
    python fetch_storm_static.py

The resulting public/data/storm/ folder is committed to git and is never
touched by the nightly GitHub Actions workflow.

Caching: archive API responses are cached in .cache_storm/ permanently,
so re-runs after a rate-limit interruption are fast.
"""

import os, sys, json, time, traceback
import numpy as np
import pandas as pd
import geopandas as gpd
import joblib
from pathlib import Path
from tqdm.auto import tqdm

# ── Import everything we need from run_model ──────────────────────────────────
sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_model import (
    ROOT, DATA, live, data_path,
    SEASON_MAP,
    build_forecast_features,
    assign_risk_bins,
)

# ── Configuration ─────────────────────────────────────────────────────────────

STORM_DATES = ["2026-01-28", "2026-01-29", "2026-01-30", "2026-01-31"]
FETCH_START = "2026-01-01"   # extra padding so 14-day rolling windows are full
FETCH_END   = "2026-02-03"
OUTPUT_DIR  = ROOT / "public" / "data" / "storm"

# Same columns as export_to_json.py WEATHER_COLS + STATIC_COLS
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


# ═════════════════════════════════════════════════════════════════════════════
# ARCHIVE WEATHER FETCH
# ═════════════════════════════════════════════════════════════════════════════

def fetch_archive_weather(weather_stations_gdf, start_date, end_date):
    """
    Fetch from Open-Meteo Archive API for every unique (lat, lon).
    Returns (historical_gdf, forecast_gdf) in the same format that
    get_daily_weather_forecast() returns, so the rest of the pipeline
    is identical.  Here all rows are "historical" and the four storm
    dates are the "forecast" slice.
    """
    import openmeteo_requests
    import requests_cache
    from retry_requests import retry

    unique = pd.DataFrame({
        "latitude":  [g.y for g in weather_stations_gdf.geometry],
        "longitude": [g.x for g in weather_stations_gdf.geometry],
    }).drop_duplicates()

    cache   = requests_cache.CachedSession(".cache_storm", expire_after=-1)  # never expires
    omo     = openmeteo_requests.Client(session=retry(cache, retries=5, backoff_factor=0.2))
    url     = "https://archive-api.open-meteo.com/v1/archive"
    all_rows = []

    for _, row in tqdm(unique.iterrows(), total=len(unique), desc="Archive fetch"):
        lat, lon = row["latitude"], row["longitude"]
        params = {
            "latitude": lat, "longitude": lon,
            "start_date": start_date, "end_date": end_date,
            "daily": [
                "temperature_2m_min", "temperature_2m_max",
                "shortwave_radiation_sum", "rain_sum",
                "precipitation_sum", "temperature_2m_mean",
                "relative_humidity_2m_mean", "wind_speed_10m_mean",
            ],
            "timezone": "Europe/London",
        }
        for attempt in range(4):
            try:
                resp  = omo.weather_api(url, params=params)[0]
                daily = resp.Daily()
                times = pd.date_range(
                    start=pd.to_datetime(daily.Time() + resp.UtcOffsetSeconds(), unit="s", utc=True),
                    end=pd.to_datetime(daily.TimeEnd() + resp.UtcOffsetSeconds(), unit="s", utc=True),
                    freq=pd.Timedelta(seconds=daily.Interval()),
                    inclusive="left",
                )
                df = pd.DataFrame({
                    "date":                      times,
                    "latitude":                  lat,
                    "longitude":                 lon,
                    "temperature_2m_min":        daily.Variables(0).ValuesAsNumpy(),
                    "temperature_2m_max":        daily.Variables(1).ValuesAsNumpy(),
                    "shortwave_radiation_sum":   daily.Variables(2).ValuesAsNumpy(),
                    "rain_sum":                  daily.Variables(3).ValuesAsNumpy(),
                    "precipitation_sum":         daily.Variables(4).ValuesAsNumpy(),
                    "temperature_2m_mean":       daily.Variables(5).ValuesAsNumpy(),
                    "relative_humidity_2m_mean": daily.Variables(6).ValuesAsNumpy(),
                    "wind_speed_10m_mean":       daily.Variables(7).ValuesAsNumpy(),
                })
                all_rows.append(df)
                break
            except Exception as e:
                if "Minutely API request limit" in str(e) and attempt < 3:
                    print(f"\n  Rate limit hit — waiting 65 s...")
                    time.sleep(65)
                else:
                    print(f"\n  ⚠ ({lat:.3f}, {lon:.3f}): {e}")
                    break
        time.sleep(0.07)   # ~14 req/s — stays under the 60/min free-tier limit

    if not all_rows:
        raise RuntimeError("Archive fetch returned no data — check .cache_storm/ and API status.")

    combined = pd.concat(all_rows, ignore_index=True)

    # Rename to match what the rest of the pipeline expects
    combined = combined.rename(columns={
        "temperature_2m_mean":       "tg",
        "temperature_2m_min":        "tn",
        "temperature_2m_max":        "tx",
        "precipitation_sum":         "rr",
        "wind_speed_10m_mean":       "fg",
        "relative_humidity_2m_mean": "hu",
        "shortwave_radiation_sum":   "qq",
        # keep rain_sum as-is (used later)
    })
    combined["date"]        = pd.to_datetime(combined["date"]).dt.tz_localize(None)
    combined["location_id"] = (
        combined["latitude"].astype(str) + "," + combined["longitude"].astype(str)
    )

    print(f"  Fetched {len(combined)} station-day rows  "
          f"({combined['date'].min().date()} → {combined['date'].max().date()})")

    # Split into historical (everything before storm dates) and
    # "forecast" (the four storm dates) — same API contract as daily_run
    combined["date_str"] = combined["date"].dt.strftime("%Y-%m-%d")
    storm_set   = set(STORM_DATES)
    historical  = combined[~combined["date_str"].isin(storm_set)].drop(columns="date_str").copy()
    forecast    = combined[ combined["date_str"].isin(storm_set)].drop(columns="date_str").copy()

    print(f"  Historical: {historical.shape}  "
          f"({historical['date'].min().date()} to {historical['date'].max().date()})")
    print(f"  Storm slice: {forecast.shape}  "
          f"({forecast['date'].min().date()} to {forecast['date'].max().date()})")
    if len(forecast) == 0:
        avail = sorted(combined["date_str"].unique())
        raise RuntimeError(
            f"Storm dates {STORM_DATES} not found in archive data.\n"
            f"Available dates: {avail[:5]} … {avail[-5:]}"
        )

    def to_geodf(df):
        return gpd.GeoDataFrame(
            df, geometry=gpd.points_from_xy(df["longitude"], df["latitude"]), crs="EPSG:4326"
        )

    return to_geodf(historical), to_geodf(forecast)


# ═════════════════════════════════════════════════════════════════════════════
# EXPORT HELPERS  (mirrors export_to_json.py)
# ═════════════════════════════════════════════════════════════════════════════

def export_storm_json(df, output_dir):
    """Write per-date JSON files + manifest to output_dir."""
    import re

    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    dates = sorted(df["forecast_date"].astype(str).unique())

    # Ensure dates are readable strings, not Unix timestamps
    if pd.api.types.is_datetime64_any_dtype(df["forecast_date"]):
        df["forecast_date"] = df["forecast_date"].dt.strftime("%Y-%m-%d")
    if "date" in df.columns and pd.api.types.is_datetime64_any_dtype(df["date"]):
        df["date"] = pd.to_datetime(df["date"]).dt.strftime("%Y-%m-%d")

    for d in dates:
        day  = df[df["forecast_date"].astype(str) == d]
        cols = [c for c in WEATHER_COLS if c in day.columns]
        recs = json.loads(day[cols].to_json(orient="records", force_ascii=False))
        out  = output_dir / f"{d}.json"
        out.write_text(json.dumps(recs, ensure_ascii=False))
        print(f"  + {d}.json  ({len(recs)} stations,  {out.stat().st_size / 1024:.0f} KB)")

    manifest = {
        "dates":        dates,
        "stations":     int(df["station_name"].nunique()) if "station_name" in df.columns else 0,
        "event":        "Storm Kristin",
        "description":  "Historical storm event — Jan 28–31 2026",
        "generated_at": pd.Timestamp.now().isoformat(),
        "static":       True,
    }
    (output_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"  + manifest.json  ({len(dates)} dates)")


# ═════════════════════════════════════════════════════════════════════════════
# MAIN PIPELINE  — mirrors daily_run() step for step
# ═════════════════════════════════════════════════════════════════════════════

def run_storm_pipeline():
    print("=" * 60)
    print("STORM STATIC GENERATION — Kristin  Jan 28–31 2026")
    print("=" * 60)

    # ── [1] Load static artefacts (identical to daily_run) ─────────────────
    print("\n[1] Loading static model artefacts...")
    substation_gdf   = gpd.read_file(str(live("LIVE_MODEL_substation_static.geojson")))
    weather_stations = gpd.read_file(str(live("LIVE_MODEL_weather_stations_static.geojson")))

    cal              = np.load(str(live("LIVE_MODEL_calibration_refs.npz")))
    calibration_refs = {k: cal[k] for k in cal.files}

    stats_path = ROOT / "weather_extreme_baseline_stats_v2.csv"
    if not stats_path.exists():
        sys.exit(f"✗  Missing {stats_path} — run `python run_model.py --prepare` first.")
    stats_df = pd.read_csv(str(stats_path))
    print(f"   stats_df: {len(stats_df)} rows, cols: {list(stats_df.columns)}")

    model_dir = ROOT / "models" / "GB_final_v5"
    model     = joblib.load(model_dir / "cal_cv_full.pkl")
    scaler    = joblib.load(model_dir / "scaler.pkl")
    encoder_path = model_dir / "categorical_encoder.pkl"
    encoder   = joblib.load(encoder_path) if encoder_path.exists() else None

    with open(model_dir / "risk_config.json") as f:
        risk_config = json.load(f)
    with open(model_dir / "metadata.json") as f:
        meta = json.load(f)

    print(f"   Model: {type(model).__name__}  |  "
          f"Risk thresholds: {risk_config['thresholds']}")

    # ── [2] Fetch archive weather ───────────────────────────────────────────
    print(f"\n[2] Fetching Open-Meteo archive weather ({FETCH_START} → {FETCH_END})...")
    historical_gdf, forecast_gdf = fetch_archive_weather(
        weather_stations, FETCH_START, FETCH_END
    )

    # ── [3] Build forecast features (identical call to daily_run) ──────────
    print("\n[3] Building forecast features...")
    # build_forecast_features divides fg by 3.6 assuming km/h input.
    # Open-Meteo archive already returns m/s, so pre-multiply to cancel that out.
    for gdf in [historical_gdf, forecast_gdf]:
        if "fg" in gdf.columns:
            gdf["fg"] = gdf["fg"] * 3.6   # m/s → fake km/h so /3.6 restores m/s

    forecast_features, errors = build_forecast_features(        substations_gdf=substation_gdf,
        forecast_df=forecast_gdf,
        weather_gdf_historical=historical_gdf,
        lookback_days=14,
        n_closest=5,
        historical_stats=stats_df,
        calibration_refs=calibration_refs,
        debugg=True,
        extra_cols=["nominal voltage (v)", "elevation_m"],
    )
    if errors:
        print(f"  {len(errors)} errors (first 3): {errors[:3]}")

    # ── [4] Score (identical to daily_run) ─────────────────────────────────
    print("\n[4] Scoring...")
    result_gdf = forecast_features.copy()
    if "lon" not in result_gdf.columns:
        result_gdf["lon"] = result_gdf.geometry.x
    if "lat" not in result_gdf.columns:
        result_gdf["lat"] = result_gdf.geometry.y

    all_feature_names = meta["feature_names"]

    if encoder is None:
        categorical_cols      = []
        numeric_feature_names = list(all_feature_names)
        print("   Encoder is None — treating all features as numeric.")
    else:
        categorical_cols      = list(getattr(encoder, "feature_names_in_",
                                             meta.get("categorical_cols", [])))
        ohe_cols              = list(encoder.get_feature_names_out())
        numeric_feature_names = [f for f in all_feature_names if f not in ohe_cols]

    print(f"   Categorical cols: {categorical_cols}")

    for col in categorical_cols:
        if col not in result_gdf.columns:
            result_gdf[col] = "Subestação" if col == "type of installation" else "Unknown"

    missing_num = [f for f in numeric_feature_names if f not in result_gdf.columns]
    if missing_num:
        print(f"   WARNING — missing numeric features: {missing_num}")

    X_num = result_gdf.reindex(columns=numeric_feature_names, fill_value=0).fillna(0).values
    X_cat = (encoder.transform(result_gdf[categorical_cols].fillna("Unknown"))
             if encoder is not None and categorical_cols
             else np.empty((len(result_gdf), 0)))
    X_combined = np.hstack([X_num, X_cat])
    assert X_combined.shape[1] == len(all_feature_names), \
        f"Shape mismatch: got {X_combined.shape[1]}, expected {len(all_feature_names)}"

    X_scaled = scaler.transform(X_combined)
    probas   = model.predict_proba(X_scaled)[:, 1]

    result_gdf["probability"] = probas
    risk_labels = assign_risk_bins(
        probas,
        df=result_gdf,
        calm_factor=1.5,                         # same as daily_run
        thresholds=risk_config["thresholds"],
        labels=risk_config.get("labels"),
        debug=True,
    )
    result_gdf["risk_class"] = risk_labels

    print(f"\n   Probability range: {probas.min():.3f} – {probas.max():.3f}")
    print("   Risk distribution:")
    print(result_gdf["risk_class"].value_counts().to_string())

    # ── [5] Merge criticality (identical to daily_run) ─────────────────────
    print("\n[5] Merging criticality data...")
    criticality_gdf = gpd.read_file(
        str(data_path("06_Output", "Criticality_Index_Output_26022026.geojson"))
    )

    result_gdf = result_gdf[
        result_gdf["installation code"].notna() &
        (result_gdf["installation code"].str.strip() != "") &
        result_gdf["lon"].notna() & result_gdf["lat"].notna() &
        (result_gdf["lon"] != 0) & (result_gdf["lat"] != 0)
    ]

    criticality_cols = ["installation_code", "station_name", "supply_area_wkt",
                        "population_served", "pop_score", "ent_score", "poi_score",
                        "poi_count", "enterprise_count", "criticality_index"]
    criticality_cols = [c for c in criticality_cols if c in criticality_gdf.columns]

    merged = result_gdf.merge(
        criticality_gdf[criticality_cols],
        left_on="installation code", right_on="installation_code", how="left",
    )

    # ── [6] Drop identical set of columns as daily_run ─────────────────────
    drop_auto = [c for c in merged.columns if
                 "extreme_indicator" in c or "is_extreme" in c or
                 c == "iso_week" or c in ["is_winter", "is_spring", "is_summer", "is_autumn"]]
    drop_auto.append("installation_code")

    manual_drop = [
        "date", "month", "month_name", "temp_severity", "humidity_severity",
        "weather_stress_index", "temp_range_severity", "extreme_hazard_count",
        "is_torrential_rain", "temp_range", "temp_std", "temp_normalized",
        "wind_energy", "wind_power", "rain_intensity", "ice_wind_hazard",
        "severe_ice_wind", "storm_index", "severe_storm", "heat_humidity_stress",
        "wind_chill_effect", "rain_with_sun", "wind_rain_extreme", "temp_wind_extreme",
        "is_peak_demand", "month_sin", "month_cos", "week_sin", "week_cos",
        "risk_level", "is_critical_conditions", "total_hazard_risk", "avg_hazard_risk",
        "max_hazard_risk", "high_risk_hazards", "is_multi_hazard_site",
        "elevation_category", "is_mid_elevation", "is_mountain",
        "elevation_normalized", "flood_exposure", "flood_prone", "rain_flood_risk",
        "extreme_rain_flood", "heavy_rain_flood", "urban_flood_active",
        "heat_fire_risk", "fire_weather", "extreme_fire_weather", "wind_fire_risk",
        "heat_exposure_stress", "heat_water_stress", "extreme_heat_active",
        "elevation_temp_gradient", "compound_weather_hazard", "is_compound_critical",
        "stress_hazard_product", "high_stress_high_risk", "summer_drought_stress",
        "hazard_activation_score", "is_hazard_activated",
        "fg_max_3d", "fg_max_7d", "fg_max_14d",
        "tx_max_7d", "tn_min_7d", "temp_range_max_7d",
        "consecutive_extreme_days", "consecutive_freeze_days", "consecutive_wind_extreme_days",
        "weather_stress_mean_7d", "weather_stress_max_7d", "weather_risk_mean_7d",
        "hazard_activation_mean_7d", "hazard_activation_max_7d",
        "multi_hazard_days_7d", "severe_multi_hazard_days_7d",
        "temp_std_7d", "wind_std_7d", "weather_stress_std_7d",
        "fg_trend_7d", "wind_rain_product_7d", "storm_days_7d",
    ]

    all_drop = list(set(drop_auto + [c for c in manual_drop if c in merged.columns]))
    merged   = merged.drop(columns=all_drop, errors="ignore")
    merged   = merged.rename(columns={"installation code": "installation_code"})

    # Rename hazard encoded cols to match export_to_json STATIC_COLS naming
    hazard_renames = {
        "river flood_encoded":   "river_flood",
        "urban flood_encoded":   "urban_flood",
        "coastal flood_encoded": "coastal_flood",
        "landslide_encoded":     "landslide",
        "wildfire_encoded":      "wildfire",
        "extreme heat_encoded":  "extreme_heat",
        "earthquake_encoded":    "earthquake",
        "tsunami_encoded":       "tsunami",
        "water scarcity_encoded":"water_scarcity",
        "type of installation":  "type_of_installation",
    }
    merged = merged.rename(columns={k: v for k, v in hazard_renames.items() if k in merged.columns})

    print(f"\n   {len(merged)} rows  |  "
          f"{merged['installation_code'].nunique() if 'installation_code' in merged.columns else '?'} substations")

    # ── [7] Export to public/data/storm/ ───────────────────────────────────
    print(f"\n[6] Exporting to {OUTPUT_DIR} ...")
    export_storm_json(merged, OUTPUT_DIR)

    print(f"\n✓  Done.")
    print(f"   Commit public/data/storm/ to git.")
    print(f"   The nightly workflow will not overwrite these files.")


if __name__ == "__main__":
    run_storm_pipeline()