"""
run_model.py - Grid Sentinel PT: Nightly prediction pipeline
Derived from: 11_A_B_LiveModel_Deployment_v3.ipynb

Usage:
    python run_model.py                  # daily run (default)
    python run_model.py --prepare        # one-time setup (run when static data changes)
    python run_model.py --test           # daily run with 30-station subset (fast check)

Folder layout expected (relative to this script):
    .env                                 # GOOGLE_API_KEY_=your_key
    weather_extreme_baseline_stats_v2.csv
    DATA/
        02_substation/   Full_Substation_Data_extracted_15_11_2025.geojson
        03_hazard/       INCOMPLETE_HAZARD_DATA_EXTRACTED_15_11_2025.geojson
        01_weather/      weather_data_portugal_openmeteo.csv
                         weather_data_portugal_extreme_weather_incl_v3.csv
        04_outage/       Outage_data_merged_v1.geojson
        06_Output/       Criticality_Index_Output_26022026.geojson
        09_LIVE_DATA/    (written by this script)
    models/
        GB_final_v5/     cal_cv_full.pkl  scaler.pkl
                         categorical_encoder.pkl  (may be None/absent)
                         risk_config.json  metadata.json
"""

import os, sys, json, time, traceback, argparse
import numpy as np
import pandas as pd
import geopandas as gpd
from pathlib import Path
from shapely.geometry import Point
from shapely import wkt
from tqdm.auto import tqdm
from dotenv import load_dotenv

load_dotenv()
API_KEY = os.getenv("GOOGLE_API_KEY_", "")

# ── Path helpers ──────────────────────────────────────────────────────────────

ROOT = Path(__file__).parent
DATA = ROOT / "DATA"

def data_path(subfolder, filename):
    return DATA / subfolder / filename

def live(filename):
    p = DATA / "09_LIVE_DATA" / filename
    p.parent.mkdir(parents=True, exist_ok=True)
    return p

# ── Constants ─────────────────────────────────────────────────────────────────

HAZARD_ENCODING = {
    "high": 1.0, "medium": 0.67, "low": 0.33,
    "very low": 0.17, "no data": 0.0, None: 0.0,
}
HAZARD_COLS_RAW = [
    "river flood", "urban flood", "coastal flood",
    "landslide", "wildfire", "extreme heat",
    "earthquake", "tsunami", "water scarcity",
]
SEASON_MAP = {
    12: "Winter", 1: "Winter",  2: "Winter",
    3:  "Spring", 4: "Spring",  5: "Spring",
    6:  "Summer", 7: "Summer",  8: "Summer",
    9:  "Autumn", 10: "Autumn", 11: "Autumn",
}

# ═════════════════════════════════════════════════════════════════════════════
# INLINED: ExtremeIndicator.add_zscore_columns_from_stats
#
# stats_df is a DataFrame loaded from weather_extreme_baseline_stats_v2.csv.
# Expected columns: location_id, season, variable, mean, std
# (or any superset — we filter to the right location + season before computing)
# ═════════════════════════════════════════════════════════════════════════════

def add_zscore_columns_from_stats(df, stats_df, season, location_id, debugg=False):
    """
    Add z-score extreme indicators using season- and location-aware baselines.

    Mirrors ExtremeIndicator.add_zscore_columns_from_stats from v3 notebook.

    Args:
        df:          DataFrame with weather variables (tg, tn, tx, rr, fg, hu, qq)
        stats_df:    DataFrame from weather_extreme_baseline_stats_v2.csv
                     Must have columns: location_id, season, variable, mean, std
        season:      str — one of 'Winter', 'Spring', 'Summer', 'Autumn'
        location_id: str — nearest station id used to select the right baseline row
        debugg:      bool

    Returns:
        df with *_extreme_indicator and *_is_extreme columns added
    """
    z_threshold = 1.645
    weather_vars = ["tg", "tn", "tx", "rr", "fg", "hu", "qq"]

    # Filter stats to this location + season
    mask = (stats_df["location_id"] == location_id) & (stats_df["season"] == season)
    local_stats = stats_df[mask]

    # Fall back to season-only if location not found
    if local_stats.empty:
        mask = stats_df["season"] == season
        local_stats = stats_df[mask]
        if debugg:
            print(f"  No stats for location {location_id}/{season} — using season-wide baseline")

    # Build a simple lookup: variable -> {mean, std}
    if not local_stats.empty and "variable" in local_stats.columns:
        stats_lookup = {
            row["variable"]: {"mean": row["mean"], "std": row["std"]}
            for _, row in local_stats.iterrows()
            if row["variable"] in weather_vars
        }
    else:
        # Fallback: stats_df has one row per (location, season) with var columns directly
        # i.e. columns like tg_mean, tg_std, fg_mean, fg_std ...
        stats_lookup = {}
        row = local_stats.iloc[0] if not local_stats.empty else pd.Series()
        for var in weather_vars:
            m_col = f"{var}_mean"
            s_col = f"{var}_std"
            if m_col in row.index and s_col in row.index:
                stats_lookup[var] = {"mean": float(row[m_col]), "std": float(row[s_col])}

    # Final fallback — Portugal-wide climatology
    DEFAULT_STATS = {
        "tg": {"mean": 15.5, "std": 5.5}, "tn": {"mean": 10.0, "std": 5.0},
        "tx": {"mean": 21.0, "std": 6.5}, "rr": {"mean": 3.0,  "std": 8.0},
        "fg": {"mean": 3.5,  "std": 2.0}, "hu": {"mean": 72.0, "std": 14.0},
        "qq": {"mean": 160.0,"std": 70.0},
    }

    for var in weather_vars:
        if var not in df.columns:
            continue
        s = stats_lookup.get(var, DEFAULT_STATS.get(var, {"mean": 0, "std": 1}))
        mu, sigma = s["mean"], max(s["std"], 1e-6)

        df[f"{var}_extreme_indicator"] = (df[var] - mu) / sigma

        if var in ("fg", "tx"):
            df[f"{var}_is_extreme"] = (df[f"{var}_extreme_indicator"] > z_threshold).astype(int)
        elif var == "tn":
            df[f"{var}_is_extreme"] = (df[f"{var}_extreme_indicator"] < -z_threshold).astype(int)
        else:
            df[f"{var}_is_extreme"] = (df[f"{var}_extreme_indicator"].abs() > z_threshold).astype(int)

    if debugg:
        n_ext = sum(df[f"{v}_is_extreme"].sum() for v in weather_vars if f"{v}_is_extreme" in df.columns)
        print(f"  zscore [{season}/{location_id[:20]}]: {n_ext} extreme flags across {len(df)} rows")

    return df


# ═════════════════════════════════════════════════════════════════════════════
# INLINED: ie.assign_risk_bins with calm_factor
#
# calm_factor: when the overall probability distribution is low (calm weather),
# thresholds are scaled up to reduce false positives.
# ═════════════════════════════════════════════════════════════════════════════

def assign_risk_bins(probas, df=None, thresholds=None, labels=None, calm_factor=1.0, debug=False):
    """
    Assign risk class labels to probability array.

    thresholds + labels formats supported:
      - dict:        {"medium": 0.25, "elevated": 0.50, "high": 0.75}
      - bare list + labels list:
            thresholds=[0.15, 0.30, 0.70], labels=["low","medium","elevated","high"]
            → prob < 0.15 = labels[0], 0.15–0.30 = labels[1], etc.
      - list of pairs:  [["medium", 0.25], ["elevated", 0.50], ...]
      - list of dicts:  [{"label": "medium", "threshold": 0.25}, ...]
    """
    DEFAULT = {"medium": 0.25, "elevated": 0.50, "high": 0.75}

    if thresholds is None:
        thresholds = DEFAULT

    # Normalise to dict
    if isinstance(thresholds, dict):
        thresh_dict = thresholds
    elif isinstance(thresholds, (list, tuple)):
        if len(thresholds) == 0:
            thresh_dict = DEFAULT
        elif isinstance(thresholds[0], (list, tuple)):
            # [["medium", 0.25], ...]
            thresh_dict = {str(k): float(v) for k, v in thresholds}
        elif isinstance(thresholds[0], dict):
            # [{"label": "medium", "threshold": 0.25}, ...]
            thresh_dict = {}
            for item in thresholds:
                label = item.get("label") or item.get("name") or item.get("risk_class")
                value = item.get("threshold") or item.get("value") or item.get("cutoff")
                if label and value is not None:
                    thresh_dict[str(label)] = float(value)
        elif labels is not None:
            # Bare list of cutoffs + separate labels list
            # e.g. thresholds=[0.15,0.30,0.70], labels=["low","medium","elevated","high"]
            # labels[0] is the default (below all thresholds)
            # thresholds[i] is the lower bound for labels[i+1]
            thresh_dict = {
                str(labels[i + 1]): float(thresholds[i])
                for i in range(len(thresholds))
                if i + 1 < len(labels)
            }
        else:
            # Bare list, no labels — map to medium/elevated/high
            keys = ["medium", "elevated", "high"]
            thresh_dict = {keys[i]: float(v) for i, v in enumerate(thresholds) if i < len(keys)}
    else:
        thresh_dict = DEFAULT

    if debug:
        print(f"  Thresholds (normalised): {thresh_dict}")

    adjusted = dict(thresh_dict)

    # Apply calm_factor: when the overall probability distribution indicates
    # calm weather, scale thresholds up to reduce false positives.
    #
    # Trigger: p_max < elevated_threshold  →  no station is near "elevated",
    #          so this is a benign day and thresholds should be raised.
    # Partial: p_max >= elevated but p75 < medium_threshold  →  only a few
    #          outliers; apply a half-strength adjustment.
    if calm_factor != 1.0 and len(probas) > 0:
        p_max = np.max(probas)
        p75   = np.percentile(probas, 75)
        sorted_thresh = sorted(thresh_dict.values())
        medium_thresh   = sorted_thresh[0]                              # lowest = medium boundary
        elevated_thresh = sorted_thresh[1] if len(sorted_thresh) > 1 else medium_thresh

        if p_max < elevated_thresh:
            # Full calm adjustment — no station anywhere near elevated
            adjusted = {k: min(v * calm_factor, 0.99) for k, v in thresh_dict.items()}
            if debug:
                print(f"  calm_factor FULL ({calm_factor}x): p_max={p_max:.4f} < elevated={elevated_thresh:.4f}")
                print(f"  Adjusted thresholds: {adjusted}")
        elif p75 < medium_thresh:
            # Partial calm — most stations low, a few outliers
            partial = 1.0 + (calm_factor - 1.0) * 0.5
            adjusted = {k: min(v * partial, 0.99) for k, v in thresh_dict.items()}
            if debug:
                print(f"  calm_factor PARTIAL ({partial:.2f}x): p75={p75:.4f} < medium={medium_thresh:.4f}")
                print(f"  Adjusted thresholds: {adjusted}")
        elif debug:
            print(f"  calm_factor not applied: p_max={p_max:.4f}, p75={p75:.4f}")

    labels = np.full(len(probas), "low", dtype=object)
    for label, cutoff in sorted(adjusted.items(), key=lambda x: x[1]):
        labels[probas >= cutoff] = label

    if debug:
        unique, counts = np.unique(labels, return_counts=True)
        print(f"  Risk distribution: { {u: int(c) for u, c in zip(unique, counts)} }")

    return labels


# ═════════════════════════════════════════════════════════════════════════════
# CORE PIPELINE FUNCTIONS (same as v2, carried forward unchanged)
# ═════════════════════════════════════════════════════════════════════════════

def get_daily_weather_forecast(weather_stations_list, test=False):
    import openmeteo_requests
    import requests_cache
    from retry_requests import retry
    from datetime import datetime, timezone

    df_weather_stations = weather_stations_list.copy()
    unique_coords = df_weather_stations[["latitude", "longitude"]].drop_duplicates()
    if test:
        unique_coords = unique_coords.head(30)

    cache_session = requests_cache.CachedSession(".cache", expire_after=3600)
    retry_session = retry(cache_session, retries=5, backoff_factor=0.2)
    openmeteo = openmeteo_requests.Client(session=retry_session)

    url = "https://api.open-meteo.com/v1/forecast"
    all_daily, failed = [], []

    for _, row in tqdm(unique_coords.iterrows(), total=len(unique_coords), desc="Fetching weather"):
        lat, lon = row["latitude"], row["longitude"]
        params = {
            "latitude": lat, "longitude": lon,
            "daily": ["temperature_2m_min", "temperature_2m_max", "shortwave_radiation_sum",
                      "rain_sum", "precipitation_sum", "temperature_2m_mean",
                      "relative_humidity_2m_mean", "wind_speed_10m_mean"],
            "models": "jma_seamless",
            "timezone": "Europe/London",
            "past_days": 31, "forecast_days": 3,
        }
        try:
            responses = openmeteo.weather_api(url, params=params)
            response = responses[0]
            daily = response.Daily()
            daily_df = pd.DataFrame({
                "date": pd.date_range(
                    start=pd.to_datetime(daily.Time() + response.UtcOffsetSeconds(), unit="s", utc=True),
                    end=pd.to_datetime(daily.TimeEnd() + response.UtcOffsetSeconds(), unit="s", utc=True),
                    freq=pd.Timedelta(seconds=daily.Interval()), inclusive="left",
                ),
                "latitude": lat, "longitude": lon,
                "temperature_2m_min":        daily.Variables(0).ValuesAsNumpy(),
                "temperature_2m_max":        daily.Variables(1).ValuesAsNumpy(),
                "shortwave_radiation_sum":   daily.Variables(2).ValuesAsNumpy(),
                "rain_sum":                  daily.Variables(3).ValuesAsNumpy(),
                "precipitation_sum":         daily.Variables(4).ValuesAsNumpy(),
                "temperature_2m_mean":       daily.Variables(5).ValuesAsNumpy(),
                "relative_humidity_2m_mean": daily.Variables(6).ValuesAsNumpy(),
                "wind_speed_10m_mean":       daily.Variables(7).ValuesAsNumpy(),
            })
            all_daily.append(daily_df)
        except Exception as e:
            failed.append((lat, lon, str(e)))
        time.sleep(0.2)

    daily_result = pd.concat(all_daily, ignore_index=True)
    if failed:
        print(f"\n{len(failed)} locations failed:")
        for lat, lon, err in failed:
            print(f"  ({lat}, {lon}): {err}")

    daily_result = daily_result.rename(columns={
        "temperature_2m_mean": "tg", "temperature_2m_min": "tn",
        "temperature_2m_max": "tx", "precipitation_sum": "rr",
        "wind_speed_10m_mean": "fg", "relative_humidity_2m_mean": "hu",
        "shortwave_radiation_sum": "qq",
    })
    today = pd.Timestamp(datetime.now(timezone.utc)).normalize()
    historical = daily_result[daily_result["date"] < today]
    forecast   = daily_result[daily_result["date"] >= today].groupby(["latitude", "longitude"]).head(3)
    print(f"Historical: {historical.shape}  ({historical['date'].min().date()} to {historical['date'].max().date()})")
    print(f"Forecast:   {forecast.shape}  ({forecast['date'].min().date()} to {forecast['date'].max().date()})")
    return historical, forecast


def add_elevation_from_google(gdf, api_key, batch_size=100, debug=False):
    import requests
    gdf = gdf.copy()
    coords = [(geom.y, geom.x) for geom in gdf.geometry]
    elevations = []
    for i in range(0, len(coords), batch_size):
        batch = coords[i:i + batch_size]
        locations = "|".join([f"{lat},{lon}" for lat, lon in batch])
        response = requests.get(
            "https://maps.googleapis.com/maps/api/elevation/json",
            params={"locations": locations, "key": api_key},
        )
        data = response.json()
        if data["status"] == "OK":
            elevations.extend([r["elevation"] for r in data["results"]])
        else:
            print(f"Elevation API error: {data.get('status')} {data.get('error_message', '')}")
            elevations.extend([None] * len(batch))
        time.sleep(0.1)
    gdf["elevation_m"] = elevations
    return gdf


def add_spatial_distance_features(gdf, debugg=False):
    from scipy.spatial import cKDTree
    gdf = gdf.copy()
    if gdf.crs is None:
        raise ValueError("GeoDataFrame has no CRS.")
    if gdf.crs.is_geographic:
        gdf = gdf.to_crs(epsg=3763)
    coords = np.column_stack((gdf.geometry.x, gdf.geometry.y))

    gdf["distance_to_coast"]  = gdf.geometry.distance(Point(-98000, -30000))
    gdf["distance_to_center"] = gdf.geometry.distance(Point(0, 0))

    urban_gdf = gpd.GeoDataFrame(
        geometry=[Point(lon, lat) for lon, lat in [(-9.1393, 38.7223), (-8.6291, 41.1579),
                                                    (-8.4295, 40.2033), (-7.9304, 37.0194)]],
        crs="EPSG:4326",
    ).to_crs(gdf.crs)
    urban_tree = cKDTree(np.column_stack((urban_gdf.geometry.x, urban_gdf.geometry.y)))
    gdf["distance_to_urban_center"] = urban_tree.query(coords, k=1)[0]

    tree = cKDTree(coords)
    gdf["distance_to_nearest_substation"] = tree.query(coords, k=2)[0][:, 1]
    gdf["substation_density_5km"]         = np.array([len(c) - 1 for c in tree.query_ball_point(coords, r=5000)])
    gdf["is_coastal_region"]              = (gdf["distance_to_coast"] < 30_000).astype(int)
    if debugg:
        print(f"Spatial features added to {len(gdf)} substations.")
    return gdf


def engineer_weather_features(gdf, debugg=False):
    tg, tn, tx, rr, qq, fg, hu = gdf["tg"], gdf["tn"], gdf["tx"], gdf["rr"], gdf["qq"], gdf["fg"], gdf["hu"]

    if "fg_extreme_indicator" in gdf.columns:
        gdf["wind_severity"]        = gdf["fg_extreme_indicator"]
        gdf["rain_severity"]        = gdf.get("rr_extreme_indicator", pd.Series(0, index=gdf.index)).abs()
        gdf["temp_severity"]        = gdf.get("tg_extreme_indicator", pd.Series(0, index=gdf.index)).abs()
        gdf["humidity_severity"]    = gdf.get("hu_extreme_indicator", pd.Series(0, index=gdf.index)).abs()
        gdf["weather_stress_index"] = (
            gdf["fg_extreme_indicator"].abs() * 2.0 +
            gdf.get("rr_extreme_indicator", pd.Series(0, index=gdf.index)).abs() * 1.5 +
            gdf.get("tg_extreme_indicator", pd.Series(0, index=gdf.index)).abs() * 1.0
        ) / 4.5
        if "tx_extreme_indicator" in gdf.columns and "tn_extreme_indicator" in gdf.columns:
            gdf["temp_range_severity"] = (gdf["tx_extreme_indicator"] - gdf["tn_extreme_indicator"]).abs()

    extreme_cols = ["fg_is_extreme", "rr_is_extreme", "tg_is_extreme",
                    "hu_is_extreme", "tn_is_extreme", "tx_is_extreme", "qq_is_extreme"]
    extreme_count = sum(gdf.get(col, 0) for col in extreme_cols if col in gdf.columns)
    gdf["extreme_hazard_count"]   = extreme_count
    gdf["is_multi_hazard"]        = (extreme_count >= 2).astype(int)
    gdf["is_severe_multi_hazard"] = (extreme_count >= 3).astype(int)

    gdf["is_freezing"]        = (tn < 0).astype(int)
    gdf["is_severe_cold"]     = (tn < -5).astype(int)
    gdf["is_very_hot"]        = (tx > 40).astype(int)
    gdf["is_extreme_heat"]    = (tx > 45).astype(int)
    gdf["is_heavy_rain"]      = (rr > 20).astype(int)
    gdf["is_extreme_rain"]    = (rr > 50).astype(int)
    gdf["is_torrential_rain"] = (rr > 100).astype(int)
    gdf["is_strong_wind"]     = (fg > 10).astype(int)
    gdf["is_storm_wind"]      = (fg > 15).astype(int)
    gdf["is_gale_force"]      = (fg > 20).astype(int)
    gdf["is_severe_gale"]     = (fg > 25).astype(int)
    gdf["is_very_dry"]        = (hu < 30).astype(int)
    gdf["is_very_humid"]      = (hu > 85).astype(int)

    gdf["temp_range"]      = tx - tn
    gdf["temp_std"]        = gdf[["tg", "tn", "tx"]].std(axis=1)
    gdf["temp_normalized"] = np.where(tx != tn, (tg - tn) / (tx - tn), 0.5)
    gdf["wind_energy"]     = fg ** 2
    gdf["wind_power"]      = fg ** 3
    gdf["rain_intensity"]  = np.where(rr > 0, rr, 0)

    gdf["ice_wind_hazard"]      = (tn < 2).astype(int) * fg
    gdf["severe_ice_wind"]      = ((tn < 0) & (fg > 15)).astype(int)
    gdf["storm_index"]          = (fg / 25) * (rr / 50)
    gdf["severe_storm"]         = ((fg > 15) & (rr > 20)).astype(int)
    gdf["heat_humidity_stress"] = np.where(tg > 25, (tg - 25) * hu, 0)
    gdf["wind_chill_effect"]    = np.where(tg < 10, fg * (10 - tg), 0)
    gdf["rain_with_sun"]        = ((rr > 5) & (qq > 100)).astype(int)
    if "fg_is_extreme" in gdf.columns and "rr_is_extreme" in gdf.columns:
        gdf["wind_rain_extreme"] = gdf["fg_is_extreme"] * gdf["rr_is_extreme"]
    if "tg_is_extreme" in gdf.columns and "fg_is_extreme" in gdf.columns:
        gdf["temp_wind_extreme"] = gdf["tg_is_extreme"] * gdf["fg_is_extreme"]

    if "nominal voltage (v)" in gdf.columns:
        voltage = gdf["nominal voltage (v)"]
        gdf["high_voltage_stress"]   = ((voltage > 200000) & (gdf.get("fg_is_extreme", 0) | gdf.get("rr_is_extreme", 0))).astype(int)
        gdf["is_extra_high_voltage"] = (voltage > 300000).astype(int)

    month    = gdf["month"]
    iso_week = gdf["iso_week"]
    gdf["is_winter"]      = month.isin([12, 1, 2]).astype(int)
    gdf["is_spring"]      = month.isin([3, 4, 5]).astype(int)
    gdf["is_summer"]      = month.isin([6, 7, 8]).astype(int)
    gdf["is_autumn"]      = month.isin([9, 10, 11]).astype(int)
    gdf["is_peak_demand"] = month.isin([1, 2, 7, 8]).astype(int)
    gdf["month_sin"]      = np.sin(2 * np.pi * month / 12)
    gdf["month_cos"]      = np.cos(2 * np.pi * month / 12)
    gdf["week_sin"]       = np.sin(2 * np.pi * iso_week / 52)
    gdf["week_cos"]       = np.cos(2 * np.pi * iso_week / 52)

    risk_components = [
        (fg / 30) * 2.5, (rr / 100) * 2.0,
        (abs(tg - 20) / 30) * 1.0, (extreme_count / 7) * 2.0,
    ]
    total_risk = sum(risk_components)
    gdf["weather_risk_score"]     = np.minimum(total_risk, 10)
    gdf["risk_level"]             = np.select([total_risk > 7, total_risk > 4, total_risk > 2], [3, 2, 1], default=0)
    gdf["is_critical_conditions"] = (gdf.get("is_severe_gale", 0) | gdf.get("is_torrential_rain", 0) | gdf.get("is_extreme_heat", 0)).astype(int)
    return gdf.copy()


def engineer_hazard_features(gdf, debugg=False):
    for col in [f"{c}_encoded" for c in HAZARD_COLS_RAW]:
        if col not in gdf.columns:
            gdf[col] = 0

    tg, tn, tx, rr, fg, hu = gdf["tg"], gdf["tn"], gdf["tx"], gdf["rr"], gdf["fg"], gdf["hu"]
    new = {}
    hazard_cols = [f"{c}_encoded" for c in HAZARD_COLS_RAW]

    new["total_hazard_risk"]    = sum(gdf[c] for c in hazard_cols)
    new["avg_hazard_risk"]      = new["total_hazard_risk"] / len(hazard_cols)
    new["max_hazard_risk"]      = gdf[hazard_cols].max(axis=1)
    new["high_risk_hazards"]    = sum((gdf[c] >= 4).astype(int) for c in hazard_cols)
    new["is_multi_hazard_site"] = (new["high_risk_hazards"] >= 2).astype(int)

    if "elevation_m" in gdf.columns:
        elev = gdf["elevation_m"]
        new["elevation_category"]   = pd.cut(elev, bins=[0,200,500,1000,3000], labels=[0,1,2,3]).astype(float)
        new["is_lowland"]           = (elev < 200).astype(int)
        new["is_mid_elevation"]     = ((elev >= 200) & (elev < 500)).astype(int)
        new["is_highland"]          = (elev >= 500).astype(int)
        new["is_mountain"]          = (elev >= 1000).astype(int)
        new["elevation_normalized"] = elev / 1000

    flood_cols = ["river flood_encoded", "urban flood_encoded", "coastal flood_encoded"]
    new["flood_exposure"]    = sum(gdf[c] for c in flood_cols if c in gdf.columns)
    new["flood_prone"]       = (new["flood_exposure"] >= 6).astype(int)
    new["rain_flood_risk"]   = rr * new["flood_exposure"]
    new["extreme_rain_flood"]= gdf.get("is_extreme_rain", 0) * new["flood_prone"]
    new["heavy_rain_flood"]  = gdf.get("is_heavy_rain", 0) * new["flood_prone"]
    if "river flood_encoded" in gdf.columns and "elevation_m" in gdf.columns:
        new["lowland_river_flood"] = new["is_lowland"] * gdf["river flood_encoded"] * rr / 10
    if "urban flood_encoded" in gdf.columns:
        new["urban_flood_active"]  = gdf["urban flood_encoded"] * gdf.get("rain_intensity", rr) / 20
    if "coastal flood_encoded" in gdf.columns:
        new["wind_coastal_risk"] = fg * gdf["coastal flood_encoded"] / 5
        new["storm_coastal"]     = (gdf.get("storm_index", 0) * gdf["coastal flood_encoded"]).fillna(0).astype(int)
    if "landslide_encoded" in gdf.columns and "elevation_m" in gdf.columns:
        new["rain_landslide_risk"] = (rr * gdf["landslide_encoded"] * new["elevation_normalized"]).fillna(0).astype(int)
        new["highland_rain_hazard"]= (new["is_highland"] * gdf["landslide_encoded"] * gdf.get("is_heavy_rain", 0)).fillna(0).astype(int)
    if "wildfire_encoded" in gdf.columns:
        new["heat_fire_risk"]        = tx * gdf["wildfire_encoded"] / 10
        new["fire_weather"]          = ((tx > 30) * gdf.get("is_very_dry", (hu < 30).astype(int)) * gdf["wildfire_encoded"]).astype(float)
        new["extreme_fire_weather"]  = ((tx > 35) & (hu < 25) & (fg > 10) & (gdf["wildfire_encoded"] >= 3)).fillna(False).astype(int)
        new["wind_fire_risk"]        = (fg * gdf["wildfire_encoded"] * gdf.get("is_very_dry", 0)) / 10
    if "extreme heat_encoded" in gdf.columns:
        new["heat_exposure_stress"]  = tx * gdf["extreme heat_encoded"] / 10
        if "water scarcity_encoded" in gdf.columns:
            new["heat_water_stress"] = tg * (gdf["extreme heat_encoded"] + gdf["water scarcity_encoded"]) / 20
        new["extreme_heat_active"]   = gdf.get("is_extreme_heat", 0) * gdf["extreme heat_encoded"]
    if "elevation_m" in gdf.columns:
        new["elevation_temp_gradient"] = gdf["elevation_m"] * tg / 1000
        new["highland_cold"]           = new["is_highland"] * gdf.get("is_severe_cold", 0)
        new["highland_wind"]           = new["is_highland"] * fg / 5
        new["lowland_humidity"]        = new["is_lowland"] * hu / 100
        new["lowland_flood"]           = new["is_lowland"] * new["flood_prone"] * rr / 10

    new["compound_weather_hazard"] = (
        new.get("extreme_rain_flood", 0) + new.get("fire_weather", 0) +
        new.get("storm_coastal", 0) + new.get("highland_rain_hazard", 0)
    )
    new["is_compound_critical"] = ((new["compound_weather_hazard"] > 0) & (new["is_multi_hazard_site"] == 1)).fillna(False).astype(int)
    if "weather_stress_index" in gdf.columns:
        new["stress_hazard_product"] = gdf["weather_stress_index"] * new["avg_hazard_risk"]
        new["high_stress_high_risk"] = (
            (gdf["weather_stress_index"] > gdf["weather_stress_index"].quantile(0.75)) &
            (new["avg_hazard_risk"] >= 3)
        ).fillna(False).astype(int)

    new["winter_flood_risk"]  = gdf.get("is_winter", 0) * new["flood_prone"] * rr / 10
    new["summer_fire_risk"]   = gdf.get("is_summer", 0) * gdf.get("wildfire_encoded", 0) * tx / 30
    if "water scarcity_encoded" in gdf.columns:
        new["summer_drought_stress"] = gdf.get("is_summer", 0) * gdf["water scarcity_encoded"] * gdf.get("is_very_dry", 0)

    activation = [
        new.get("rain_flood_risk", 0) / 50, new.get("rain_landslide_risk", 0) / 30,
        new.get("fire_weather", 0), new.get("wind_coastal_risk", 0) / 20,
        new.get("heat_exposure_stress", 0) / 40,
    ]
    new["hazard_activation_score"] = np.minimum(sum(activation), 10)
    new["is_hazard_activated"]     = (new["hazard_activation_score"] > 5).fillna(False).astype(int)

    gdf = pd.concat([gdf, pd.DataFrame(new, index=gdf.index)], axis=1)
    return gdf


def add_voltage_interaction_features(df, debug=False):
    """
    Add 15kV-specific vulnerability features.
    Primary fix for voltage-level miss bias identified in FN analysis.
    Requires: nominal voltage (v), substation_density_5km,
              distance_to_nearest_substation (all from spatial/static lookup).
    """
    df = df.copy()
    if 'nominal voltage (v)' not in df.columns:
        if debug:
            print("  add_voltage_interaction_features: 'nominal voltage (v)' missing — skipping")
        return df

    df['is_15kv'] = (df['nominal voltage (v)'] == 15000).astype(float)

    density  = df.get('substation_density_5km', 0)
    dist_sub = df.get('distance_to_nearest_substation', 0)

    df['rural_15kv_exposure'] = df['is_15kv'] * (1 - density.clip(0, 1))
    df['isolated_15kv']       = df['is_15kv'] * dist_sub

    if debug:
        print("=== Voltage interaction features ===")
        print(df[['is_15kv', 'rural_15kv_exposure', 'isolated_15kv']].describe().round(3))

    return df


def engineer_temporal_features(gdf, lookback_days=14, require_full_window=False, debugg=False):
    if not gdf["date"].is_monotonic_increasing:
        gdf = gdf.sort_values("date").reset_index(drop=True)

    def mp(w): return w if require_full_window else 1
    def trend_7d(s): return (s.iloc[-1] - s.iloc[0]) / 7 if len(s) >= 7 else np.nan

    gdf["rr_sum_3d"]  = gdf["rr"].rolling(3,  min_periods=mp(3)).sum()
    gdf["rr_sum_7d"]  = gdf["rr"].rolling(7,  min_periods=mp(7)).sum()
    gdf["rr_sum_14d"] = gdf["rr"].rolling(lookback_days, min_periods=mp(lookback_days)).sum()
    gdf["fg_max_3d"]  = gdf["fg"].rolling(3,  min_periods=mp(3)).max()
    gdf["fg_max_7d"]  = gdf["fg"].rolling(7,  min_periods=mp(7)).max()
    gdf["fg_max_14d"] = gdf["fg"].rolling(lookback_days, min_periods=mp(lookback_days)).max()
    gdf["tx_max_7d"]         = gdf["tx"].rolling(7, min_periods=mp(7)).max()
    gdf["tn_min_7d"]         = gdf["tn"].rolling(7, min_periods=mp(7)).min()
    gdf["temp_range_max_7d"] = gdf["temp_range"].rolling(7, min_periods=mp(7)).max()
    gdf["consecutive_rain_days"]         = (gdf["rr"] > 5).rolling(lookback_days, min_periods=mp(lookback_days)).sum()
    gdf["consecutive_heavy_rain_days"]   = (gdf["rr"] > 20).rolling(lookback_days, min_periods=mp(lookback_days)).sum()
    gdf["consecutive_extreme_days"]      = gdf["extreme_hazard_count"].rolling(lookback_days, min_periods=mp(lookback_days)).sum()
    gdf["consecutive_freeze_days"]       = gdf["is_freezing"].rolling(lookback_days, min_periods=mp(lookback_days)).sum()
    gdf["consecutive_wind_extreme_days"] = gdf["fg_is_extreme"].rolling(lookback_days, min_periods=mp(lookback_days)).sum()
    gdf["weather_stress_mean_7d"]        = gdf["weather_stress_index"].rolling(7, min_periods=mp(7)).mean()
    gdf["weather_stress_max_7d"]         = gdf["weather_stress_index"].rolling(7, min_periods=mp(7)).max()
    gdf["weather_risk_mean_7d"]          = gdf["weather_risk_score"].rolling(7, min_periods=mp(7)).mean()
    gdf["hazard_activation_mean_7d"]     = gdf["hazard_activation_score"].rolling(7, min_periods=mp(7)).mean()
    gdf["hazard_activation_max_7d"]      = gdf["hazard_activation_score"].rolling(7, min_periods=mp(7)).max()
    gdf["multi_hazard_days_7d"]          = gdf["is_multi_hazard"].rolling(7, min_periods=mp(7)).sum()
    gdf["severe_multi_hazard_days_7d"]   = gdf["is_severe_multi_hazard"].rolling(7, min_periods=mp(7)).sum()
    gdf["rain_flood_risk_sum_7d"]        = gdf["rain_flood_risk"].rolling(7, min_periods=mp(7)).sum()
    gdf["flood_days_7d"]                 = (gdf["rain_flood_risk"] > 50).rolling(7, min_periods=mp(7)).sum()
    gdf["temp_std_7d"]                   = gdf["tg"].rolling(7, min_periods=mp(7)).std()
    gdf["wind_std_7d"]                   = gdf["fg"].rolling(7, min_periods=mp(7)).std()
    gdf["weather_stress_std_7d"]         = gdf["weather_stress_index"].rolling(7, min_periods=mp(7)).std()
    gdf["rr_trend_7d"]   = gdf["rr"].rolling(7, min_periods=mp(7)).apply(trend_7d, raw=False)
    gdf["fg_trend_7d"]   = gdf["fg"].rolling(7, min_periods=mp(7)).apply(trend_7d, raw=False)
    gdf["temp_trend_7d"] = gdf["tg"].rolling(7, min_periods=mp(7)).apply(trend_7d, raw=False)
    gdf["wind_rain_product_7d"] = (gdf["fg"] * gdf["rr"]).rolling(7, min_periods=mp(7)).sum()
    gdf["storm_days_7d"]        = gdf["severe_storm"].rolling(7, min_periods=mp(7)).sum()
    return gdf


def calibrate_forecast_to_training(forecast_vals, training_vals, method="quantile"):
    from scipy import interpolate
    forecast_vals  = np.asarray(forecast_vals, dtype=float)
    training_clean = np.asarray(training_vals, dtype=float)
    training_clean = training_clean[~np.isnan(training_clean)]
    if method == "linear":
        return (forecast_vals - np.nanmean(forecast_vals)) / np.nanstd(forecast_vals) * training_clean.std() + training_clean.mean()
    n_q = min(1000, len(training_clean))
    quantiles    = np.linspace(0, 1, n_q)
    train_q      = np.quantile(training_clean, quantiles)
    sorted_fc    = np.sort(forecast_vals[~np.isnan(forecast_vals)])
    forecast_cdf = np.clip(np.searchsorted(sorted_fc, forecast_vals) / len(sorted_fc), 0, 1)
    mapper = interpolate.interp1d(quantiles, train_q, bounds_error=False, fill_value=(train_q[0], train_q[-1]))
    return mapper(forecast_cdf)


def interpolate_daily_weather(subgdf, point_to_interpolate, power=2):
    import warnings
    warnings.filterwarnings("ignore", category=RuntimeWarning, message="invalid value encountered in scalar divide")
    exclude = {"date", "geometry", "distance", "location_id", "season", "year", "month", "latitude", "longitude"}
    variables = [c for c in subgdf.columns
                 if c not in exclude
                 and pd.api.types.is_numeric_dtype(subgdf[c])
                 and "_is_extreme" not in c]

    def idw(values, dist, power=2):
        if np.any(dist == 0):
            return values[dist == 0][0]
        w = 1 / (dist**power + 1e-10)
        w_sum = w.sum()
        if w_sum == 0 or not np.isfinite(w_sum):
            return values[0]
        return (w * values).sum() / w_sum

    output = []
    for date, group in subgdf.groupby("date"):
        row = {"date": date}
        for var in variables:
            row[var] = idw(group[var].values, group["distance"].values)
        output.append(row)
    return gpd.GeoDataFrame(output, geometry=[point_to_interpolate] * len(output), crs="EPSG:4326")


def encode_hazard_level(val):
    if val is None or (isinstance(val, float) and np.isnan(val)):
        return 0.0
    return HAZARD_ENCODING.get(str(val).strip().lower(), 0.0)


def load_hazard_geodata(path):
    gdf = gpd.read_file(path)
    gdf = gdf.set_crs("EPSG:4326") if gdf.crs is None else gdf.to_crs("EPSG:4326")
    for col in HAZARD_COLS_RAW:
        gdf[f"{col}_encoded"] = gdf[col].apply(encode_hazard_level) if col in gdf.columns else 0.0
    print(f"Loaded hazard data: {len(gdf)} communes")
    return gdf


def attach_hazards_to_substations(substations_gdf, hazard_gdf, debugg=False):
    encoded_cols = [f"{c}_encoded" for c in HAZARD_COLS_RAW]
    joined = gpd.sjoin(substations_gdf.copy().to_crs("EPSG:4326"),
                       hazard_gdf[["geometry"] + encoded_cols].copy(),
                       how="left", predicate="within")
    joined = joined[~joined.index.duplicated(keep="first")]
    for col in encoded_cols:
        joined[col] = joined.get(col, 0.0).fillna(0.0)
    if "index_right" in joined.columns:
        joined = joined.drop(columns=["index_right"])
    if debugg:
        print(f"Hazard join: {(joined[encoded_cols].gt(0).any(axis=1)).sum()}/{len(joined)} with non-zero hazard")
    return joined


def build_forecast_features(substations_gdf, forecast_df, weather_gdf_historical=None,
                             lookback_days=14, n_closest=5, historical_stats=None,
                             calibration_refs=None, extra_cols=None, debugg=False):
    """
    Full forecasting pipeline — v3 version with season+location-aware z-scores.
    historical_stats can be:
      - a DataFrame (weather_extreme_baseline_stats_v2.csv) — used with add_zscore_columns_from_stats
      - a dict — legacy fallback
    """
    has_historical = weather_gdf_historical is not None and len(weather_gdf_historical) > 0
    HAZARD_ENCODED_COLS = [f"{c}_encoded" for c in HAZARD_COLS_RAW]
    if extra_cols is None:
        extra_cols = ["installation_code", "type of installation", "designation",
                      "nominal voltage (v)", "municipality", "nuts iii", "elevation_m"]
    all_static_cols = list(dict.fromkeys(extra_cols + HAZARD_ENCODED_COLS))

    # Prepare forecast GDF
    forecast_df = forecast_df.copy()
    if "fg" in forecast_df.columns:
        forecast_df["fg"] = forecast_df["fg"] / 3.6
    forecast_df["date"] = pd.to_datetime(forecast_df["date"])
    if forecast_df["date"].dt.tz is not None:
        forecast_df["date"] = forecast_df["date"].dt.tz_localize(None)
    forecast_gdf = gpd.GeoDataFrame(
        forecast_df,
        geometry=gpd.points_from_xy(forecast_df["longitude"], forecast_df["latitude"]),
        crs="EPSG:4326",
    )
    if "location_id" not in forecast_gdf.columns:
        forecast_gdf["location_id"] = (
            forecast_gdf["latitude"].round(4).astype(str) + "_" +
            forecast_gdf["longitude"].round(4).astype(str)
        )

    # Combine with historical
    if has_historical:
        weather_gdf_historical = weather_gdf_historical.copy()
        weather_gdf_historical["date"] = pd.to_datetime(weather_gdf_historical["date"])
        if weather_gdf_historical["date"].dt.tz is not None:
            weather_gdf_historical["date"] = weather_gdf_historical["date"].dt.tz_localize(None)
        shared = list(set(weather_gdf_historical.columns) & set(forecast_gdf.columns))
        if "geometry" not in shared:
            shared.append("geometry")
        combined_weather = gpd.GeoDataFrame(
            pd.concat([weather_gdf_historical[shared], forecast_gdf[shared]], ignore_index=True),
            geometry="geometry", crs="EPSG:4326",
        )
    else:
        combined_weather = forecast_gdf.copy()

    # Calibrate
    if calibration_refs:
        for var, ref_vals in calibration_refs.items():
            if var in combined_weather.columns:
                combined_weather[var] = calibrate_forecast_to_training(combined_weather[var].values, ref_vals)
        if "rr" in combined_weather.columns:
            combined_weather["rr"] = combined_weather["rr"].clip(lower=0)

    # Spatial lookups
    substations_spatial = add_spatial_distance_features(substations_gdf.copy())
    KM_COLS = {"distance_to_coast", "distance_to_center", "distance_to_urban_center", "distance_to_nearest_substation"}
    spatial_cols = list(KM_COLS) + ["substation_density_5km", "is_coastal_region"]
    spatial_lookup = {
        row["installation code"]: {c: (row[c] / 1000 if c in KM_COLS else row[c]) for c in spatial_cols if c in row.index}
        for _, row in substations_spatial.iterrows()
    }
    static_lookup = {
        row["installation code"]: {col: row[col] for col in all_static_cols if col in row.index and row[col] is not None}
        for _, row in substations_gdf.iterrows()
    }

    weather_stations = combined_weather.drop_duplicates("location_id")[["location_id", "geometry"]].to_crs(3857)
    # Also keep lat/lon for stats_location_id lookup
    if "latitude" in combined_weather.columns and "longitude" in combined_weather.columns:
        weather_stations = weather_stations.merge(
            combined_weather.drop_duplicates("location_id")[["location_id", "latitude", "longitude"]],
            on="location_id", how="left",
        )

    forecast_dates = sorted(forecast_df["date"].unique())
    all_rows, errors = [], []
    require_full_window = has_historical
    use_df_stats = isinstance(historical_stats, pd.DataFrame)

    for _, sub_row in tqdm(list(substations_gdf.iterrows()), desc="Substations", disable=not debugg):
        inst_code = sub_row["installation code"]
        point = sub_row["geometry"]
        if point is None or not point.is_valid:
            errors.append({"installation_code": inst_code, "error": "invalid geometry"})
            continue

        target_proj = gpd.GeoSeries([point], crs="EPSG:4326").to_crs(3857).iloc[0]
        ws = weather_stations.copy()
        ws["distance"] = ws.geometry.distance(target_proj)
        closest = ws.nsmallest(n_closest, "distance")

        # Build stats_location_id from nearest station (v3 behaviour)
        top_station = closest.iloc[0]
        if "latitude" in top_station.index and "longitude" in top_station.index:
            stats_location_id = f"{round(top_station['latitude'], 3)}_{round(top_station['longitude'], 3)}"
        else:
            stats_location_id = str(top_station["location_id"])

        for fdate in forecast_dates:
            try:
                lookback_start = fdate - pd.Timedelta(days=lookback_days)
                nearby = combined_weather[
                    (combined_weather["location_id"].isin(closest["location_id"].values)) &
                    (combined_weather["date"] >= lookback_start) &
                    (combined_weather["date"] <= fdate)
                ].copy()

                if nearby["date"].nunique() == 0:
                    errors.append({"installation_code": inst_code, "forecast_date": str(fdate.date()), "error": "no data in range"})
                    continue

                nearby = nearby.merge(closest[["location_id", "distance"]], on="location_id", how="left")
                gdf_interp = interpolate_daily_weather(nearby, point)

                # PRE-ENGINEERING: inject static substation attributes needed
                # during feature engineering. elevation_m is required by
                # engineer_hazard_features for elevation_normalized and
                # rain_landslide_risk. Hazard encoded cols and nominal voltage
                # are also needed before engineering runs.
                sub_statics = static_lookup.get(inst_code, {})
                pre_engineer_cols = (
                    ['elevation_m', 'nominal voltage (v)'] +
                    [f"{c}_encoded" for c in HAZARD_COLS_RAW]
                )
                for col in pre_engineer_cols:
                    if col in sub_statics:
                        gdf_interp[col] = sub_statics[col]

                # v3: season + location-aware z-scores
                season_str = SEASON_MAP[pd.Timestamp(fdate).month]
                if use_df_stats:
                    gdf_interp = add_zscore_columns_from_stats(
                        gdf_interp, stats_df=historical_stats,
                        season=season_str, location_id=stats_location_id,
                    )
                else:
                    # Legacy dict fallback
                    from run_model import _add_zscore_from_dict
                    gdf_interp = _add_zscore_from_dict(gdf_interp, historical_stats)

                gdf_interp["date"]       = pd.to_datetime(gdf_interp["date"])
                gdf_interp["month"]      = gdf_interp["date"].dt.month
                gdf_interp["month_name"] = gdf_interp["date"].dt.month_name()
                gdf_interp["iso_week"]   = gdf_interp["date"].dt.isocalendar().week.astype(int)

                gdf_v0 = engineer_weather_features(gdf_interp)
                gdf_v1 = engineer_hazard_features(gdf_v0)
                if inst_code in spatial_lookup:
                    for c, v in spatial_lookup[inst_code].items():
                        gdf_v1[c] = v
                # Voltage interaction features — must be after spatial_lookup
                # so substation_density_5km and distance_to_nearest_substation are present
                gdf_v1 = add_voltage_interaction_features(gdf_v1)

                gdf_v2 = engineer_temporal_features(gdf_v1, lookback_days=lookback_days, require_full_window=require_full_window)
                if inst_code in static_lookup:
                    for col, val in static_lookup[inst_code].items():
                        gdf_v2[col] = val

                event_row = gdf_v2[gdf_v2["date"].dt.normalize() == fdate.normalize()]
                if len(event_row) == 0:
                    continue
                event_row = event_row.copy()
                event_row["installation code"] = inst_code
                event_row["forecast_date"]     = fdate
                all_rows.append(event_row)

            except Exception as e:
                errors.append({"installation_code": inst_code, "forecast_date": str(fdate.date()),
                                "error": str(e), "traceback": traceback.format_exc()})

    if not all_rows:
        raise ValueError(f"No rows produced. First errors: {errors[:5]}")
    result = gpd.GeoDataFrame(pd.concat(all_rows, ignore_index=True), crs="EPSG:4326")
    if debugg:
        print(f"Feature build complete: {len(result)} rows, {result['installation code'].nunique()} substations, {len(errors)} errors")
    return result, errors


def _add_zscore_from_dict(df, stats_dict):
    """Legacy fallback when historical_stats is a plain dict."""
    z_threshold = 1.645
    for var, s in stats_dict.items():
        if var not in df.columns:
            continue
        mu, sigma = s["mean"], max(s["std"], 1e-6)
        df[f"{var}_extreme_indicator"] = (df[var] - mu) / sigma
        if var in ("fg", "tx"):
            df[f"{var}_is_extreme"] = (df[f"{var}_extreme_indicator"] > z_threshold).astype(int)
        elif var == "tn":
            df[f"{var}_is_extreme"] = (df[f"{var}_extreme_indicator"] < -z_threshold).astype(int)
        else:
            df[f"{var}_is_extreme"] = (df[f"{var}_extreme_indicator"].abs() > z_threshold).astype(int)
    return df


# ═════════════════════════════════════════════════════════════════════════════
# ONE-TIME PREPARATION
# ═════════════════════════════════════════════════════════════════════════════

def prepare():
    print("=" * 60)
    print("PREPARATION — building static files (run once)")
    print("=" * 60)

    # 1. Substations
    print("\n1. Loading substations...")
    substations_gdf = gpd.read_file(str(data_path("02_substation", "Full_Substation_Data_extracted_15_11_2025.geojson")))
    outage_gdf      = gpd.read_file(str(data_path("04_outage", "Outage_data_merged_v1.geojson")))
    substations_gdf = substations_gdf.merge(
        outage_gdf[["installation code", "nominal voltage (v)", "type of installation"]]
        .drop_duplicates("installation code")
        .rename(columns={"installation code": "installation_code"}),
        on="installation_code", how="left",
    )
    substations_gdf.drop(columns="geometry", inplace=True)
    substations_gdf["installation code"] = substations_gdf["installation_code"]
    substations_gdf["station_geometry"]  = substations_gdf["station_geometry"].apply(wkt.loads)
    substations_gdf = substations_gdf.set_geometry("station_geometry").set_crs(epsg=4326).rename_geometry("geometry")

    # 2. Hazards
    print("2. Attaching hazards...")
    hazard_gdf = load_hazard_geodata(str(data_path("03_hazard", "INCOMPLETE_HAZARD_DATA_EXTRACTED_15_11_2025.geojson")))
    substations_gdf = attach_hazards_to_substations(substations_gdf, hazard_gdf, debugg=True)

    # 3. Spatial features
    print("3. Computing spatial features...")
    substations_gdf = add_spatial_distance_features(substations_gdf, debugg=True)

    # 4. Elevation
    if "elevation_m" not in substations_gdf.columns:
        if not API_KEY:
            print("4. GOOGLE_API_KEY_ not set — skipping elevation fetch. Set it in .env")
        else:
            print("4. Fetching elevation from Google...")
            substations_gdf = add_elevation_from_google(substations_gdf.to_crs(epsg=4326), api_key=API_KEY)
    else:
        print("4. Elevation already present — skipping.")

    substations_gdf.to_file(str(live("LIVE_MODEL_substation_static.geojson")), driver="GeoJSON")
    print(f"   Saved: LIVE_MODEL_substation_static.geojson ({len(substations_gdf)} substations)")

    # 5. Weather stations (from openmeteo CSV — v3 uses _openmeteo variant)
    print("5. Building weather station list...")
    wx_file = "weather_data_portugal_openmeteo.csv"
    weather_data = pd.read_csv(data_path("01_weather", wx_file))
    coords = weather_data[["latitude", "longitude"]].drop_duplicates().reset_index(drop=True)
    gpd.GeoDataFrame(
        coords, geometry=gpd.points_from_xy(coords["longitude"], coords["latitude"]), crs="EPSG:4326"
    ).to_file(str(live("LIVE_MODEL_weather_stations_static.geojson")), driver="GeoJSON")
    print(f"   Saved: LIVE_MODEL_weather_stations_static.geojson ({len(coords)} stations)")

    # 6. Calibration refs (v3 uses _v3 CSV)
    print("6. Building calibration refs...")
    weather_all = pd.read_csv(data_path("01_weather", "weather_data_portugal_extreme_weather_incl_v3.csv"))
    np.savez(str(live("LIVE_MODEL_calibration_refs.npz")),
             fg=weather_all["fg"].dropna().values,
             rr=weather_all["rr"].dropna().values)
    print("   Saved: LIVE_MODEL_calibration_refs.npz")

    print("\nPreparation complete.")
    print("NOTE: weather_extreme_baseline_stats_v2.csv must be in the repo root.")
    print("      This file is used at runtime by the daily run — it is not generated here.")


def fetch_meteoalarm_warnings():
    """Fetch live MeteoAlarm ATOM/CAP warnings for Portugal and save as JSON."""
    import requests
    import xml.etree.ElementTree as ET
    from datetime import datetime, timezone

    FEED_URL = "https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-portugal"

    print("Fetching MeteoAlarm warnings (ATOM feed)...")
    try:
        resp = requests.get(FEED_URL, timeout=30)
        resp.raise_for_status()
    except Exception as e:
        print(f"  ⚠ MeteoAlarm fetch failed: {e}")
        with open(live("meteoalarm.json"), "w") as f:
            json.dump([], f)
        return []

    root = ET.fromstring(resp.content)

    # Namespace map for ATOM + CAP
    ns = {
        "atom": "http://www.w3.org/2005/Atom",
        "cap":  "urn:oasis:names:tc:emergency:cap:1.2",
    }

    warnings = []
    for entry in root.findall("atom:entry", ns):
        entry_id    = entry.findtext("atom:id", "", ns)
        entry_title = entry.findtext("atom:title", "", ns).strip()
        entry_updated = entry.findtext("atom:updated", "", ns).strip()

        # The CAP alert may be embedded directly or linked.
        # MeteoAlarm legacy feeds embed <cap:alert> or inline CAP fields
        # in the entry. Try both patterns.

        # Pattern A: Full CAP alert embedded inside entry
        alert = entry.find("cap:alert", ns)
        if alert is not None:
            infos = alert.findall("cap:info", ns)
        else:
            # Pattern B: CAP info fields directly in entry (flattened)
            infos = entry.findall("cap:info", ns)

        if not infos:
            # Pattern C: No CAP — parse from ATOM content/summary
            summary = entry.findtext("atom:summary", "", ns).strip()
            if entry_title or summary:
                warnings.append({
                    "id":       entry_id,
                    "severity": "yellow",
                    "title":    entry_title,
                    "headline": entry_title,
                    "description": summary,
                    "region":   "Portugal",
                    "onset":    entry_updated,
                    "expires":  "",
                })
            continue

        # Pick English info block, fall back to first
        info = next(
            (i for i in infos if (i.findtext("cap:language", "", ns) or "").startswith("en")),
            infos[0]
        )

        # Extract severity from awareness_level parameter
        # Format: "3; orange; Severe" or "2; yellow; Moderate"
        severity = "yellow"
        awareness_type_str = ""
        for param in info.findall("cap:parameter", ns):
            vname = param.findtext("cap:valueName", "", ns)
            val   = param.findtext("cap:value", "", ns)
            if vname == "awareness_level" and val:
                parts = val.split(";")
                if len(parts) >= 2:
                    color = parts[1].strip().lower()
                    if color in ("red", "orange", "yellow"):
                        severity = color
            if vname == "awareness_type" and val:
                awareness_type_str = val

        # Fallback: map CAP severity to color
        if severity == "yellow":
            sev_text = (info.findtext("cap:severity", "", ns) or "").lower()
            if "extreme" in sev_text:
                severity = "red"
            elif "severe" in sev_text:
                severity = "orange"

        # Region from area/areaDesc
        areas = [a.findtext("cap:areaDesc", "", ns)
                 for a in info.findall("cap:area", ns)]
        region = ", ".join(a for a in areas if a) or "Portugal"

        # EMMA geocodes (useful for mapping to districts)
        geocodes = []
        for area in info.findall("cap:area", ns):
            for gc in area.findall("cap:geocode", ns):
                vn = gc.findtext("cap:valueName", "", ns)
                vv = gc.findtext("cap:value", "", ns)
                if vn == "EMMA_ID" and vv:
                    geocodes.append(vv)

        warnings.append({
            "id":             entry_id,
            "severity":       severity,
            "title":          info.findtext("cap:event", "", ns)
                              or info.findtext("cap:headline", "", ns)
                              or entry_title,
            "headline":       info.findtext("cap:headline", "", ns) or entry_title,
            "description":    info.findtext("cap:description", "", ns) or "",
            "region":         region,
            "geocodes":       geocodes,
            "awareness_type": awareness_type_str,
            "onset":          info.findtext("cap:onset", "", ns) or "",
            "expires":        info.findtext("cap:expires", "", ns) or "",
            "sender":         info.findtext("cap:senderName", "", ns) or "",
            "web":            info.findtext("cap:web", "", ns) or "",
        })

    # Filter expired warnings
    now = datetime.now(timezone.utc)
    active = []
    for w in warnings:
        if w.get("expires"):
            try:
                exp = datetime.fromisoformat(w["expires"])
                if exp <= now:
                    continue
            except (ValueError, TypeError):
                pass
        active.append(w)

    # Sort: red → orange → yellow
    order = {"red": 0, "orange": 1, "yellow": 2}
    active.sort(key=lambda w: order.get(w["severity"], 3))

    out_path = live("meteoalarm.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(active, f, ensure_ascii=False, indent=2)
    print(f"  ✓ {len(active)} active warnings saved → {out_path}")
    return active

# ═════════════════════════════════════════════════════════════════════════════
# DAILY RUN
# ═════════════════════════════════════════════════════════════════════════════

def daily_run(test=False):
    print("=" * 60)
    print("DAILY MODEL RUN — v3")
    print("=" * 60)
    
    # Fetch live MeteoAlarm warnings
    fetch_meteoalarm_warnings()

    # Load static files
    print("\nLoading static files...")
    substation_gdf   = gpd.read_file(str(live("LIVE_MODEL_substation_static.geojson")))
    weather_stations = gpd.read_file(str(live("LIVE_MODEL_weather_stations_static.geojson")))

    cal = np.load(str(live("LIVE_MODEL_calibration_refs.npz")))
    calibration_refs = {k: cal[k] for k in cal.files}

    # v3: season+location-aware stats from CSV
    stats_path = ROOT / "weather_extreme_baseline_stats_v2.csv"
    if not stats_path.exists():
        raise FileNotFoundError(f"Missing: {stats_path}\nRun --prepare or place the file in the repo root.")
    stats_df = pd.read_csv(str(stats_path))
    print(f"   Loaded stats_df: {len(stats_df)} rows, columns: {list(stats_df.columns)}")

    # Load model (v3: cal_cv_full.pkl in GB_final_v5)
    import joblib
    model_dir = ROOT / "models" / "GB_final_v5"
    cal_model_path = model_dir / "cal_cv_full.pkl"
    if not cal_model_path.exists():
        raise FileNotFoundError(f"Calibrated model not found: {cal_model_path}")

    model   = joblib.load(cal_model_path)
    scaler  = joblib.load(model_dir / "scaler.pkl")
    encoder_path = model_dir / "categorical_encoder.pkl"
    encoder = joblib.load(encoder_path) if encoder_path.exists() else None

    with open(model_dir / "risk_config.json") as f:
        risk_config = json.load(f)
    with open(model_dir / "metadata.json") as f:
        meta = json.load(f)

    print(f"Model loaded: {type(model).__name__}, calibrated={hasattr(model, 'calibrated_classifiers_')}")
    print(f"Risk thresholds: {risk_config['thresholds']}")

    # Fetch forecast
    print("\nFetching weather forecast...")
    def to_geodf(df, lon="longitude", lat="latitude"):
        return gpd.GeoDataFrame(df, geometry=gpd.points_from_xy(df[lon], df[lat]), crs="EPSG:4326")

    historical_raw, forecast_raw = get_daily_weather_forecast(weather_stations, test=test)
    historical_gdf = to_geodf(historical_raw)
    forecast_gdf   = to_geodf(forecast_raw)
    historical_gdf["location_id"] = historical_gdf["latitude"].astype(str) + "," + historical_gdf["longitude"].astype(str)
    forecast_gdf["location_id"]   = forecast_gdf["latitude"].astype(str) + "," + forecast_gdf["longitude"].astype(str)

    # Build features (v3: pass stats_df DataFrame)
    print("\nBuilding forecast features...")
    forecast_features, errors = build_forecast_features(
        substations_gdf=substation_gdf,
        forecast_df=forecast_gdf,
        weather_gdf_historical=historical_gdf,
        lookback_days=14, n_closest=5,
        historical_stats=stats_df,         # DataFrame, not dict
        calibration_refs=calibration_refs,
        debugg=True,
        extra_cols=["nominal voltage (v)", "elevation_m"],  # matches v3 cell 17
    )
    if errors:
        print(f"{len(errors)} errors (first 3): {errors[:3]}")

    # Score — v3 encoder handling
    print("\nScoring...")
    result_gdf = forecast_features.copy()
    if "lon" not in result_gdf.columns:
        result_gdf["lon"] = result_gdf.geometry.x
    if "lat" not in result_gdf.columns:
        result_gdf["lat"] = result_gdf.geometry.y

    all_feature_names = meta["feature_names"]

    if encoder is None:
        categorical_cols      = []
        ohe_cols              = []
        numeric_feature_names = list(all_feature_names)
        print("Encoder is None — using all features as numeric.")
    else:
        categorical_cols      = list(getattr(encoder, "feature_names_in_", meta.get("categorical_cols", [])))
        ohe_cols              = list(encoder.get_feature_names_out())
        numeric_feature_names = [f for f in all_feature_names if f not in ohe_cols]

    print(f"Categorical cols: {categorical_cols}")

    # Fill missing categorical cols
    for col in categorical_cols:
        if col not in result_gdf.columns:
            result_gdf[col] = "Subestação" if col == "type of installation" else "Unknown"

    # Sanity check
    missing_num = [f for f in numeric_feature_names if f not in result_gdf.columns]
    if missing_num:
        print(f"WARNING — missing numeric features: {missing_num}")

    X_num = result_gdf.reindex(columns=numeric_feature_names, fill_value=0).fillna(0).values
    X_cat = encoder.transform(result_gdf[categorical_cols].fillna("Unknown")) if encoder is not None and categorical_cols else np.empty((len(result_gdf), 0))
    X_combined = np.hstack([X_num, X_cat])
    assert X_combined.shape[1] == len(all_feature_names), \
        f"Shape mismatch: got {X_combined.shape[1]}, expected {len(all_feature_names)}"

    X_scaled = scaler.transform(X_combined)
    probas   = model.predict_proba(X_scaled)[:, 1]

    result_gdf["probability"] = probas

    # v3: calm_factor=1.5 risk binning
    risk_labels = assign_risk_bins(
        probas,
        df=result_gdf,
        calm_factor=1.5,
        thresholds=risk_config["thresholds"],
        labels=risk_config.get("labels"),
        debug=True,
    )
    result_gdf["risk_class"] = risk_labels
    print(f"\nProbability range: {probas.min():.3f} – {probas.max():.3f}")
    print("Risk distribution:")
    print(result_gdf["risk_class"].value_counts().to_string())

    # Merge criticality (v3 also pulls poi_count, enterprise_count)
    print("\nMerging criticality data...")
    criticality_gdf = gpd.read_file(str(data_path("06_Output", "Criticality_Index_Output_26022026.geojson")))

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

    # Drop intermediate columns — v3 drop list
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
        "elevation_category", "is_mid_elevation", "is_mountain",   # v3: is_mountain dropped
        "elevation_normalized", "flood_exposure", "flood_prone", "rain_flood_risk",
        "extreme_rain_flood", "heavy_rain_flood", "urban_flood_active",
        "heat_fire_risk", "fire_weather", "extreme_fire_weather", "wind_fire_risk",
        "heat_exposure_stress", "heat_water_stress", "extreme_heat_active",
        "elevation_temp_gradient", "compound_weather_hazard", "is_compound_critical",
        "stress_hazard_product", "high_stress_high_risk", "summer_drought_stress",
        "hazard_activation_score", "is_hazard_activated",
        "fg_max_7d", "fg_max_14d",           # v3: fg_max_3d kept, 7d/14d dropped
        "tn_min_7d", "temp_range_max_7d",
        "consecutive_extreme_days", "consecutive_freeze_days", "consecutive_wind_extreme_days",
        "weather_stress_mean_7d", "weather_stress_max_7d", "weather_risk_mean_7d",
        "hazard_activation_mean_7d", "hazard_activation_max_7d",
        "multi_hazard_days_7d", "severe_multi_hazard_days_7d",
        "temp_std_7d", "wind_std_7d", "weather_stress_std_7d",
        "fg_trend_7d", "wind_rain_product_7d", "storm_days_7d",
    ]

    all_drop = list(set(drop_auto + [c for c in manual_drop if c in merged.columns]))
    merged = merged.drop(columns=all_drop, errors="ignore")
    merged = merged.rename(columns={"installation code": "installation_code"})

    # Save
    out_path = ROOT / "predictions.csv"
    merged.drop(columns="geometry", errors="ignore").to_csv(str(out_path), index=False)
    print(f"\nSaved: {out_path} ({len(merged)} rows, {merged['installation_code'].nunique()} substations)")
    return merged


# ═════════════════════════════════════════════════════════════════════════════
# ENTRY POINT
# ═════════════════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Grid Sentinel prediction pipeline (v3)")
    parser.add_argument("--prepare", action="store_true", help="One-time static data preparation")
    parser.add_argument("--test",    action="store_true", help="Daily run with 30-station subset")
    args = parser.parse_args()

    if args.prepare:
        prepare()
    else:
        daily_run(test=args.test)