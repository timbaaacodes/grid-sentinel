import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { createPortal } from "react-dom";
import { MapContainer, TileLayer, Marker, Polyline, Polygon, useMap, useMapEvents } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import Chart from "chart.js/auto";
import OnboardingTour from "./OnboardingTour";
 
// ── CONFIG ──────────────────────────────────────────────────────────
const RISK_COLORS = { low: "#5eaaff", medium: "#ffc42d", elevated: "#ff7a2d", high: "#ff2d2d" };
const RISK_ORDER = ["high", "elevated", "medium", "low"];
const RISK_LABEL = { low: "Low", medium: "Medium", elevated: "Elevated", high: "High" };
const mono = "'JetBrains Mono',monospace";
const MAP_CENTER = [39.5, -8.0];
const MAP_ZOOM = 7;
const TILE_URL = "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=" + import.meta.env.VITE_CARTO_KEY;
const TILE_ATTR = '© <a href="https://www.openstreetmap.org/copyright">OSM</a> © <a href="https://carto.com/">CARTO</a>';
 
const HAZARD_DEFS = [
  { keys: ["river_flood", "river flood_encoded"], name: "River Flood", icon: "🌊" },
  { keys: ["urban_flood", "urban flood_encoded"], name: "Urban Flood", icon: "🏙️" },
  { keys: ["coastal_flood", "coastal flood_encoded"], name: "Coastal Flood", icon: "🌊" },
  { keys: ["landslide", "landslide_encoded"], name: "Landslide", icon: "⛰️" },
  { keys: ["wildfire", "wildfire_encoded"], name: "Wildfire", icon: "🔥" },
  { keys: ["extreme_heat", "extreme heat_encoded"], name: "Extreme Heat", icon: "🌡️" },
  { keys: ["earthquake", "earthquake_encoded"], name: "Earthquake", icon: "💥" },
  { keys: ["tsunami", "tsunami_encoded"], name: "Tsunami", icon: "🌊" },
  { keys: ["water_scarcity", "water scarcity_encoded"], name: "Water Scarcity", icon: "💧" },
];
 
const INFO_DEFS = {
  CI: "Criticality Index — Composite score (0–1) based on population served, enterprise dependency, and POI coverage.",
  POP: "Population Score — Normalized measure of population directly served.",
  ENT: "Enterprise Score — Density and economic importance of businesses in the supply area.",
  POI: "Points of Interest Score — Concentration of critical infrastructure (hospitals, schools, etc.).",
};
 
const ASSET_BASE = import.meta.env.BASE_URL || "/";
function assetUrl(path) {
  return `${ASSET_BASE.replace(/\/?$/, "/")}${String(path).replace(/^\/+/, "")}`;
}
 
const LEAFLET_CSS = `
  @keyframes gs-pulse{0%,100%{transform:scale(1);opacity:.5}50%{transform:scale(1.8);opacity:0}}
  .gs-pulse{animation:gs-pulse 2s ease-in-out infinite;transform-origin:center;pointer-events:none}
  .leaflet-container{background:#070d15!important}
  .leaflet-control-attribution{background:#0a1018bb!important;color:#3a4a5e!important;font-size:8px!important}
  .leaflet-control-attribution a{color:#4a5a6e!important}
  .leaflet-control-zoom{border:1px solid #1a2a3d!important}
  .leaflet-control-zoom a{background:#0a1018!important;color:#6b7a8e!important;border-color:#1a2a3d!important}
  .leaflet-control-zoom a:hover{background:#141e2e!important;color:#e4eaf0!important}
`;
 
// ── HELPERS ──────────────────────────────────────────────────────────
function rc(v) { return RISK_COLORS[v?.toLowerCase()] || "#888"; }
function rl(v) { return RISK_LABEL[v?.toLowerCase()] || v || "—"; }
function fmt(v, d = 1) { return v != null && !isNaN(Number(v)) ? Number(v).toFixed(d) : "—"; }
function num(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
function bool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return ["true","1","yes"].includes(v.toLowerCase().trim());
  return false;
}
function getDate(s) { return s.date || s.forecast_date || "—"; }
 
function hzVal(s, def) {
  for (const k of def.keys) {
    const v = s[k];
    if (v != null && v !== "" && v !== "NaN" && !isNaN(Number(v)) && Number(v) > 0) return Number(v);
  }
  return 0;
}
function getHazards(s) { return HAZARD_DEFS.map(d => ({ name: d.name, value: hzVal(s, d), icon: d.icon })).sort((a, b) => b.value - a.value); }
function totalHazard(s) {
  const e = num(s.total_hazard_risk);
  return e > 0 ? e : HAZARD_DEFS.reduce((a, d) => a + hzVal(s, d), 0);
}
 
function deriveReasons(s) {
  const R = [];
  if (num(s.weather_risk_score) > 0.6) R.push({ t: `High weather risk score (${fmt(s.weather_risk_score, 2)})`, v: "high" });
  if (num(s.wind_severity) > 0.7) R.push({ t: `Severe wind conditions (${fmt(s.wind_severity, 2)})`, v: "high" });
  if (num(s.rain_severity) > 0.7) R.push({ t: `Severe rain conditions (${fmt(s.rain_severity, 2)})`, v: "high" });
  if (bool(s.is_storm_wind)) R.push({ t: "Storm-force winds", v: "high" });
  if (bool(s.is_gale_force)) R.push({ t: "Gale-force winds", v: "high" });
  if (bool(s.is_severe_gale)) R.push({ t: "Severe gale conditions", v: "high" });
  if (bool(s.is_severe_multi_hazard)) R.push({ t: "Severe multi-hazard conditions", v: "high" });
  if (num(s.fg) > 4) R.push({ t: `Strong wind gusts (${fmt(s.fg, 1)} m/s)`, v: "med" });
  if (num(s.rain_sum) > 15) R.push({ t: `Heavy rainfall (${fmt(s.rain_sum, 1)} mm)`, v: "med" });
  if (bool(s.is_heavy_rain)) R.push({ t: "Heavy rain event", v: "med" });
  if (num(s.hu) > 85) R.push({ t: `Very high humidity (${fmt(s.hu, 0)}%)`, v: "med" });
  if (bool(s.is_very_hot)) R.push({ t: `Very hot conditions (${fmt(s.tx, 1)}°C)`, v: "med" });
  if (bool(s.is_freezing)) R.push({ t: "Freezing conditions", v: "med" });
  if (bool(s.is_severe_cold)) R.push({ t: "Severe cold", v: "med" });
  if (num(s.rr_sum_7d) > 50) R.push({ t: `Heavy 7-day rainfall (${fmt(s.rr_sum_7d, 0)} mm)`, v: "med" });
  if (num(s.consecutive_heavy_rain_days) > 3) R.push({ t: `${s.consecutive_heavy_rain_days} consecutive heavy rain days`, v: "med" });
  if (bool(s.lowland_river_flood)) R.push({ t: "Lowland river flood risk active", v: "med" });
  if (bool(s.storm_coastal)) R.push({ t: "Coastal storm risk", v: "med" });
  if (bool(s.rain_landslide_risk)) R.push({ t: "Rain-induced landslide risk", v: "med" });
  if (totalHazard(s) > 3.5) R.push({ t: `High hazard exposure (${fmt(totalHazard(s), 1)})`, v: "med" });
  if (bool(s.is_coastal_region)) R.push({ t: `Coastal (${fmt(s.distance_to_coast, 1)} km)`, v: "low" });
  if (bool(s.is_highland) || bool(s.is_mountain)) R.push({ t: `Highland/mountain (${fmt(s.elevation_m, 0)}m)`, v: "low" });
  if (num(s.criticality_index) > 0.7) R.push({ t: `High criticality (${fmt(s.criticality_index, 2)})`, v: "low" });
  HAZARD_DEFS.forEach(d => { if (hzVal(s, d) >= 0.7) R.push({ t: `${d.name} elevated (${fmt(hzVal(s, d), 1)})`, v: "med" }); });
  return R;
}
 
// ── TOP-3 DYNAMIC DRIVERS ────────────────────────────────────────────
// Each entry: { key, label, max (normalization ceiling), unit, color thresholds }
const DRIVER_CANDIDATES = [
  { key: "weather_risk_score",  label: "Weather Risk",     max: 1,    unit: "" },
  { key: "wind_severity",       label: "Wind Sev.",        max: 1,    unit: "" },
  { key: "rain_severity",       label: "Rain Sev.",        max: 1,    unit: "" },
  { key: "heat_fire_risk",      label: "Heat/Fire Risk",   max: 1,    unit: "" },
  { key: "wind_coastal_risk",   label: "Wind×Coast",       max: 1,    unit: "" },
  { key: "rain_landslide_risk", label: "Rain×Landslide",   max: 1,    unit: "" },
  { key: "fg_max_3d",           label: "Wind Peak 3d",     max: 20,   unit: " m/s" },
  { key: "rr_sum_7d",           label: "Rain 7d",          max: 100,  unit: " mm" },
  { key: "tx_max_7d",           label: "Heat Peak 7d",     max: 45,   unit: "°C"  },
  { key: "fg",                  label: "Wind Gust",        max: 20,   unit: " m/s" },
  { key: "rr",                  label: "Rainfall",         max: 50,   unit: " mm" },
  { key: "hu",                  label: "Humidity",         max: 100,  unit: "%"   },
  { key: "tx",                  label: "Max Temp",         max: 45,   unit: "°C"  },
  { key: "consecutive_rain_days", label: "Rain Streak",    max: 14,   unit: "d"   },
  { key: "rr_sum_3d",           label: "Rain 3d",          max: 60,   unit: " mm" },
];
 
function getTop3Drivers(s) {
  const scored = DRIVER_CANDIDATES.map(d => {
    const raw = num(s[d.key]);
    const norm = Math.min(raw / d.max, 1);
    return { ...d, raw, norm };
  }).filter(d => d.norm > 0);
 
  scored.sort((a, b) => b.norm - a.norm);
  const top3 = scored.slice(0, 3);
 
  return top3.map(d => {
    const color = d.norm > 0.75 ? "#ff2d2d" : d.norm > 0.5 ? "#ff7a2d" : "#5eaaff";
    const display = d.max === 1
      ? `${(d.raw * 100).toFixed(0)}%`
      : `${d.raw % 1 === 0 ? d.raw : d.raw.toFixed(1)}${d.unit}`;
    return { label: d.label, value: d.norm, display, color };
  });
}
 
// Parse WKT polygons (POLYGON / MULTIPOLYGON)
function parseWKT(wkt) {
  if (!wkt || typeof wkt !== "string") return [];
  const polys = [], re = /\(\(\s*([\d\s.,\-]+)\s*\)\)/g;
  let m;
  while ((m = re.exec(wkt)) !== null) {
    const pts = m[1].split(",").map(p => { const x = p.trim().split(/\s+/).map(Number); return x.length >= 2 ? [x[1], x[0]] : null; }).filter(p => p && !isNaN(p[0]) && p[0] > 30 && p[0] < 50);
    if (pts.length >= 3) polys.push(pts);
  }
  return polys;
}
 
// Parse WKT linestrings (LINESTRING / MULTILINESTRING)
function parseWKTLines(wkt) {
  if (!wkt || typeof wkt !== "string") return [];
  const lines = [];
  // Match any parenthesised coordinate groups that are NOT double-nested (polygon outer rings)
  const re = /\(([^()]+)\)/g;
  let m;
  while ((m = re.exec(wkt)) !== null) {
    const raw = m[1];
    const pts = raw.split(",").map(p => {
      const x = p.trim().split(/\s+/).map(Number);
      return x.length >= 2 ? [x[1], x[0]] : null;
    }).filter(p => p && !isNaN(p[0]) && p[0] > 25 && p[0] < 55 && !isNaN(p[1]) && p[1] > -20 && p[1] < 10);
    if (pts.length >= 2) lines.push(pts);
  }
  return lines;
}
 
// ── WKT LAZY LOADER ─────────────────────────────────────────────────
// Supply area WKT is stored per-station at /data/wkt/{installation_code}.json
const _wktCache = {};
function useSupplyWkt(station) {
  const [wkt, setWkt] = useState(null);
  const code = station?.installation_code;
  useEffect(() => {
    if (!code) { setWkt(null); return; }
    // Already cached (string or null-means-tried)
    if (code in _wktCache) { setWkt(_wktCache[code]); return; }
    let cancelled = false;
    fetch(assetUrl(`data/wkt/${code}.json`))
      .then(r => { if (!r.ok) throw 0; return r.json(); })
      .then(j => {
        // Accept either a raw string or an object with a wkt/supply_area_wkt key
        const val = typeof j === "string" ? j : (j.wkt || j.supply_area_wkt || j.geometry || null);
        _wktCache[code] = val;
        if (!cancelled) setWkt(val);
      })
      .catch(() => {
        _wktCache[code] = null;
        if (!cancelled) setWkt(null);
      });
    return () => { cancelled = true; };
  }, [code]);
  return wkt;
}
function makeStationIcon(s, isHov) {
  const color = rc(s.risk_class);
  const isHigh = s.risk_class?.toLowerCase() === "high";
  const sz = isHov ? 16 : (num(s.criticality_index) > 0.7 ? 13 : 10);
  const ring = sz + 20;
  return L.divIcon({ className: "", iconSize: [ring, ring], iconAnchor: [ring / 2, ring / 2],
    html: `<div style="position:relative;width:${ring}px;height:${ring}px;display:flex;align-items:center;justify-content:center">
      ${isHigh ? `<div class="gs-pulse" style="position:absolute;inset:0;border-radius:50%;border:2px solid ${color}55"></div>` : ""}
      <div style="position:absolute;width:${sz + 14}px;height:${sz + 14}px;border-radius:50%;background:radial-gradient(circle,${color}25 0%,transparent 70%);pointer-events:none"></div>
      <div style="width:${sz}px;height:${sz}px;border-radius:50%;background:${color};border:2px solid ${isHov ? "#fff" : color};box-shadow:0 0 ${isHov ? 12 : 8}px ${color}70;cursor:pointer;position:relative;z-index:2"></div>
    </div>` });
}
 
// ── RESPONSIVE HOOK ─────────────────────────────────────────────────
function useIsMobile(breakpoint = 768) {
  const [mobile, setMobile] = useState(() => typeof window !== "undefined" && window.innerWidth < breakpoint);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${breakpoint - 1}px)`);
    const handler = (e) => setMobile(e.matches);
    setMobile(mq.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [breakpoint]);
  return mobile;
}
 
// ── REUSABLE UI ─────────────────────────────────────────────────────
function RiskBadge({ riskClass, small }) { const c = rc(riskClass); return (<span style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: small ? "2px 7px" : "3px 10px", borderRadius: 4, fontSize: small ? 9 : 10, fontWeight: 700, letterSpacing: 0.7, background: c + "15", color: c, border: `1px solid ${c}35`, textTransform: "uppercase", fontFamily: mono }}><span style={{ width: 5, height: 5, borderRadius: "50%", background: c, boxShadow: `0 0 5px ${c}80` }} />{rl(riskClass)}</span>); }
function Gauge({ value, label, color, size = 72, display }) { const pct = Math.min(Math.max(num(value), 0), 1); const r = (size - 8) / 2, circ = 2 * Math.PI * r; const txt = display || `${(pct * 100).toFixed(0)}%`; const fs = txt.length > 5 ? size * 0.14 : size * 0.18; return (<div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}><svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}><circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#141e2e" strokeWidth={4} strokeDasharray={`${circ * 0.75} ${circ}`} transform={`rotate(135 ${size / 2} ${size / 2})`} /><circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={4} strokeDasharray={`${pct * circ * 0.75} ${circ}`} strokeLinecap="round" transform={`rotate(135 ${size / 2} ${size / 2})`} style={{ transition: "stroke-dasharray 0.5s" }} /><text x={size / 2} y={size / 2 + 1} textAnchor="middle" dominantBaseline="middle" fill="#dde4ec" fontFamily={mono} fontSize={fs} fontWeight={700}>{txt}</text></svg><span style={{ fontSize: 8, color: "#6b7a8e", fontFamily: mono, letterSpacing: 0.5, textTransform: "uppercase", textAlign: "center", maxWidth: size }}>{label}</span></div>); }
function HazardBar({ name, value, icon }) { const c = value >= 0.7 ? "#ff2d2d" : value >= 0.4 ? "#ff7a2d" : "#5eaaff"; return (<div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11 }}><span style={{ width: 20, textAlign: "center" }}>{icon}</span><span style={{ width: 105, color: "#a0aab8" }}>{name}</span><div style={{ flex: 1, height: 5, background: "#141e2e", borderRadius: 3, overflow: "hidden" }}><div style={{ height: "100%", width: `${Math.max(value, 0) * 100}%`, background: c, borderRadius: 3 }} /></div><span style={{ fontFamily: mono, fontSize: 10, color: c, width: 32, textAlign: "right" }}>{fmt(value, 2)}</span></div>); }
function InfoIcon({ defKey }) { const [show, setShow] = useState(false); return (<span style={{ position: "relative", display: "inline-flex" }} onMouseEnter={() => setShow(true)} onMouseLeave={() => setShow(false)}><span style={{ width: 14, height: 14, borderRadius: "50%", background: "#1a2a3d", color: "#6b7a8e", fontSize: 9, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "help", fontFamily: mono, border: "1px solid #2a3a4d" }}>i</span>{show && (<div style={{ position: "absolute", bottom: "calc(100% + 8px)", left: "50%", transform: "translateX(-50%)", width: 240, background: "#111c2af0", border: "1px solid #2a3a4d", borderRadius: 8, padding: "10px 12px", fontSize: 11, color: "#b0b8c4", lineHeight: 1.5, zIndex: 9999, boxShadow: "0 8px 24px #00000060" }}><span style={{ fontWeight: 700, color: "#e4eaf0", fontFamily: mono, fontSize: 10 }}>{defKey}</span><div style={{ marginTop: 4 }}>{INFO_DEFS[defKey]}</div></div>)}</span>); }
const SL = ({ children }) => <div style={{ fontSize: 9, color: "#4a5a6e", fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", fontFamily: mono, marginBottom: 10 }}>{children}</div>;
const Panel = ({ children, style }) => <div style={{ background: "#0a1018", borderRadius: 8, padding: 18, border: "1px solid #141e2e", ...style }}>{children}</div>;
function MapLegend() {
  const lgR = 16, smR = 10, svgW = 120, svgH = lgR * 2 + 6, baseY = svgH - 2;
  const cx = lgR + 2, lineX = cx + lgR + 4, labelX = lineX + 2;
  return (
    <div style={{ position: "absolute", bottom: 28, left: 12, background: "#0a1018dd", borderRadius: 8, padding: "10px 14px", border: "1px solid #141e2e", backdropFilter: "blur(8px)", zIndex: 1000, display: "flex", flexDirection: "column", gap: 10 }}>
      <div>
        <div style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 5 }}>Risk Level</div>
        {RISK_ORDER.map(r => (
          <div key={r} style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 2 }}>
            <div style={{ width: 7, height: 7, borderRadius: "50%", background: RISK_COLORS[r] }} />
            <span style={{ fontSize: 9, color: "#7a8a9e", fontFamily: mono }}>{RISK_LABEL[r]}</span>
          </div>
        ))}
      </div>
      <div style={{ borderTop: "1px solid #1a2a3d", paddingTop: 8 }}>
        <div style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 4 }}>Criticality</div>
        <svg width={svgW} height={svgH} style={{ display: "block" }}>
          <circle cx={cx} cy={baseY - lgR} r={lgR} fill="none" stroke="#7a8a9e" strokeWidth={1} />
          <line x1={cx} y1={baseY - lgR * 2} x2={lineX} y2={baseY - lgR * 2} stroke="#4a5a6e" strokeWidth={0.7} strokeDasharray="2 2" />
          <text x={labelX} y={baseY - lgR * 2 + 3} fill="#7a8a9e" fontFamily={mono} fontSize={8}>CI &gt; 0.7</text>
          <circle cx={cx} cy={baseY - smR} r={smR} fill="none" stroke="#7a8a9e" strokeWidth={1} />
          <line x1={cx} y1={baseY - smR * 2} x2={lineX} y2={baseY - smR * 2} stroke="#4a5a6e" strokeWidth={0.7} strokeDasharray="2 2" />
          <text x={labelX} y={baseY - smR * 2 + 3} fill="#7a8a9e" fontFamily={mono} fontSize={8}>{`CI \u2264 0.7`}</text>
        </svg>
      </div>
    </div>
  );
}
function MapTooltip({ pos, children }) { if (!pos) return null; return (<div style={{ position: "absolute", left: pos.x, top: pos.y, transform: "translate(-50%, calc(-100% - 16px))", background: "#111c2af0", border: "1px solid #2a3a4d", borderRadius: 8, padding: "10px 14px", whiteSpace: "nowrap", minWidth: 210, boxShadow: "0 6px 24px #00000050", zIndex: 1000, pointerEvents: "none" }}>{children}</div>); }
 
// ═══════════════════════════════════════════════════════════════
// POPUP — rendered via portal to guarantee visibility above Leaflet
// ═══════════════════════════════════════════════════════════════
function SubstationPopup({ station: s, onClose, allData }) {
  const [locked, setLocked] = useState(true);
  useEffect(() => {
    setLocked(true);
    const t = setTimeout(() => setLocked(false), 350);
    return () => clearTimeout(t);
  }, [s]);
 
  useEffect(() => {
    const handler = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);
 
  if (!s) return null;
  const color = rc(s.risk_class);
  const reasons = deriveReasons(s);
  const hazards = getHazards(s);
  const ci = num(s.criticality_index);
  const pop = num(s.population_served);
  const elev = num(s.elevation_m) || num(s.elevation) || num(s.elev);
 
  // Compute total ranges from allData for weather sliders
  const totalRanges = useMemo(() => {
    const ad = allData || [];
    const fields = ["tg", "tx", "fg", "hu", "rain_sum"];
    const result = {};
    fields.forEach(f => {
      const vals = ad.map(r => num(r[f])).filter(v => v !== 0 || f === "tg");
      result[f] = {
        min: vals.length ? Math.floor(Math.min(...vals)) : 0,
        max: vals.length ? Math.ceil(Math.max(...vals)) : 1,
      };
    });
    if (result.tg.min > -5) result.tg.min = Math.min(result.tg.min, 0);
    if (result.tg.max < 30) result.tg.max = 30;
    if (result.tx.max < 40) result.tx.max = 40;
    if (result.fg.max < 15) result.fg.max = 15;
    if (result.hu.min > 20) result.hu.min = 20;
    result.hu.max = 100;
    if (result.rain_sum.max < 50) result.rain_sum.max = 50;
    result.fg.min = 0; result.rain_sum.min = 0;
    return result;
  }, [allData]);
 
  // Compute 30d range for this station
  const stationPastRange = useMemo(() => {
    const ad = allData || [];
    const rows = ad.filter(r => r.station_name === s.station_name);
    if (rows.length <= 1) return null;
    const fields = ["tg", "tx", "fg", "hu", "rain_sum"];
    const result = {};
    fields.forEach(f => {
      const vals = rows.map(r => num(r[f])).filter(v => v !== 0 || f === "tg");
      result[f] = {
        min: vals.length ? Math.round(Math.min(...vals) * 10) / 10 : num(s[f]),
        max: vals.length ? Math.round(Math.max(...vals) * 10) / 10 : num(s[f]),
      };
    });
    return result;
  }, [allData, s]);
 
  const popupSlider = (field, label, unit) => {
    const forecast = Number(fmt(s[field], field === "hu" ? 0 : 1));
    const pr = stationPastRange?.[field];
    return {
      label, unit,
      totalMin: totalRanges[field]?.min ?? 0,
      totalMax: totalRanges[field]?.max ?? 1,
      rangeMin: pr ? Number(fmt(pr.min, field === "hu" ? 0 : 1)) : forecast,
      rangeMax: pr ? Number(fmt(pr.max, field === "hu" ? 0 : 1)) : forecast,
      forecast,
    };
  };
 
  const content = (
    <div style={{ position: "fixed", inset: 0, zIndex: 999999, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div
        style={{ position: "absolute", inset: 0, background: "#00000090", backdropFilter: "blur(6px)" }}
        onClick={() => { if (!locked) onClose(); }}
      />
      <div style={{
        position: "relative",
        width: "min(600px, 95vw)",
        maxHeight: "92vh",
        overflow: "auto",
        background: "#0f1825",
        borderRadius: 16,
        border: `1px solid ${color}30`,
        boxShadow: `0 0 60px ${color}15, 0 32px 80px #00000070`,
        zIndex: 1,
      }}>
        {/* Header */}
        <div style={{ padding: "22px 26px 16px", borderBottom: "1px solid #1a2a3d", display: "flex", justifyContent: "space-between", alignItems: "flex-start", background: `linear-gradient(135deg, ${color}08 0%, transparent 60%)` }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
              <span style={{ fontFamily: mono, fontSize: 10, color: "#4a5a6e", background: "#0a1018", padding: "2px 8px", borderRadius: 3, border: "1px solid #1a2a3d" }}>{s.installation_code || "—"}</span>
              <RiskBadge riskClass={s.risk_class} />
              {s.type_of_installation && <span style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono, background: "#0a1018", padding: "2px 7px", borderRadius: 3, border: "1px solid #1a2a3d" }}>{s.type_of_installation}</span>}
            </div>
            <h2 style={{ margin: 0, fontSize: 21, color: "#e4eaf0", fontWeight: 800, letterSpacing: -0.3 }}>{s.station_name}</h2>
            <div style={{ fontSize: 11, color: "#4a5a6e", marginTop: 5, fontFamily: mono }}>
              {fmt(s.lat, 5)}°N · {fmt(Math.abs(num(s.lon)), 5)}°W · {elev > 0 ? `${fmt(elev, 0)} m elev.` : ""}
            </div>
          </div>
          <button onClick={onClose} style={{ background: "#141e2e", border: "1px solid #1a2a3d", borderRadius: 8, color: "#6b7a8e", cursor: "pointer", padding: "6px 10px", fontSize: 16, lineHeight: 1, flexShrink: 0, marginLeft: 12, transition: "all 0.15s" }}>✕</button>
        </div>
 
        <div style={{ padding: "20px 26px", display: "flex", flexDirection: "column", gap: 18 }}>
          {/* Top stats */}
          <div style={{ display: "flex", gap: 14 }}>
            <div style={{ flex: 1, background: "#0a1018", borderRadius: 10, padding: "16px 18px", border: "1px solid #141e2e", textAlign: "center" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, marginBottom: 8 }}>
                <span style={{ fontSize: 9, color: "#4a5a6e", fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", fontFamily: mono }}>Criticality Index</span>
                <InfoIcon defKey="CI" />
              </div>
              <div style={{ fontSize: 36, fontWeight: 800, color, fontFamily: mono }}>{ci > 0 ? fmt(ci, 2) : "—"}</div>
            </div>
            <div style={{ flex: 1, background: "#0a1018", borderRadius: 10, padding: "16px 18px", border: "1px solid #141e2e", textAlign: "center" }}>
              <div style={{ fontSize: 9, color: "#4a5a6e", fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", fontFamily: mono, marginBottom: 8 }}>Population Served</div>
              <div style={{ fontSize: 36, fontWeight: 800, color: "#e4eaf0", fontFamily: mono }}>{pop > 0 ? Math.round(pop).toLocaleString() : "—"}</div>
            </div>
          </div>
 
          {/* Gauges — dynamic top-3 drivers */}
          {(() => {
            const drivers = getTop3Drivers(s);
            if (drivers.length === 0) return null;
            return (
              <div style={{ background: "#0a1018", borderRadius: 10, padding: "14px 16px", border: "1px solid #141e2e" }}>
                <SL>Top Risk Drivers</SL>
                <div style={{ display: "flex", justifyContent: "center", gap: 24, flexWrap: "wrap" }}>
                  {drivers.map(d => (
                    <Gauge key={d.label} value={d.value} label={d.label} color={d.color} display={d.display} />
                  ))}
                </div>
              </div>
            );
          })()}
 
          {/* Criticality breakdown */}
          <div style={{ background: "#0a1018", borderRadius: 10, padding: "14px 16px", border: "1px solid #141e2e" }}>
            <SL>Criticality Breakdown</SL>
            <div style={{ display: "flex", gap: 16 }}>
              {[{ l: "POP", v: s.pop_score, c: "#5eaaff" }, { l: "ENT", v: s.ent_score, c: "#c084fc" }, { l: "POI", v: s.poi_score, c: "#ffc42d" }].map(m => (
                <div key={m.l} style={{ flex: 1 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 10, marginBottom: 4 }}>
                    <span style={{ color: "#6b7a8e", display: "flex", alignItems: "center", gap: 4 }}>{m.l} <InfoIcon defKey={m.l} /></span>
                    <span style={{ color: m.c, fontFamily: mono }}>{fmt(m.v, 2)}</span>
                  </div>
                  <div style={{ height: 4, background: "#141e2e", borderRadius: 2, overflow: "hidden" }}>
                    <div style={{ height: "100%", width: `${num(m.v) * 100}%`, background: m.c, borderRadius: 2 }} />
                  </div>
                </div>
              ))}
            </div>
          </div>
 
          {/* Weather */}
          <div style={{ background: "#0a1018", borderRadius: 10, padding: "14px 16px", border: "1px solid #141e2e" }}>
            <SL>Weather — {getDate(s)}</SL>
            <div style={{ display: "flex", gap: 10, alignItems: "center", padding: "4px 8px", background: "#070d1540", borderRadius: 4, border: "1px solid #141e2e", marginBottom: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <div style={{ width: 6, height: 6, borderRadius: "50%", background: "#5eaaff", boxShadow: "0 0 3px #5eaaff60" }} />
                <span style={{ fontSize: 7, color: "#6b7a8e", fontFamily: mono }}>Within range</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <div style={{ width: 6, height: 6, borderRadius: "50%", background: "#ff2d2d" }} />
                <span style={{ fontSize: 7, color: "#6b7a8e", fontFamily: mono }}>Outside 30d</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <div style={{ width: 14, height: 4, borderRadius: 1, background: "#5eaaff20", border: "1px solid #5eaaff30" }} />
                <span style={{ fontSize: 7, color: "#6b7a8e", fontFamily: mono }}>30d range</span>
              </div>
            </div>
            <div style={{ display: "flex", gap: 14 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minWidth: 70, background: "radial-gradient(circle at center, #141e2e40, transparent 70%)", borderRadius: 8 }}>
                <WeatherIcon station={s} size={64} />
              </div>
              <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 1 }}>
                <WeatherRangeSlider {...popupSlider("tg", "Avg Temp", "°C")} />
                <WeatherRangeSlider {...popupSlider("tx", "Max Temp", "°C")} />
                <WeatherRangeSlider {...popupSlider("fg", "Wind Gust", " m/s")} />
                <WeatherRangeSlider {...popupSlider("rain_sum", "Rain", " mm")} />
                <WeatherRangeSlider {...popupSlider("hu", "Humidity", "%")} />
              </div>
            </div>
          </div>
 
          {/* Hazards */}
          <div style={{ background: "#0a1018", borderRadius: 10, padding: "14px 16px", border: "1px solid #141e2e" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
              <SL>Natural Hazard Exposure</SL>
              <span style={{ fontSize: 10, fontFamily: mono, color: "#6b7a8e" }}>Total: {fmt(totalHazard(s), 1)}</span>
            </div>
            <div style={{ fontSize: 7, color: "#3a4a5e", fontFamily: mono, marginBottom: 4 }}>Hover to reveal values</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
              {hazards.map(h => <HazardSlider key={h.name} {...h} />)}
            </div>
          </div>
 
          {/* Risk reasons */}
          {reasons.length > 0 && (
            <div>
              <SL>Risk Factors</SL>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {reasons.map((r, i) => {
                  const cl = r.v === "high" ? "#ff2d2d" : r.v === "med" ? "#ff7a2d" : "#5eaaff";
                  return (
                    <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "#0a1018", borderRadius: 6, borderLeft: `3px solid ${cl}50`, fontSize: 12, color: "#b0b8c4" }}>
                      <span style={{ color: cl, fontSize: 10, fontFamily: mono }}>▸</span>{r.t}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
 
  return createPortal(content, document.body);
}
 
// ═══════════════════════════════════════════════════════════════
// SHARED MAP
// ═══════════════════════════════════════════════════════════════
function useMapHover() {
  const [h, setH] = useState(null);
  const [p, setP] = useState(null);
  const cb = useCallback((s, map) => {
    if (!s) { setH(null); setP(null); return; }
    const pt = map.latLngToContainerPoint([s.lat, s.lon]);
    setH(s); setP({ x: pt.x, y: pt.y });
  }, []);
  return { hovered: h, hoverPos: p, handleHover: cb };
}
 
function StationMarkers({ data, onSelect, onHover, hovered, supplyWKT }) {
  const map = useMap();
  useMapEvents({
    move: () => { if (hovered) onHover(hovered, map); },
    zoom: () => { if (hovered) onHover(hovered, map); },
  });
 
  const valid = data.filter(s =>
    s.station_name != null &&
    typeof s.lat === "number" && !isNaN(s.lat) &&
    typeof s.lon === "number" && !isNaN(s.lon)
  );
 
  const polys = supplyWKT ? parseWKT(supplyWKT) : [];
  const streetLines = supplyWKT ? parseWKTLines(supplyWKT) : [];
  const sc = hovered ? rc(hovered.risk_class) : "#5eaaff";
 
  return (<>
    {valid.filter(s => s.type_of_installation?.includes("AT")).map((s, i, a) =>
      a.slice(i + 1).filter(t => Math.hypot(t.lat - s.lat, t.lon - s.lon) < 1.2).map((t, j) =>
        <Polyline key={`l${i}${j}`} positions={[[s.lat, s.lon], [t.lat, t.lon]]} pathOptions={{ color: "#141e2e", weight: 1, dashArray: "3 5" }} />
      )
    )}
    {polys.map((pl, i) => (
      <Polygon key={`sp${i}`} positions={pl} pathOptions={{ color: sc, fillColor: sc, fillOpacity: 0.12, weight: 2, dashArray: "4 2" }} />
    ))}
    {streetLines.map((ln, i) => (
      <Polyline key={`sl${i}`} positions={ln} pathOptions={{ color: sc, weight: 2.5, opacity: 0.75 }} />
    ))}
    {valid.map(s => (
      <Marker
        key={s.station_name}
        position={[s.lat, s.lon]}
        icon={makeStationIcon(s, hovered?.station_name === s.station_name)}
        eventHandlers={{
          mouseover: () => onHover(s, map),
          mouseout: () => onHover(null, map),
          click: () => setTimeout(() => onSelect(s), 0),
        }}
      />
    ))}
  </>);
}
 
function StationMap({ data, onSelect, showSupply, extraTooltip, mapHeight }) {
  const { hovered, hoverPos, handleHover } = useMapHover();
  const supplyWkt = useSupplyWkt(showSupply ? hovered : null);
  const h = mapHeight || "100%";
  return (
    <div style={{ position: "relative", width: "100%", height: h, minHeight: 300, borderRadius: 10, overflow: "hidden", border: "1px solid #141e2e" }}>
      <style>{LEAFLET_CSS}</style>
      <MapContainer center={MAP_CENTER} zoom={MAP_ZOOM} scrollWheelZoom style={{ width: "100%", height: "100%", minHeight: 300 }}>
        <TileLayer url={TILE_URL} attribution={TILE_ATTR} />
        <StationMarkers
          data={data}
          onSelect={onSelect}
          onHover={handleHover}
          hovered={hovered}
          supplyWKT={supplyWkt}
        />
      </MapContainer>
      {hovered && hoverPos && (
        <MapTooltip pos={hoverPos}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#e4eaf0", marginBottom: 3 }}>{hovered.station_name}</div>
          <div style={{ fontSize: 10, color: "#6b7a8e", marginBottom: 6, fontFamily: mono }}>{hovered.installation_code} · {hovered.type_of_installation}</div>
          <div style={{ display: "flex", gap: 10, fontSize: 10, fontFamily: mono, alignItems: "center" }}>
            <span style={{ color: rc(hovered.risk_class) }}>CI {fmt(hovered.criticality_index, 2)}</span>
            <span style={{ color: "#333" }}>|</span>
            <span style={{ color: "#8a96a6" }}>Pop {Math.round(num(hovered.population_served)).toLocaleString()}</span>
            <span style={{ color: "#333" }}>|</span>
            <RiskBadge riskClass={hovered.risk_class} small />
          </div>
          {supplyWkt && <div style={{ marginTop: 4, fontSize: 8, color: "#5eaaff" }}>Supply area shown on map</div>}
          {extraTooltip && extraTooltip(hovered)}
        </MapTooltip>
      )}
      <MapLegend />
      <div style={{ position: "absolute", top: 12, right: 12, fontSize: 9, color: "#dde4ec", fontFamily: mono, zIndex: 1000, background: "#0a1018aa", padding: "3px 8px", borderRadius: 4 }}>
        {data.length} substations
      </div>
    </div>
  );
}
 
// ═══════════════════════════════════════════════════════════════
// TAB VIEWS
// ═══════════════════════════════════════════════════════════════
function RiskMapView({ data, searchTerm, allData }) {
  // Keep selection fully local — bypasses the multi-level callback
  // chain that was causing the popup not to appear.
  const [selected, setSelected] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeRisk, setActiveRisk] = useState("high");
  const listRef = useRef(null);
  const isMobile = useIsMobile();
 
  const filtered = useMemo(() => {
    if (!searchTerm) return data;
    const q = searchTerm.toLowerCase();
    return data.filter(s =>
      s.station_name?.toLowerCase().includes(q) ||
      s.installation_code?.toLowerCase().includes(q)
    );
  }, [data, searchTerm]);
 
  // Group all data (unfiltered) by risk class, sorted by CI desc
  const riskGroups = useMemo(() => {
    return Object.fromEntries(
      RISK_ORDER.map(r => [
        r,
        data
          .filter(s => s.risk_class?.toLowerCase() === r)
          .sort((a, b) => num(b.criticality_index) - num(a.criticality_index)),
      ])
    );
  }, [data]);
 
  const riskCounts = Object.fromEntries(
    RISK_ORDER.map(r => [r, riskGroups[r]?.length || 0])
  );
 
  // Scroll list to top when switching risk tab
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [activeRisk]);
 
  const handleSelect = useCallback((s) => {
    setSelected(s);
  }, []);
 
  const handleClose = useCallback(() => setSelected(null), []);
 
  const activeList = riskGroups[activeRisk] || [];
 
  return (
    <div style={{ display: "flex", flexDirection: isMobile ? "column" : "row", height: isMobile ? "auto" : "calc(100vh - 160px)", minHeight: isMobile ? "auto" : 500, gap: 12 }}>
      {/* ── Map ── */}
      <div style={{ flex: isMobile ? "none" : (sidebarOpen ? "3 1 0" : "1 1 0"), minWidth: 0, transition: "flex 0.25s ease", height: isMobile ? "50vh" : "auto", minHeight: isMobile ? 300 : "auto" }}>
        <StationMap
          data={filtered}
          onSelect={handleSelect}
          showSupply
          mapHeight="100%"
        />
      </div>
 
      {/* ── Sidebar toggle button ── */}
      <button
        onClick={() => setSidebarOpen(v => !v)}
        title={sidebarOpen ? "Collapse list" : "Expand list"}
        style={{
          alignSelf: "center",
          flexShrink: 0,
          width: isMobile ? 56 : 20,
          height: isMobile ? 20 : 56,
          background: "#0a1018",
          border: "1px solid #1a2a3d",
          borderRadius: 5,
          color: "#4a5a6e",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 11,
          padding: 0,
          transform: isMobile ? "rotate(90deg)" : "none",
        }}
      >
        {sidebarOpen ? "›" : "‹"}
      </button>
 
      {/* ── Sidebar ── */}
      {sidebarOpen && (
        <div style={{
          flex: isMobile ? "none" : "1 1 0",
          minWidth: isMobile ? "auto" : 240,
          maxWidth: isMobile ? "none" : 340,
          maxHeight: isMobile ? 300 : "none",
          display: "flex",
          flexDirection: "column",
          background: "#0a1018",
          borderRadius: 10,
          border: "1px solid #141e2e",
          overflow: "hidden",
        }}>
          {/* Header */}
          <div style={{ padding: "12px 14px 0", flexShrink: 0 }}>
            <div style={{ fontSize: 9, color: "#4a5a6e", fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", fontFamily: mono, marginBottom: 10 }}>
              Substations by Risk
            </div>
 
            {/* Risk class tabs */}
            <div style={{ display: "flex", gap: 0, borderBottom: "1px solid #141e2e" }}>
              {RISK_ORDER.map(r => {
                const isActive = activeRisk === r;
                const c = RISK_COLORS[r];
                return (
                  <button
                    key={r}
                    onClick={() => setActiveRisk(r)}
                    style={{
                      flex: 1,
                      padding: "7px 4px",
                      background: "none",
                      border: "none",
                      borderBottom: isActive ? `2px solid ${c}` : "2px solid transparent",
                      color: isActive ? c : "#3a4a5e",
                      fontSize: 9,
                      fontFamily: mono,
                      fontWeight: 700,
                      cursor: "pointer",
                      textAlign: "center",
                      textTransform: "uppercase",
                      letterSpacing: 0.5,
                    }}
                  >
                    {RISK_LABEL[r]}
                    <div style={{ fontSize: 11, fontWeight: 800, color: isActive ? c : "#3a4a5e", marginTop: 1 }}>
                      {riskCounts[r]}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
 
          {/* Station list — scrollable */}
          <div ref={listRef} style={{ flex: 1, overflowY: "auto", padding: "6px 0" }}>
            {activeList.length === 0 ? (
              <div style={{ padding: "24px 16px", textAlign: "center", color: "#3a4a5e", fontSize: 11, fontFamily: mono }}>
                No {RISK_LABEL[activeRisk].toLowerCase()} risk stations
              </div>
            ) : (
              activeList.map((s, i) => {
                const c = rc(s.risk_class);
                const isSelected = selected?.station_name === s.station_name;
                return (
                  <div
                    key={s.station_name}
                    onClick={() => handleSelect(s)}
                    style={{
                      padding: "10px 14px",
                      cursor: "pointer",
                      borderBottom: "1px solid #0d1620",
                      background: isSelected ? c + "12" : "transparent",
                      borderLeft: isSelected ? `3px solid ${c}` : "3px solid transparent",
                      transition: "background 0.1s",
                    }}
                    onMouseEnter={e => { if (!isSelected) e.currentTarget.style.background = "#141e2e"; }}
                    onMouseLeave={e => { if (!isSelected) e.currentTarget.style.background = "transparent"; }}
                  >
                    {/* Station name */}
                    <div style={{ fontSize: 11, fontWeight: 700, color: "#d0d8e4", marginBottom: 5, lineHeight: 1.3 }}>
                      {s.station_name}
                    </div>
 
                    {/* Stats row */}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "3px 10px" }}>
                      <Stat label="Risk" value={<RiskBadge riskClass={s.risk_class} small />} raw />
                      <Stat label="CI" value={fmt(s.criticality_index, 2)} color={c} />
                      <Stat label="Population" value={num(s.population_served) > 0 ? Math.round(num(s.population_served)).toLocaleString() : "—"} />
                      <Stat label="Ent. Score" value={fmt(s.ent_score, 3)} color="#c084fc" />
                    </div>
                  </div>
                );
              })
            )}
          </div>
 
          {/* Footer count */}
          <div style={{ padding: "8px 14px", borderTop: "1px solid #141e2e", flexShrink: 0, fontSize: 9, color: "#3a4a5e", fontFamily: mono }}>
            {activeList.length} station{activeList.length !== 1 ? "s" : ""} · click to open detail
          </div>
        </div>
      )}
 
      {/* Popup — rendered via portal directly from this component */}
      {selected && <SubstationPopup station={selected} onClose={handleClose} allData={allData} />}
    </div>
  );
}
 
// Tiny inline stat helper for the sidebar list
function Stat({ label, value, color, raw }) {
  return (
    <div>
      <div style={{ fontSize: 8, color: "#3a4a5e", fontFamily: mono, marginBottom: 1, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</div>
      {raw ? value : <div style={{ fontSize: 10, fontFamily: mono, color: color || "#7a8a9e", fontWeight: 600 }}>{value}</div>}
    </div>
  );
}
 
// ── SHARED ANALYTICS HELPERS (extracted from HistoricalView) ──────
function tagCause(r) {
  const fg = num(r.fg), fgExt = num(r.fg_extreme_indicator);
  const rr = num(r.rr), hu = num(r.hu);
  const tx = num(r.tx), tg = num(r.tg);
  const windScore = fgExt > 1 ? fgExt : (fg > 4 ? fg / 3 : 0);
  const rainScore = rr > 8 ? rr / 10 : 0;
  const heatScore = tx > 33 ? (tx - 33) / 5 : 0;
  const coldScore = tg < 2 ? (2 - tg) / 4 : 0;
  const compound = windScore > 0.4 && rainScore > 0.3 ? (windScore + rainScore) * 1.5 : 0;
  const best = Math.max(compound, windScore, rainScore, heatScore, coldScore);
  if (best < 0.2) return "other";
  if (best === compound) return "compound";
  if (best === windScore) return "wind";
  if (best === rainScore) return "rain";
  if (best === heatScore) return "heat";
  return "cold";
}
const CAUSE_META = {
  wind: { label: "Wind", color: "#5eaaff" },
  rain: { label: "Rain", color: "#3ddc84" },
  compound: { label: "Compound", color: "#ff7a2d" },
  heat: { label: "Heat", color: "#ff2d2d" },
  cold: { label: "Cold", color: "#c084fc" },
  other: { label: "Other", color: "#4a5a6e" },
};
const CAUSE_KEYS = ["wind", "rain", "compound", "heat", "cold", "other"];
 
// ── DONUT CHART (inline SVG) ─────────────────────────────────────
function DonutChart({ segments, centerValue, centerLabel, size = 120 }) {
  const [hoverIdx, setHoverIdx] = useState(null);
  const total = segments.reduce((a, s) => a + s.value, 0);
  const cx = size / 2, cy = size / 2, r = size * 0.38, sw = size * 0.12;
 
  let angle = -90;
  const paths = segments.map((seg, i) => {
    if (total === 0) return null;
    const pct = seg.value / total;
    const sweep = pct * 360;
    const startAngle = angle;
    angle += sweep;
    const endAngle = angle;
    const startRad = (startAngle * Math.PI) / 180;
    const endRad = (endAngle * Math.PI) / 180;
    const x1 = cx + r * Math.cos(startRad);
    const y1 = cy + r * Math.sin(startRad);
    const x2 = cx + r * Math.cos(endRad);
    const y2 = cy + r * Math.sin(endRad);
    const large = sweep > 180 ? 1 : 0;
    const d = `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2}`;
    return (
      <path
        key={i}
        d={d}
        fill="none"
        stroke={seg.color}
        strokeWidth={hoverIdx === i ? sw + 4 : sw}
        strokeLinecap="butt"
        style={{ transition: "stroke-width 0.2s", cursor: "pointer", filter: hoverIdx === i ? `drop-shadow(0 0 6px ${seg.color}80)` : "none" }}
        onMouseEnter={() => setHoverIdx(i)}
        onMouseLeave={() => setHoverIdx(null)}
      />
    );
  });
 
  return (
    <div style={{ position: "relative", display: "inline-flex", flexDirection: "column", alignItems: "center" }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        {/* Background ring */}
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="#141e2e" strokeWidth={sw} />
        {paths}
        {/* Center text */}
        <text x={cx} y={cy - 6} textAnchor="middle" dominantBaseline="middle" fill="#e4eaf0" fontFamily={mono} fontSize={size * 0.17} fontWeight="700">
          {centerValue}
        </text>
        <text x={cx} y={cy + 10} textAnchor="middle" dominantBaseline="middle" fill="#4a5a6e" fontFamily={mono} fontSize={size * 0.075} fontWeight="600" letterSpacing="0.5">
          {centerLabel}
        </text>
      </svg>
      {/* Hover tooltip */}
      {hoverIdx !== null && segments[hoverIdx] && total > 0 && (
        <div style={{
          position: "absolute", top: -8, left: "50%", transform: "translateX(-50%) translateY(-100%)",
          background: "#111c2af0", border: "1px solid #2a3a4d", borderRadius: 6,
          padding: "6px 10px", fontSize: 10, fontFamily: mono, color: "#dde4ec",
          whiteSpace: "nowrap", zIndex: 10, boxShadow: "0 4px 12px #00000060",
          pointerEvents: "none",
        }}>
          <span style={{ color: segments[hoverIdx].color, fontWeight: 700 }}>{segments[hoverIdx].label}</span>
          {": "}
          <span style={{ color: "#e4eaf0" }}>{segments[hoverIdx].value.toLocaleString()}</span>
          <span style={{ color: "#6b7a8e" }}> ({total > 0 ? ((segments[hoverIdx].value / total) * 100).toFixed(1) : 0}%)</span>
        </div>
      )}
    </div>
  );
}
 
// ── WEATHER RANGE SLIDER (total range + 30d band + forecast dot) ──
function WeatherRangeSlider({ label, unit, totalMin, totalMax, rangeMin, rangeMax, forecast }) {
  const [hov, setHov] = useState(false);
  const span = totalMax - totalMin;
  if (span <= 0) return null;
 
  const toPct = v => Math.min(Math.max((v - totalMin) / span, 0), 1) * 100;
  const bandLeft = toPct(rangeMin);
  const bandRight = toPct(rangeMax);
  const dotPct = toPct(forecast);
 
  // Color logic: red if forecast exceeds 30d range (above OR below), blue if within range
  const outsideRange = forecast > rangeMax || forecast < rangeMin;
  const valColor = outsideRange ? "#ff2d2d" : "#5eaaff";
 
  return (
    <div
      style={{ padding: "6px 0" }}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
    >
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, alignItems: "baseline" }}>
        <span style={{ fontSize: 9, color: "#5a6a7e", fontFamily: mono, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</span>
        <span style={{ fontSize: 11, fontFamily: mono, fontWeight: 600, color: valColor }}>{forecast}{unit}</span>
      </div>
      <div style={{ position: "relative", height: 8, background: "#0e1620", borderRadius: 4, border: "1px solid #1a2a3d" }}>
        {/* 30-day range band */}
        <div style={{
          position: "absolute", top: 1, bottom: 1,
          left: `${bandLeft}%`,
          width: `${Math.max(bandRight - bandLeft, 1)}%`,
          background: `${valColor}20`,
          borderRadius: 3,
          border: `1px solid ${valColor}30`,
          transition: "all 0.4s ease",
        }} />
        {/* Forecast dot */}
        <div style={{
          position: "absolute", top: "50%", left: `${dotPct}%`,
          width: hov ? 14 : 10, height: hov ? 14 : 10,
          borderRadius: "50%", background: valColor,
          border: `2px solid ${hov ? "#fff" : valColor}`,
          boxShadow: `0 0 10px ${valColor}80`,
          transform: "translate(-50%, -50%)",
          transition: "all 0.2s ease",
          zIndex: 2,
        }} />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", marginTop: 2, alignItems: "center" }}>
        <span style={{ fontSize: 7, color: "#3a4a5e", fontFamily: mono }}>{totalMin}{unit}</span>
        {hov && (
          <span style={{ fontSize: 7, color: "#5a6a7e", fontFamily: mono }}>
            30d: {rangeMin}{unit} – {rangeMax}{unit}
          </span>
        )}
        <span style={{ fontSize: 7, color: "#3a4a5e", fontFamily: mono }}>{totalMax}{unit}</span>
      </div>
    </div>
  );
}
 
// ── HAZARD SLIDER (hover to reveal value) ────────────────────────
function HazardSlider({ name, value, icon }) {
  const [hov, setHov] = useState(false);
  const pct = Math.min(Math.max(value, 0), 1) * 100;
  const c = value >= 0.7 ? "#ff2d2d" : value >= 0.4 ? "#ff7a2d" : value > 0 ? "#5eaaff" : "#2a3a4d";
  const grad = value >= 0.7
    ? "linear-gradient(90deg, #ff2d2d, #ff6b4a)"
    : value >= 0.4
    ? "linear-gradient(90deg, #ff7a2d, #ffaa44)"
    : value > 0
    ? "linear-gradient(90deg, #5eaaff, #82c4ff)"
    : "linear-gradient(90deg, #1a2a3d, #1a2a3d)";
 
  return (
    <div
      style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 0", cursor: "default" }}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
    >
      <span style={{ width: 18, textAlign: "center", fontSize: 12, flexShrink: 0 }}>{icon}</span>
      <span style={{ width: 90, fontSize: 10.5, color: value > 0 ? "#b0b8c4" : "#3a4a5e", flexShrink: 0, fontWeight: value >= 0.7 ? 600 : 400 }}>{name}</span>
      <div style={{ flex: 1, position: "relative", height: 6, background: "#0e1620", borderRadius: 3, border: "1px solid #1a2a3d" }}>
        <div style={{
          position: "absolute", top: 0, left: 0, bottom: 0,
          width: `${pct}%`, background: grad, borderRadius: 2,
          boxShadow: value > 0 ? `0 0 8px ${c}50` : "none",
          transition: "width 0.6s cubic-bezier(0.22,1,0.36,1)",
        }} />
        {/* Tick marks at 0.33, 0.67 */}
        {[33, 67].map(t => (
          <div key={t} style={{ position: "absolute", top: -1, left: `${t}%`, width: 1, height: 8, background: "#2a3a4d" }} />
        ))}
        {/* Value marker */}
        {value > 0 && (
          <div style={{
            position: "absolute", top: "50%", left: `${pct}%`,
            width: hov ? 10 : 7, height: hov ? 10 : 7,
            borderRadius: "50%", background: c,
            border: hov ? "2px solid #fff" : `1px solid ${c}`,
            boxShadow: `0 0 6px ${c}80`,
            transform: "translate(-50%, -50%)", transition: "all 0.2s", zIndex: 2,
          }} />
        )}
      </div>
      <span style={{
        width: 32, textAlign: "right", fontFamily: mono, fontSize: 10,
        color: hov ? c : "transparent",
        fontWeight: 600, transition: "color 0.2s",
        flexShrink: 0,
      }}>
        {fmt(value, 2)}
      </span>
    </div>
  );
}
 
// ── WEATHER CONDITION ICON (Apple-style) ─────────────────────────
function WeatherIcon({ station, size = 72 }) {
  const rain = num(station.rain_sum);
  const wind = num(station.fg);
  const temp = num(station.tx);
  const hu = num(station.hu);
  const tn = num(station.tn);
 
  let condition = "sun";
  if (tn < 0 || (temp < 3 && rain > 0)) condition = "snow";
  else if (rain > 15 && wind > 4) condition = "thunderstorm";
  else if (rain > 3) condition = "rain";
  else if (hu > 80 || rain > 0) condition = "cloudy";
 
  const icons = {
    sun: (
      <svg viewBox="0 0 80 80" width={size} height={size}>
        <defs>
          <radialGradient id="sunGrad" cx="50%" cy="50%">
            <stop offset="0%" stopColor="#ffd43b" />
            <stop offset="100%" stopColor="#ff922b" />
          </radialGradient>
          <filter id="sunGlow"><feGaussianBlur stdDeviation="3" /><feMerge><feMergeNode /><feMergeNode in="SourceGraphic" /></feMerge></filter>
        </defs>
        <circle cx="40" cy="40" r="16" fill="url(#sunGrad)" filter="url(#sunGlow)" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((a, i) => {
          const rad = (a * Math.PI) / 180;
          const x1 = 40 + 22 * Math.cos(rad), y1 = 40 + 22 * Math.sin(rad);
          const x2 = 40 + 30 * Math.cos(rad), y2 = 40 + 30 * Math.sin(rad);
          return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="#ffd43b" strokeWidth="2.5" strokeLinecap="round" opacity="0.8" />;
        })}
      </svg>
    ),
    cloudy: (
      <svg viewBox="0 0 80 80" width={size} height={size}>
        <defs>
          <linearGradient id="cloudGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#8aa2c0" />
            <stop offset="100%" stopColor="#6b7fa0" />
          </linearGradient>
        </defs>
        <circle cx="55" cy="24" r="10" fill="#ffd43b" opacity="0.4" />
        <ellipse cx="40" cy="46" rx="24" ry="14" fill="url(#cloudGrad)" />
        <ellipse cx="30" cy="42" rx="14" ry="12" fill="#9ab0cc" />
        <ellipse cx="50" cy="40" rx="16" ry="13" fill="#8aa2c0" />
      </svg>
    ),
    rain: (
      <svg viewBox="0 0 80 80" width={size} height={size}>
        <defs>
          <linearGradient id="rainCloudGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#6b7fa0" />
            <stop offset="100%" stopColor="#4a5e7a" />
          </linearGradient>
        </defs>
        <ellipse cx="40" cy="34" rx="24" ry="14" fill="url(#rainCloudGrad)" />
        <ellipse cx="30" cy="30" rx="14" ry="12" fill="#5a7090" />
        <ellipse cx="50" cy="28" rx="16" ry="13" fill="#6b7fa0" />
        {[[28, 50], [36, 54], [44, 48], [52, 52]].map(([x, y], i) => (
          <line key={i} x1={x} y1={y} x2={x - 3} y2={y + 12} stroke="#5eaaff" strokeWidth="2" strokeLinecap="round" opacity={0.5 + i * 0.12} />
        ))}
      </svg>
    ),
    thunderstorm: (
      <svg viewBox="0 0 80 80" width={size} height={size}>
        <defs>
          <linearGradient id="stormGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#4a5e7a" />
            <stop offset="100%" stopColor="#2d3a4e" />
          </linearGradient>
        </defs>
        <ellipse cx="40" cy="30" rx="26" ry="15" fill="url(#stormGrad)" />
        <ellipse cx="28" cy="26" rx="15" ry="13" fill="#3a4e6a" />
        <ellipse cx="52" cy="24" rx="17" ry="14" fill="#4a5e7a" />
        <polygon points="38,42 44,42 41,54 48,54 36,70 40,58 34,58" fill="#ffd43b" opacity="0.9" />
        {[[26, 46], [54, 48]].map(([x, y], i) => (
          <line key={i} x1={x} y1={y} x2={x - 2} y2={y + 10} stroke="#5eaaff" strokeWidth="1.5" strokeLinecap="round" opacity="0.4" />
        ))}
      </svg>
    ),
    snow: (
      <svg viewBox="0 0 80 80" width={size} height={size}>
        <ellipse cx="40" cy="32" rx="24" ry="14" fill="#8aa2c0" />
        <ellipse cx="30" cy="28" rx="14" ry="12" fill="#9ab0cc" />
        <ellipse cx="50" cy="26" rx="16" ry="13" fill="#8aa2c0" />
        {[[28, 52], [40, 56], [52, 50], [34, 62], [46, 64]].map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r="2.5" fill="#c8d8ec" opacity={0.5 + i * 0.1} />
        ))}
      </svg>
    ),
  };
 
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      {icons[condition]}
    </div>
  );
}
 
const SEVERITY_COLORS = { red: "#ff2d2d", orange: "#ff7a2d", yellow: "#ffc42d" };
 
// ── ANALYTICS ───────────────────────────────────────────────────────
function AnalyticsView({ data, historyData }) {
  const isMobile = useIsMobile();
  const totalPop = data.reduce((a, s) => a + num(s.population_served), 0);
  const avgCI = data.length ? data.reduce((a, s) => a + num(s.criticality_index), 0) / data.length : 0;
  const avgDensity = data.length ? data.reduce((a, s) => a + num(s.substation_density_5km), 0) / data.length : 0;
  const avgEnt = data.length ? data.reduce((a, s) => a + num(s.ent_score), 0) / data.length : 0;
 
  const riskCounts = Object.fromEntries(RISK_ORDER.map(r => [r, data.filter(s => s.risk_class?.toLowerCase() === r).length]));
  const riskDist = RISK_ORDER.map(r => ({ label: r, count: riskCounts[r], color: RISK_COLORS[r] }));
 
  // ── Population, Enterprise & Critical Infra by risk class ──
  const popByRisk = RISK_ORDER.map(r => ({
    label: RISK_LABEL[r], color: RISK_COLORS[r],
    value: Math.round(data.filter(s => s.risk_class?.toLowerCase() === r).reduce((a, s) => a + num(s.population_served), 0)),
  }));
  const popMediumPlus = popByRisk.filter(p => ["High", "Elevated", "Medium"].includes(p.label)).reduce((a, p) => a + p.value, 0);
 
  // Enterprise: uses enterprise_count field (placeholder — will be populated later)
  const entByRisk = RISK_ORDER.map(r => ({
    label: RISK_LABEL[r], color: RISK_COLORS[r],
    value: Math.round(data.filter(s => s.risk_class?.toLowerCase() === r).reduce((a, s) => a + num(s.enterprise_count), 0)),
  }));
  const entMediumPlus = entByRisk.filter(p => ["High", "Elevated", "Medium"].includes(p.label)).reduce((a, p) => a + p.value, 0);
  const totalEnt = entByRisk.reduce((a, p) => a + p.value, 0);
 
  // Critical Infrastructure: uses poi_count field (placeholder — will be populated later)
  const poiByRisk = RISK_ORDER.map(r => ({
    label: RISK_LABEL[r], color: RISK_COLORS[r],
    value: Math.round(data.filter(s => s.risk_class?.toLowerCase() === r).reduce((a, s) => a + num(s.poi_count), 0)),
  }));
  const poiMediumPlus = poiByRisk.filter(p => ["High", "Elevated", "Medium"].includes(p.label)).reduce((a, p) => a + p.value, 0);
  const totalPoi = poiByRisk.reduce((a, p) => a + p.value, 0);
 
  // ── Historical analytics (cause breakdown, event/calm, peak month) ──
  const histDerived = useMemo(() => {
    if (!historyData || !historyData.length) return null;
    const isEventRow = r => {
      const l = r.label;
      if (l == null || l === "") return false;
      if (typeof l === "number") return l === 1;
      const s = String(l).toLowerCase().trim();
      return s === "1" || s === "event" || s === "true" || s === "yes";
    };
    const eventRows = historyData.filter(isEventRow);
    const calmRows = historyData.filter(r => !isEventRow(r));
    if (!eventRows.length) return null;
 
    const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
 
    // Peak month
    const monthCounts = Array(12).fill(0);
    eventRows.forEach(r => {
      const d = r.date || r.forecast_date; if (!d) return;
      const mo = parseInt(d.split("-")[1]); if (mo >= 1 && mo <= 12) monthCounts[mo - 1]++;
    });
    const peakMoIdx = monthCounts.reduce((bI, v, i, a) => v > a[bI] ? i : bI, 0);
    const peakMonth = MONTHS[peakMoIdx];
 
    // Dominant cause
    const causeCounts = {};
    eventRows.forEach(r => { const c = tagCause(r); causeCounts[c] = (causeCounts[c] || 0) + 1; });
    const dominantCause = Object.entries(causeCounts).sort(([, a], [, b]) => b - a)[0]?.[0] || "—";
 
    // Cause breakdown totals for visual bar
    const causeData = CAUSE_KEYS.map(k => ({
      key: k, label: CAUSE_META[k].label, color: CAUSE_META[k].color,
      count: causeCounts[k] || 0,
    }));
    const maxCause = Math.max(...causeData.map(c => c.count), 1);
 
    // Event vs calm comparison
    const avg = arr => arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1) : 0;
    const wE = { fg: [], rr: [], hu: [], tg: [] };
    const wC = { fg: [], rr: [], hu: [], tg: [] };
    eventRows.forEach(r => { const f = num(r.fg), rr2 = num(r.rr), h = num(r.hu), t = num(r.tg); if (f > 0) wE.fg.push(f); if (rr2 > 0) wE.rr.push(rr2); if (h > 0) wE.hu.push(h); if (t) wE.tg.push(t); });
    calmRows.forEach(r => { const f = num(r.fg), rr2 = num(r.rr), h = num(r.hu), t = num(r.tg); if (f > 0) wC.fg.push(f); if (rr2 > 0) wC.rr.push(rr2); if (h > 0) wC.hu.push(h); if (t) wC.tg.push(t); });
    const compare = [
      { label: "Wind (m/s)", event: avg(wE.fg), calm: avg(wC.fg) },
      { label: "Rain (mm)", event: avg(wE.rr), calm: avg(wC.rr) },
      { label: "Humidity (%)", event: avg(wE.hu), calm: avg(wC.hu) },
      { label: "Temp (°C)", event: avg(wE.tg), calm: avg(wC.tg) },
    ];
    const maxCompare = Math.max(...compare.flatMap(c => [c.event, c.calm]), 1);
 
    return { totalEvents: eventRows.length, totalCalm: calmRows.length, peakMonth, dominantCause, causeData, maxCause, compare, maxCompare, monthCounts, MONTHS };
  }, [historyData]);
 
  // ── Sorted lists for scrollable tables ──
  const popSorted = useMemo(() => [...data].sort((a, b) => num(b.population_served) - num(a.population_served)), [data]);
  const entSorted = useMemo(() => [...data].sort((a, b) => num(b.ent_score) - num(a.ent_score)), [data]);
  const poiSorted = useMemo(() => [...data].sort((a, b) => num(b.poi_score) - num(a.poi_score)), [data]);
 
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, overflow: "auto", paddingBottom: 8 }}>
 
      {/* ── KPI Row ── */}
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "repeat(2, 1fr)" : "repeat(6, 1fr)", gap: 10 }}>
        {[
          { l: "Substations", v: data.length, c: "#e4eaf0", sub: "total monitored" },
          { l: "High Risk", v: riskCounts.high, c: RISK_COLORS.high, sub: `${data.length ? ((riskCounts.high / data.length) * 100).toFixed(0) : 0}% of network` },
          { l: "Elevated", v: riskCounts.elevated, c: RISK_COLORS.elevated, sub: `${data.length ? ((riskCounts.elevated / data.length) * 100).toFixed(0) : 0}% of network` },
          { l: "Medium", v: riskCounts.medium, c: RISK_COLORS.medium, sub: `${data.length ? ((riskCounts.medium / data.length) * 100).toFixed(0) : 0}% of network` },
          { l: "Low Risk", v: riskCounts.low, c: RISK_COLORS.low, sub: `${data.length ? ((riskCounts.low / data.length) * 100).toFixed(0) : 0}% of network` },
          { l: "Total Pop.", v: Math.round(totalPop).toLocaleString(), c: "#c084fc", sub: "people served" },
        ].map((k, i) => (
          <Panel key={i} style={{ padding: "14px 16px" }}>
            <div style={{ fontSize: 8, color: "#4a5a6e", fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", fontFamily: mono, marginBottom: 6 }}>{k.l}</div>
            <div style={{ fontSize: 22, fontWeight: 800, color: k.c, fontFamily: mono }}>{k.v}</div>
            <div style={{ fontSize: 9, color: "#3a4a5e", marginTop: 3, fontFamily: mono }}>{k.sub}</div>
          </Panel>
        ))}
      </div>
 
      {/* ── Risk Exposure Section ── */}
      <div>
        <div style={{ fontSize: 11, fontWeight: 700, color: "#e4eaf0", letterSpacing: -0.2, marginBottom: 10, display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ width: 3, height: 14, borderRadius: 2, background: "#5eaaff" }} />
          Risk Exposure by Category
        </div>
        <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr 1fr", gap: 12 }}>
 
          {/* Population */}
          <Panel style={{ padding: "16px 18px" }}>
            <SL>Population</SL>
            <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
              <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                {popByRisk.map(p => (
                  <div key={p.label} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10 }}>
                    <div style={{ width: 5, height: 5, borderRadius: "50%", background: p.color, flexShrink: 0 }} />
                    <span style={{ width: 52, color: p.color, fontWeight: 600, fontSize: 9 }}>{p.label}</span>
                    <span style={{ fontFamily: mono, color: "#6b7a8e", fontSize: 9 }}>{p.value.toLocaleString()}</span>
                  </div>
                ))}
              </div>
              <DonutChart
                segments={popByRisk}
                centerValue={popMediumPlus > 999999 ? `${(popMediumPlus / 1000000).toFixed(1)}M` : popMediumPlus > 999 ? `${(popMediumPlus / 1000).toFixed(0)}K` : popMediumPlus.toLocaleString()}
                centerLabel="MED+ RISK"
                size={100}
              />
            </div>
          </Panel>
 
          {/* Enterprise */}
          <Panel style={{ padding: "16px 18px" }}>
            <SL>Enterprise</SL>
            <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
              <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                {entByRisk.map(p => (
                  <div key={p.label} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10 }}>
                    <div style={{ width: 5, height: 5, borderRadius: "50%", background: p.color, flexShrink: 0 }} />
                    <span style={{ width: 52, color: p.color, fontWeight: 600, fontSize: 9 }}>{p.label}</span>
                    <span style={{ fontFamily: mono, color: "#6b7a8e", fontSize: 9 }}>{p.value.toLocaleString()}</span>
                  </div>
                ))}
              </div>
              <DonutChart
                segments={entByRisk}
                centerValue={totalEnt > 0 ? entMediumPlus.toLocaleString() : "—"}
                centerLabel={totalEnt > 0 ? "MED+ RISK" : "NO DATA"}
                size={100}
              />
            </div>
            {totalEnt === 0 && <div style={{ fontSize: 8, color: "#3a4a5e", fontFamily: mono, marginTop: 6, fontStyle: "italic" }}></div>}
          </Panel>
 
          {/* Critical Infrastructure */}
          <Panel style={{ padding: "16px 18px" }}>
            <SL>Critical Infrastructure</SL>
            <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
              <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                {poiByRisk.map(p => (
                  <div key={p.label} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10 }}>
                    <div style={{ width: 5, height: 5, borderRadius: "50%", background: p.color, flexShrink: 0 }} />
                    <span style={{ width: 52, color: p.color, fontWeight: 600, fontSize: 9 }}>{p.label}</span>
                    <span style={{ fontFamily: mono, color: "#6b7a8e", fontSize: 9 }}>{p.value.toLocaleString()}</span>
                  </div>
                ))}
              </div>
              <DonutChart
                segments={poiByRisk}
                centerValue={totalPoi > 0 ? poiMediumPlus.toLocaleString() : "—"}
                centerLabel={totalPoi > 0 ? "MED+ RISK" : "NO DATA"}
                size={100}
              />
            </div>
            {totalPoi === 0 && <div style={{ fontSize: 8, color: "#3a4a5e", fontFamily: mono, marginTop: 6, fontStyle: "italic" }}></div>}
          </Panel>
        </div>
      </div>
 
      {/* ── Network Profile + Disturbance Reasons ── */}
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 14 }}>
        {/* Left: Network Profile */}
        <Panel style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#e4eaf0", letterSpacing: -0.2, display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 3, height: 14, borderRadius: 2, background: "#c084fc" }} />
            Network Profile
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {[
              { l: "Coastal Stations", v: `${data.filter(s => bool(s.is_coastal_region)).length} (${data.length ? ((data.filter(s => bool(s.is_coastal_region)).length / data.length) * 100).toFixed(0) : 0}%)`, c: "#5eaaff" },
              { l: "Highland / Mountain", v: `${data.filter(s => bool(s.is_highland) || bool(s.is_mountain)).length} (${data.length ? ((data.filter(s => bool(s.is_highland) || bool(s.is_mountain)).length / data.length) * 100).toFixed(0) : 0}%)`, c: "#c084fc" },
              { l: "Avg Density (5 km)", v: fmt(avgDensity, 1), c: "#ffc42d" },
              { l: "Avg Criticality", v: fmt(avgCI, 3), c: "#e879f9" },
              { l: "Avg Pop. Served", v: data.length ? Math.round(totalPop / data.length).toLocaleString() : "—", c: "#3ddc84" },
              { l: "Avg Enterprise Score", v: fmt(avgEnt, 3), c: "#f97316" },
              { l: "Avg Hazard Exposure", v: data.length ? fmt(data.reduce((a, s) => a + totalHazard(s), 0) / data.length, 2) : "—", c: "#ff2d2d" },
              { l: "High CI (> 0.7)", v: `${data.filter(s => num(s.criticality_index) > 0.7).length} stations`, c: "#ff7a2d" },
            ].map((r, i) => (
              <div key={i} style={{ padding: "8px 10px", background: "#070d15", borderRadius: 6, border: "1px solid #141e2e" }}>
                <div style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, marginBottom: 3, letterSpacing: 0.5 }}>{r.l}</div>
                <div style={{ fontSize: 15, fontWeight: 700, color: r.c, fontFamily: mono }}>{r.v}</div>
              </div>
            ))}
          </div>
        </Panel>
 
        {/* Right: Disturbance Reasons */}
        <Panel style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#e4eaf0", letterSpacing: -0.2, display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 3, height: 14, borderRadius: 2, background: "#ff7a2d" }} />
            Disturbance Reasons
          </div>
 
          {histDerived ? (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div style={{ padding: "8px 10px", background: "#070d15", borderRadius: 6, border: "1px solid #141e2e" }}>
                  <div style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, marginBottom: 3, letterSpacing: 0.5 }}>Peak Month</div>
                  <div style={{ fontSize: 15, fontWeight: 700, color: "#ff7a2d", fontFamily: mono }}>{histDerived.peakMonth}</div>
                </div>
                <div style={{ padding: "8px 10px", background: "#070d15", borderRadius: 6, border: "1px solid #141e2e" }}>
                  <div style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, marginBottom: 3, letterSpacing: 0.5 }}>Dominant Cause</div>
                  <div style={{ fontSize: 15, fontWeight: 700, color: CAUSE_META[histDerived.dominantCause]?.color || "#6b7a8e", fontFamily: mono }}>{CAUSE_META[histDerived.dominantCause]?.label || histDerived.dominantCause}</div>
                </div>
              </div>
 
              {/* Cause breakdown bars */}
              <div>
                <div style={{ fontSize: 8, color: "#4a5a6e", fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", fontFamily: mono, marginBottom: 6 }}>Cause Breakdown</div>
                {histDerived.causeData.filter(c => c.count > 0).map(c => (
                  <div key={c.key} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 5 }}>
                    <span style={{ width: 58, fontSize: 9, color: c.color, fontWeight: 600, fontFamily: mono }}>{c.label}</span>
                    <div style={{ flex: 1, height: 5, background: "#141e2e", borderRadius: 3, overflow: "hidden" }}>
                      <div style={{ height: "100%", width: `${(c.count / histDerived.maxCause) * 100}%`, background: c.color, borderRadius: 3 }} />
                    </div>
                    <span style={{ fontSize: 9, fontFamily: mono, color: "#6b7a8e", width: 30, textAlign: "right" }}>{c.count}</span>
                  </div>
                ))}
              </div>
 
              {/* Event vs Calm comparison */}
              <div>
                <div style={{ fontSize: 8, color: "#4a5a6e", fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", fontFamily: mono, marginBottom: 6 }}>
                  Event Day vs Calm Day
                  <span style={{ marginLeft: 8, fontWeight: 400 }}>
                    <span style={{ color: "#ff7a2d" }}>● Event</span>
                    <span style={{ color: "#5eaaff", marginLeft: 6 }}>● Calm</span>
                  </span>
                </div>
                {histDerived.compare.map(c => (
                  <div key={c.label} style={{ marginBottom: 6 }}>
                    <div style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, marginBottom: 2 }}>{c.label}</div>
                    <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                      <div style={{ flex: 1, height: 4, background: "#141e2e", borderRadius: 2, overflow: "hidden", position: "relative" }}>
                        <div style={{ position: "absolute", height: "100%", width: `${(c.event / histDerived.maxCompare) * 100}%`, background: "#ff7a2d", borderRadius: 2 }} />
                      </div>
                      <span style={{ fontSize: 8, fontFamily: mono, color: "#ff7a2d", width: 28, textAlign: "right" }}>{c.event}</span>
                    </div>
                    <div style={{ display: "flex", gap: 4, alignItems: "center", marginTop: 1 }}>
                      <div style={{ flex: 1, height: 4, background: "#141e2e", borderRadius: 2, overflow: "hidden", position: "relative" }}>
                        <div style={{ position: "absolute", height: "100%", width: `${(c.calm / histDerived.maxCompare) * 100}%`, background: "#5eaaff", borderRadius: 2 }} />
                      </div>
                      <span style={{ fontSize: 8, fontFamily: mono, color: "#5eaaff", width: 28, textAlign: "right" }}>{c.calm}</span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", flex: 1, color: "#3a4a5e", fontSize: 11, fontFamily: mono, padding: 20 }}>
              No history.csv loaded — upload to see disturbance analytics
            </div>
          )}
        </Panel>
      </div>
 
      {/* ── Scrollable Tables Row ── */}
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr 1fr", gap: 14 }}>
        {/* Population */}
        <Panel style={{ padding: 0, display: "flex", flexDirection: "column", maxHeight: 340 }}>
          <div style={{ padding: "12px 16px 8px", borderBottom: "1px solid #141e2e", flexShrink: 0 }}>
            <SL>Population by Station</SL>
          </div>
          <div style={{ overflow: "auto", flex: 1 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
              <thead style={{ position: "sticky", top: 0, background: "#070d15", zIndex: 2 }}>
                <tr style={{ color: "#4a5a6e", fontFamily: mono, fontSize: 8 }}>
                  <th style={{ textAlign: "left", padding: "6px 10px", borderBottom: "1px solid #141e2e" }}>Station</th>
                  <th style={{ textAlign: "right", padding: "6px 6px", borderBottom: "1px solid #141e2e" }}>Pop.</th>
                  <th style={{ textAlign: "right", padding: "6px 6px", borderBottom: "1px solid #141e2e" }}>POP</th>
                  <th style={{ textAlign: "right", padding: "6px 10px", borderBottom: "1px solid #141e2e" }}>CI</th>
                </tr>
              </thead>
              <tbody>
                {popSorted.map((s, i) => (
                  <tr key={s.station_name} style={{ borderBottom: "1px solid #0f1825", background: i % 2 ? "#070d1508" : "transparent" }}>
                    <td style={{ padding: "5px 10px", color: "#b0b8c4", maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.station_name}</td>
                    <td style={{ padding: "5px 6px", textAlign: "right", fontFamily: mono, color: "#6b7a8e" }}>{Math.round(num(s.population_served)).toLocaleString()}</td>
                    <td style={{ padding: "5px 6px", textAlign: "right", fontFamily: mono, color: "#5eaaff" }}>{fmt(s.pop_score, 2)}</td>
                    <td style={{ padding: "5px 10px", textAlign: "right", fontFamily: mono, color: rc(s.risk_class) }}>{fmt(s.criticality_index, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
 
        {/* Enterprise */}
        <Panel style={{ padding: 0, display: "flex", flexDirection: "column", maxHeight: 340 }}>
          <div style={{ padding: "12px 16px 8px", borderBottom: "1px solid #141e2e", flexShrink: 0 }}>
            <SL>Enterprise by Station</SL>
          </div>
          <div style={{ overflow: "auto", flex: 1 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
              <thead style={{ position: "sticky", top: 0, background: "#070d15", zIndex: 2 }}>
                <tr style={{ color: "#4a5a6e", fontFamily: mono, fontSize: 8 }}>
                  <th style={{ textAlign: "left", padding: "6px 10px", borderBottom: "1px solid #141e2e" }}>Station</th>
                  <th style={{ textAlign: "right", padding: "6px 6px", borderBottom: "1px solid #141e2e" }}>ENT</th>
                  <th style={{ textAlign: "right", padding: "6px 10px", borderBottom: "1px solid #141e2e" }}>CI</th>
                </tr>
              </thead>
              <tbody>
                {entSorted.map((s, i) => (
                  <tr key={s.station_name} style={{ borderBottom: "1px solid #0f1825", background: i % 2 ? "#070d1508" : "transparent" }}>
                    <td style={{ padding: "5px 10px", color: "#b0b8c4", maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.station_name}</td>
                    <td style={{ padding: "5px 6px", textAlign: "right", fontFamily: mono, color: "#c084fc" }}>{fmt(s.ent_score, 3)}</td>
                    <td style={{ padding: "5px 10px", textAlign: "right", fontFamily: mono, color: rc(s.risk_class) }}>{fmt(s.criticality_index, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
 
        {/* Critical Infrastructure */}
        <Panel style={{ padding: 0, display: "flex", flexDirection: "column", maxHeight: 340 }}>
          <div style={{ padding: "12px 16px 8px", borderBottom: "1px solid #141e2e", flexShrink: 0 }}>
            <SL>Critical Infrastructure</SL>
          </div>
          <div style={{ overflow: "auto", flex: 1 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
              <thead style={{ position: "sticky", top: 0, background: "#070d15", zIndex: 2 }}>
                <tr style={{ color: "#4a5a6e", fontFamily: mono, fontSize: 8 }}>
                  <th style={{ textAlign: "left", padding: "6px 10px", borderBottom: "1px solid #141e2e" }}>Station</th>
                  <th style={{ textAlign: "right", padding: "6px 6px", borderBottom: "1px solid #141e2e" }}>POI</th>
                  <th style={{ textAlign: "right", padding: "6px 10px", borderBottom: "1px solid #141e2e" }}>CI</th>
                </tr>
              </thead>
              <tbody>
                {poiSorted.map((s, i) => (
                  <tr key={s.station_name} style={{ borderBottom: "1px solid #0f1825", background: i % 2 ? "#070d1508" : "transparent" }}>
                    <td style={{ padding: "5px 10px", color: "#b0b8c4", maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.station_name}</td>
                    <td style={{ padding: "5px 6px", textAlign: "right", fontFamily: mono, color: "#ffc42d" }}>{fmt(s.poi_score, 3)}</td>
                    <td style={{ padding: "5px 10px", textAlign: "right", fontFamily: mono, color: rc(s.risk_class) }}>{fmt(s.criticality_index, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
 
      {/* ── Scatter Charts ── */}
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 14 }}>
        <Panel>
          <SL>Criticality Index vs Hazard Exposure</SL>
          <div style={{ position: "relative", height: 180, marginLeft: 40, marginBottom: 20 }}>
            <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: 1, background: "#1a2a3d" }} />
            <div style={{ position: "absolute", bottom: 0, top: 0, left: 0, width: 1, background: "#1a2a3d" }} />
            <span style={{ position: "absolute", bottom: -16, left: "50%", transform: "translateX(-50%)", fontSize: 9, color: "#4a5a6e", fontFamily: mono }}>CI →</span>
            <span style={{ position: "absolute", top: "50%", left: -35, transform: "rotate(-90deg) translateX(50%)", fontSize: 9, color: "#4a5a6e", fontFamily: mono, whiteSpace: "nowrap" }}>Hazard →</span>
            {data.map(s => (
              <div key={s.station_name} title={s.station_name} style={{ position: "absolute", left: `${num(s.criticality_index) * 100}%`, bottom: `${Math.min(totalHazard(s) / 5, 1) * 100}%`, width: 10, height: 10, borderRadius: "50%", transform: "translate(-50%,50%)", background: rc(s.risk_class), opacity: 0.85 }} />
            ))}
          </div>
        </Panel>
 
        <Panel>
          <SL>Population Served vs Weather Risk</SL>
          <div style={{ position: "relative", height: 180, marginLeft: 40, marginBottom: 20 }}>
            <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: 1, background: "#1a2a3d" }} />
            <div style={{ position: "absolute", bottom: 0, top: 0, left: 0, width: 1, background: "#1a2a3d" }} />
            <span style={{ position: "absolute", bottom: -16, left: "50%", transform: "translateX(-50%)", fontSize: 9, color: "#4a5a6e", fontFamily: mono }}>Population →</span>
            <span style={{ position: "absolute", top: "50%", left: -35, transform: "rotate(-90deg) translateX(50%)", fontSize: 9, color: "#4a5a6e", fontFamily: mono, whiteSpace: "nowrap" }}>Weather Risk →</span>
            {(() => {
              const maxPop = Math.max(...data.map(s => num(s.population_served)), 1);
              return data.map(s => {
                const popPct = Math.min(num(s.population_served) / maxPop, 1) * 100;
                const wrPct = Math.min(num(s.weather_risk_score), 1) * 100;
                return (
                  <div key={s.station_name} title={`${s.station_name} · Pop: ${Math.round(num(s.population_served)).toLocaleString()} · WRS: ${fmt(s.weather_risk_score, 2)}`} style={{ position: "absolute", left: `${popPct}%`, bottom: `${wrPct}%`, width: 10, height: 10, borderRadius: "50%", transform: "translate(-50%,50%)", background: rc(s.risk_class), opacity: 0.85 }} />
                );
              });
            })()}
            {/* Danger zone overlay — top right is highest priority */}
            <div style={{ position: "absolute", top: 0, right: 0, width: "35%", height: "35%", background: "#ff2d2d06", borderLeft: "1px dashed #ff2d2d20", borderBottom: "1px dashed #ff2d2d20", borderTopRightRadius: 4 }}>
              <span style={{ position: "absolute", top: 4, right: 6, fontSize: 7, color: "#ff2d2d40", fontFamily: mono }}>PRIORITY</span>
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
}
 
// ── WEATHER & HAZARDS ────────────────────────────────────────────────
function WeatherView({ data, allData, dates, selDate, onSelect, searchTerm }) {
  const isMobile = useIsMobile();
  const [meteoAlarmsRaw, setMeteoAlarmsRaw] = useState([]);
    useEffect(() => {
      fetch(assetUrl("data/meteoalarm.json"))
        .then(r => r.ok ? r.json() : [])
        .then(setMeteoAlarmsRaw)
        .catch(() => setMeteoAlarmsRaw([]));
    }, []);

  // Filter MeteoAlarm warnings to only those active on the selected forecast day
  const meteoAlarms = useMemo(() => {
    if (!meteoAlarmsRaw.length) return [];
    if (!selDate) return meteoAlarmsRaw;
    const dayStart = new Date(selDate + "T00:00:00");
    const dayEnd = new Date(selDate + "T23:59:59");
    return meteoAlarmsRaw.filter(w => {
      // If no timestamps at all, show on every day (safe fallback)
      if (!w.onset && !w.expires) return true;
      const onset = w.onset ? new Date(w.onset) : null;
      const expires = w.expires ? new Date(w.expires) : null;
      // Skip if onset is invalid or expires is invalid
      if (onset && isNaN(onset.getTime())) return true;
      if (expires && isNaN(expires.getTime())) return true;
      // Warning must overlap with the selected day:
      // onset <= end of day AND expires >= start of day
      if (expires && expires < dayStart) return false; // expired before this day
      if (onset && onset > dayEnd) return false;       // starts after this day
      return true;
    });
  }, [meteoAlarmsRaw, selDate]);
 
  const { hovered, hoverPos, handleHover } = useMapHover();
  const supplyWkt = useSupplyWkt(hovered);
 
  // Filter by search
  const filtered = useMemo(() => {
    if (!searchTerm) return data;
    const q = searchTerm.toLowerCase();
    return data.filter(s =>
      s.station_name?.toLowerCase().includes(q) ||
      s.installation_code?.toLowerCase().includes(q)
    );
  }, [data, searchTerm]);
 
  // Forecast data = latest date (what's shown on map)
  const vd = filtered;
 
  // Past data per station (all dates except the latest) for 30-day range bands
  const pastByStation = useMemo(() => {
    if (dates.length <= 1) return {};
    const latestDate = dates[dates.length - 1];
    const past = allData.filter(r => (r.date || r.forecast_date) !== latestDate);
    const byS = {};
    past.forEach(r => {
      const k = r.station_name;
      if (!byS[k]) byS[k] = [];
      byS[k].push(r);
    });
    return byS;
  }, [allData, dates]);
 
  // Total historical ranges across ALL data (defines the full slider length)
  const totalRanges = useMemo(() => {
    const fields = ["tg", "tx", "fg", "hu", "rain_sum"];
    const result = {};
    fields.forEach(f => {
      const vals = allData.map(r => num(r[f])).filter(v => v !== 0 || f === "tg");
      result[f] = {
        min: vals.length ? Math.floor(Math.min(...vals)) : 0,
        max: vals.length ? Math.ceil(Math.max(...vals)) : 1,
      };
    });
    // Sensible fallback floors/ceilings
    if (result.tg.min > -5) result.tg.min = Math.min(result.tg.min, 0);
    if (result.tg.max < 30) result.tg.max = 30;
    if (result.tx.max < 40) result.tx.max = 40;
    if (result.fg.max < 15) result.fg.max = 15;
    if (result.hu.min > 20) result.hu.min = 20;
    result.hu.max = 100;
    if (result.rain_sum.max < 50) result.rain_sum.max = 50;
    result.fg.min = 0;
    result.rain_sum.min = 0;
    return result;
  }, [allData]);
 
  // Active station from forecast data
  const activeStation = useMemo(() => {
    if (!hovered) return null;
    return vd.find(s => s.station_name === hovered.station_name) || hovered;
  }, [hovered, vd]);
 
  // 30-day range for the active station
  const stationPastRange = useMemo(() => {
    if (!activeStation) return null;
    const rows = pastByStation[activeStation.station_name];
    if (!rows || !rows.length) return null;
    const fields = ["tg", "tx", "fg", "hu", "rain_sum"];
    const result = {};
    fields.forEach(f => {
      const vals = rows.map(r => num(r[f])).filter(v => v !== 0 || f === "tg");
      result[f] = {
        min: vals.length ? Math.round(Math.min(...vals) * 10) / 10 : num(activeStation[f]),
        max: vals.length ? Math.round(Math.max(...vals) * 10) / 10 : num(activeStation[f]),
      };
    });
    return result;
  }, [activeStation, pastByStation]);
 
  const hazards = activeStation ? getHazards(activeStation) : [];
 
  // Helper: build slider props for a field
  const sliderProps = (field, label, unit) => {
    const forecast = Number(fmt(activeStation[field], field === "hu" ? 0 : 1));
    const pr = stationPastRange?.[field];
    return {
      label, unit,
      totalMin: totalRanges[field]?.min ?? 0,
      totalMax: totalRanges[field]?.max ?? 1,
      rangeMin: pr ? Number(fmt(pr.min, field === "hu" ? 0 : 1)) : forecast,
      rangeMax: pr ? Number(fmt(pr.max, field === "hu" ? 0 : 1)) : forecast,
      forecast,
    };
  };
 
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, height: isMobile ? "auto" : "calc(100vh - 160px)", minHeight: isMobile ? "auto" : 500 }}>
 
      {/* MeteoAlarm Warnings Banner */}
      <div style={{
        background: "#0a1018", borderRadius: 8, border: "1px solid #141e2e",
        flexShrink: 0, overflow: "hidden",
      }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 14px", borderBottom: "1px solid #141e2e" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ width: 5, height: 5, borderRadius: "50%", background: "#ff7a2d", boxShadow: "0 0 6px #ff7a2d60" }} />
            <span style={{ fontSize: 9, fontFamily: mono, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: "#6b7a8e" }}>MeteoAlarm Warnings</span>
            <span style={{ fontSize: 9, fontFamily: mono, color: "#3a4a5e" }}>· RSS Feed</span>
          </div>
          <div style={{ width: 80, height: 20, borderRadius: 3, border: "1px dashed #2a3a4d", display: "flex", alignItems: "center", justifyContent: "center" }}>
            <span style={{ fontSize: 7, color: "#3a4a5e", fontFamily: mono }}>METEOALARM</span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 0, overflowX: "auto", padding: "6px 0" }}>
          {meteoAlarms.map(w => (
            <div key={w.id} style={{
              display: "flex", alignItems: "center", gap: 10, padding: "8px 16px",
              borderRight: "1px solid #141e2e", minWidth: 220, flexShrink: 0,
            }}>
              <div style={{
                width: 10, height: 10, borderRadius: "50%", flexShrink: 0,
                background: SEVERITY_COLORS[w.severity],
                boxShadow: `0 0 8px ${SEVERITY_COLORS[w.severity]}60`,
              }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 10, fontWeight: 600, color: "#dde4ec", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{(w.title || "").replace(/\b(yellow|orange|red|extreme|severe|moderate)\b/gi, "").replace(/^\s*[-—–:]+\s*/, "").replace(/\s{2,}/g, " ").trim()}</div>
                <div style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono }}>{(() => { const r = (w.region || "").replace(/\bPortugal\b/gi, "").replace(/,\s*,/g, ",").replace(/^[,\s]+|[,\s]+$/g, "").trim(); const exp = w.expires ? (() => { try { const d = new Date(w.expires); return isNaN(d.getTime()) ? "" : d.toLocaleString("pt-PT", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return ""; } })() : ""; const parts = [r, exp ? "until " + exp : ""].filter(Boolean); return parts.join(" — "); })()}</div>
              </div>
            </div>
          ))}
          {meteoAlarms.length === 0 && (
            <div style={{ padding: "8px 16px", fontSize: 10, color: "#3a4a5e", fontFamily: mono, fontStyle: "italic" }}>
              No active warnings for mainland Portugal{selDate ? ` on ${selDate}` : ""}
            </div>
          )}
        </div>
      </div>
 
      {/* Map + Side Panel */}
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "3fr 4fr", gap: 14, flex: isMobile ? "none" : 1, minHeight: 0 }}>
        {/* Map */}
        <div style={{ position: "relative", borderRadius: 10, overflow: "hidden", border: "1px solid #141e2e", height: isMobile ? "40vh" : "100%", minHeight: isMobile ? 280 : "auto" }}>
          <style>{LEAFLET_CSS}</style>
          <MapContainer center={MAP_CENTER} zoom={MAP_ZOOM} scrollWheelZoom style={{ width: "100%", height: "100%" }}>
            <TileLayer url={TILE_URL} attribution={TILE_ATTR} />
            <StationMarkers data={vd} onSelect={onSelect} onHover={handleHover} hovered={hovered} supplyWKT={supplyWkt} />
          </MapContainer>
          {hovered && hoverPos && (
            <MapTooltip pos={hoverPos}>
              <div style={{ fontSize: 12, fontWeight: 700, color: "#e4eaf0", marginBottom: 4 }}>{hovered.station_name}</div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6, fontSize: 10, fontFamily: mono }}>
                {[["Temp", fmt(activeStation?.tg, 1) + "°C"], ["Wind", fmt(activeStation?.fg, 1) + " m/s"], ["Rain", fmt(activeStation?.rain_sum, 0) + " mm"]].map(([l, v]) => (
                  <div key={l} style={{ textAlign: "center" }}>
                    <div style={{ color: "#4a5a6e", fontSize: 8 }}>{l}</div>
                    <div style={{ color: "#dde4ec" }}>{v}</div>
                  </div>
                ))}
              </div>
            </MapTooltip>
          )}
          <MapLegend />
        </div>
 
        {/* Side panel */}
        <div style={{ display: "flex", flexDirection: "column", height: isMobile ? "auto" : "100%", maxHeight: isMobile ? "60vh" : "none", overflow: "hidden" }}>
          <Panel style={{ flex: 1, overflow: "auto", display: "flex", flexDirection: "column" }}>
            {activeStation ? (
              <>
                {/* Station name — compact with risk badge on the right */}
                <div style={{ marginBottom: 10, paddingBottom: 10, borderBottom: "1px solid #141e2e" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", marginBottom: 4 }}>Selected Station</div>
                      <div style={{ fontSize: 16, fontWeight: 800, color: "#e4eaf0", lineHeight: 1.25, letterSpacing: -0.2 }}>{activeStation.station_name}</div>
                      {activeStation.installation_code && (
                        <div style={{ fontSize: 10, color: "#4a5a6e", fontFamily: mono, marginTop: 3 }}>
                          {activeStation.installation_code} · {activeStation.type_of_installation || "—"}
                        </div>
                      )}
                    </div>
                    <RiskBadge riskClass={activeStation.risk_class} />
                  </div>
                </div>
 
                {/* Weather section: Large icon + integrated range sliders */}
                <div style={{ marginBottom: 8 }}>
                  <SL>Weather Forecast — {getDate(activeStation)}</SL>
                  {/* Slider legend */}
                  <div style={{ display: "flex", gap: 14, alignItems: "center", padding: "5px 10px", background: "#070d1540", borderRadius: 5, border: "1px solid #141e2e", marginBottom: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <div style={{ width: 8, height: 8, borderRadius: "50%", background: "#5eaaff", border: "2px solid #5eaaff", boxShadow: "0 0 4px #5eaaff60" }} />
                      <span style={{ fontSize: 8, color: "#6b7a8e", fontFamily: mono }}>Forecast value</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <div style={{ width: 20, height: 6, borderRadius: 2, background: "#5eaaff20", border: "1px solid #5eaaff30" }} />
                      <span style={{ fontSize: 8, color: "#6b7a8e", fontFamily: mono }}>30-day range</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <div style={{ width: 8, height: 8, borderRadius: "50%", background: "#ff2d2d", border: "2px solid #ff2d2d" }} />
                      <span style={{ fontSize: 8, color: "#6b7a8e", fontFamily: mono }}>Outside 30d range</span>
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 16, marginBottom: 16 }}>
                  {/* Large weather icon */}
                  <div style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    minWidth: 90, padding: "8px 0",
                    background: "radial-gradient(circle at center, #141e2e40, transparent 70%)",
                    borderRadius: 10,
                  }}>
                    <WeatherIcon station={activeStation} size={80} />
                  </div>
 
                  {/* Integrated range sliders */}
                  <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 2 }}>
                    <WeatherRangeSlider {...sliderProps("tg", "Avg Temp", "°C")} />
                    <WeatherRangeSlider {...sliderProps("tx", "Max Temp", "°C")} />
                    <WeatherRangeSlider {...sliderProps("fg", "Wind Gust", " m/s")} />
                    <WeatherRangeSlider {...sliderProps("rain_sum", "Rain", " mm")} />
                    <WeatherRangeSlider {...sliderProps("hu", "Humidity", "%")} />
                  </div>
                </div>
 
                {/* Hazard sliders */}
                <div style={{ borderTop: "1px solid #141e2e", paddingTop: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                    <SL style={{ marginBottom: 0 }}>Natural Hazard Exposure</SL>
                    <span style={{ fontSize: 10, fontFamily: mono, color: "#6b7a8e" }}>Total: {fmt(totalHazard(activeStation), 1)}</span>
                  </div>
                  <div style={{ fontSize: 7, color: "#3a4a5e", fontFamily: mono, marginBottom: 6 }}>Hover bar to reveal value</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                    {hazards.map(h => <HazardSlider key={h.name} {...h} />)}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, paddingLeft: 116 }}>
                    {[{ l: "0", p: "0%" }, { l: "0.33", p: "33%" }, { l: "0.67", p: "67%" }, { l: "1.0", p: "100%" }].map(t => (
                      <span key={t.l} style={{ fontSize: 7, color: "#3a4a5e", fontFamily: mono }}>{t.l}</span>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", flex: 1, color: "#3a4a5e", fontSize: 12, textAlign: "center", padding: 20 }}>
                <div>
                  <div style={{ fontSize: 28, marginBottom: 8 }}>◎</div>
                  <div>Hover a station on the map</div>
                </div>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
 
// ── METHODOLOGY ──────────────────────────────────────────────────────
function MethodologyView() {
  const sections = [
    {
      icon: "◈",
      title: "Overview",
      color: "#5eaaff",
      content: `Grid Sentinel PT is a short-term risk forecasting system for the Portuguese substation grid. It integrates meteorological forecasts, static infrastructure data, and machine learning to produce daily disturbance-probability estimates for each substation of the medium and high voltage E-REDES grid. The platform is designed to support grid operators and emergency response planning during adverse weather events.
      This project and the accompanying dashboard were developed as part of a master thesis at Catolica Lisbon School of Business and Economics.`
    },
    {
      icon: "📡",
      title: "Data Sources",
      color: "#ffc42d",
      items: [
        { name: "E-REDES Infrastructure", desc: "Substation locations, installation codes, type classifications, supply area geometries, and grid topology for the Portuguese electrical distribution network" },
        { name: "OpenMeteo", desc: "Daily Live Weather Forecast for ~1734 weather stations across the Portuguese Mainland, identical to the historical climate variables" },
        { name: "Copernicus", desc: "ERA5 Reanalysis -  Historical daily climate variables (temperature, humidity, precipitation, wind) at the station level, sourced from ECMWF ERA5 via Copernicus CDS" },
        { name: "ThinkHazard! ", desc: "Natural hazard risks such as flood risk, wildifire risk for >300 communes." },
        { name: "INE ", desc: "Population density, enterprise footprints across > 3,000 parishes" },
        { name: "OSM", desc: "Points of interest location (hospitals, schools, critical facilities) within each substation supply area" },
        { name: "Google Places API", desc: "Substation elvation" },
      ],
    },
    {
    icon: "⚙️",
    title: "Feature Engineering",
    color: "#c084fc",
    items: [
      { name: "Overview", desc: "114 candidate features engineered from 9 datasets across 7 sources. After multicollinearity reduction (VIF > 10 or pairwise correlation > 0.85 removed), 26 features across 7 categories are retained for the final model." },
      { name: "Raw Weather", desc: "Daily observations from the E-OBS gridded dataset (0.1° resolution, ≈9 km): wind speed, precipitation, mean/min/max temperature, relative humidity, and shortwave radiation. Substation-level values are interpolated from the 5 nearest grid points using Inverse Distance Weighting (IDW, power p=2)." },
      { name: "Temporal Rolling Features", desc: "Rolling aggregates over 3-day, 7-day, and 14-day lookback windows capture cumulative atmospheric stress preceding an event: cumulative precipitation, maximum wind speed, consecutive rain days, and consecutive heavy rain days. Disturbed installations show nearly double the consecutive rain days of undisturbed ones (4.54 vs 2.46)." },
      { name: "Extreme Weather Indicators", desc: "Each weather variable is normalised using a station- and season-specific z-score, ensuring a cold spell in the south and north receive equivalent scores relative to their local climate. Binary flags are activated when the z-score exceeds a seasonally calibrated threshold. Heavy rain (rr > 20 mm) is the strongest binary predictor, active on 46.6% of disturbed vs 17.7% of undisturbed days." },
      { name: "Compound & Hazard Features", desc: "Interaction terms combine dynamic weather with static hazard exposure from 9 ThinkHazard! dimensions (river flood, urban flood, coastal flood, landslide, wildfire, extreme heat, and others). Examples: rain_flood_risk multiplies daily precipitation by flood exposure score; fire_weather flags days where temperature exceeds 30°C, humidity falls below 30%, and wildfire exposure is elevated." },
      { name: "Spatial & Infrastructure Features", desc: "Static per-substation features include elevation (4 categories), distance to coast, distance to nearest substation, substation density within 5 km, and coastal binary flag. Voltage interaction terms isolate structural vulnerability: isolated_15kv (the top-ranked feature by permutation importance), rural_15kv_exposure, and isolated_15kv_distance." },
      { name: "Temporal Encoding", desc: "Cyclical sine/cosine encodings of month and ISO week preserve the circular nature of seasonality without ordinal bias. An autumn binary flag is included separately given the pronounced October–February disturbance concentration aligned with the Atlantic storm season." },
    ],
  },
    {
      icon: "🤖",
      title: "Risk Model",
      color: "#ff7a2d",
      items: [
        { name: "Algorithm", desc: "Gradient Boosting classifier (scikit-learn), selected after benchmarking against Random Forest, XGBoost, and LightGBM on identical train/validation/test splits. GB delivered the strongest baseline accuracy and F2-score; hyperparameters were optimised via RandomizedSearchCV with 500 iterations and 5-fold stratified cross-validation, using F2-score as the optimisation metric." },
        { name: "Probability Calibration", desc: "Raw model scores are post-processed with isotonic regression calibration (CalibratedClassifierCV, cv=5), reducing expected calibration error by 30% relative to the uncalibrated model. Calibrated probabilities are used for all threshold decisions and dashboard outputs." },
        { name: "Decision Threshold", desc: "Operating threshold set at t = 0.40, selected as the best trade-off between false negatives (missed disturbances) and false positives (unnecessary alerts). At this threshold: 82.0% precision, 70.9% recall, 11.3% false alarm rate. The F2-score is used as the primary metric throughout, penalising missed disturbances roughly twice as heavily as false alarms." },
        { name: "Static Risk Thresholds", desc: "Risk classes are derived from ROC analysis on the held-out test set: Low (< 0.15), Medium (0.15–0.30), Elevated (0.30–0.70), High (≥ 0.70). The top tercile of stations by predicted probability captures 70.9% of all actual disturbances, yielding a cumulative lift of ≈ 2.0." },
        { name: "Dynamic Calm-Weather Adjustment", desc: "Because the model was trained on extreme-weather event days, baseline probabilities can reach 0.15–0.40 even under calm conditions, driven by rolling features such as 7-day cumulative precipitation. If the 90th-percentile network-wide probability falls below 0.15, all thresholds are scaled up by a factor of 1.5 (adjusted boundaries: 0.225 / 0.45 / 0.99), suppressing noise on routine days while preserving full sensitivity during genuine events." },
        { name: "Sampling Strategy", desc: "Three-type sampling provides dual learning signals: Type A (disturbed stations on event dates, label=1) vs. Type B (same disturbed stations on calm dates, label=0) teaches weather thresholds; Type A vs. Type C (non-disturbed stations on the same event dates, label=0) teaches installation vulnerability. This prevents the model from treating station identity as a sufficient predictor." },
      ],
    },
    {
      icon: "⬡",
      title: "Criticality Index",
      color: "#3ddc84",
      items: [
        { name: "Purpose", desc: "A composite score in [0, 1] ranking each substation by its socio-economic consequence in case of disturbance, independent of weather conditions. Metropolitan substations (Greater Lisbon, Porto) dominate the upper range, with top-ranked installations scoring above 0.90." },
        { name: "Population (POP) — weight 0.4", desc: "Resident population allocated to each substation via a line-length-proportional mechanism across all 2,882 mainland parishes. Allocated population ranges from 675 to 110,577 residents (median 21,465). Log-transformed before normalisation to compress right skew." },
        { name: "Critical Infrastructure (POI) — weight 0.4", desc: "Tier-weighted count of critical facilities from OpenStreetMap within each substation's supply area. Tier 1 (hospitals, emergency services, utilities): weight 10 — Tier 2 (schools, pharmacies, government offices): weight 5 — Tier 3 (railway stations, airports): weight 3 — Tier 4 (fuel stations): weight 1." },
        { name: "Enterprise Activity (ENT) — weight 0.2", desc: "Sector-weighted enterprise count per supply area. High electricity-dependency sectors (health, energy, water & waste): weight 3 — Moderate dependency (manufacturing, transport, ICT): weight 2 — Remaining sectors: weight 1. Receives the lowest pillar weight as economic activity is spatially more diffuse and less uniquely attributable to a single substation." },
        { name: "Allocation Method", desc: "Socio-economic data is available at parish level, while substation impact is line-defined. Each supply-line network is intersected with all 2,882 parish polygons, and each substation receives a share of a parish's population and enterprises proportional to its line length within that parish. Full coverage is achieved across all parishes with zero population leakage." },
        // { name: "Usage", desc: "The CI is used for prioritisation and visualisation only — it does not influence risk classification thresholds. Substations with CI above 0.70 are rendered with a larger map marker regardless of weather conditions. High-risk stations with a high CI are surfaced as priority alerts in Grid Sentinel PT." },
      ],
    },
    {
      icon: "📊",
      title: "Validation & Performance",
      color: "#ff2d2d",
      items: [
        { name: "Dataset", desc: "397 primary substations (HV/MV interface) on the Portuguese mainland, spanning 2015–2024. Three-type sampling strategy yields 4,699 training, 977 validation, and 694 test samples across 29 extreme weather event dates. Installation-level split ensures the model is evaluated on entirely unseen substations." },
        { name: "AUC-ROC", desc: "0.866 on the held-out test set (61 unseen installations), nearly doubling the random baseline average precision of 0.419." },
        { name: "Precision & Recall", desc: "82.0% precision and 70.9% recall at the selected operating threshold (t = 0.40), with a false alarm rate of 11.3%. The top tercile of stations by predicted probability captures 70.9% of all actual disturbances (cumulative lift ≈ 2.0)." },
        { name: "Overall Accuracy", desc: "81.3% on the held-out test set (560/689 correct predictions), with an F1-score of 76.1%. The F2-score is prioritised during training to penalise missed disturbances more heavily than false alarms." },
        { name: "Known Limitations", desc: "Systematic blind spot for isolated 15 kV substations disturbed by moderate but persistent rainfall rather than peak intensity events — all 84 missed disturbances fall into this category. E-OBS reanalysis has reduced coverage in coastal areas. OSM-based critical infrastructure data has varying regional completeness." },
      ],
      },
    {
      icon: "📋",
      title: "References & Acknowledgements",
      color: "#6b7a8e",
      content: `This dashboard was developed as part of a master thesis at Catolica Lisbon School of Business and Economics. Data usage is subject to the respective data provider terms. Model outputs are for research and planning support purposes only and should not replace operational engineering judgment. Contact: s-tbajramaj@ucp.pt.`,
    },
  ];
 
  return (
    <div style={{ maxWidth: 860, margin: "0 auto", paddingBottom: 32 }}>
      {/* Hero */}
      <div style={{ background: "linear-gradient(135deg, #0a1018 0%, #0f1d2e 100%)", borderRadius: 12, padding: "28px 32px", marginBottom: 20, border: "1px solid #1a2a3d", position: "relative", overflow: "hidden" }}>
        <div style={{ position: "absolute", top: -20, right: -20, width: 200, height: 200, borderRadius: "50%", background: "radial-gradient(circle, #5eaaff08 0%, transparent 70%)", pointerEvents: "none" }} />
        <div style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono, fontWeight: 700, letterSpacing: 2, textTransform: "uppercase", marginBottom: 10 }}>Methodology</div>
        <h1 style={{ margin: 0, fontSize: 26, fontWeight: 800, color: "#e4eaf0", letterSpacing: -0.5, marginBottom: 10 }}>Grid Sentinel PT</h1>
        <p style={{ margin: 0, fontSize: 13, color: "#6b7a8e", lineHeight: 1.7 }}>
          Substation disturbance risk forecasting for the Portuguese electrical distribution grid.
          This page summarises the data sources, feature engineering, modelling approach, and validation results underpinning the dashboard.
        </p>
        <div style={{ marginTop: 16, display: "flex", gap: 10, flexWrap: "wrap" }}>
          {[[">100 features", "#5eaaff"], ["9 hazard types", "#ffc42d"], ["Daily forecasts", "#3ddc84"], ["GB ensemble", "#c084fc"]].map(([l, c]) => (
            <span key={l} style={{ fontSize: 10, fontFamily: mono, color: c, background: c + "15", border: `1px solid ${c}30`, padding: "3px 10px", borderRadius: 4 }}>{l}</span>
          ))}
        </div>
      </div>
 
      {/* Sections */}
      {sections.map((sec, i) => (
        <div key={i} style={{ background: "#0a1018", borderRadius: 10, padding: "22px 26px", marginBottom: 14, border: "1px solid #141e2e", borderLeft: `3px solid ${sec.color}` }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
            <span style={{ fontSize: 18 }}>{sec.icon}</span>
            <span style={{ fontSize: 14, fontWeight: 800, color: "#e4eaf0", letterSpacing: -0.2 }}>{sec.title}</span>
          </div>
          {sec.content && (
            <p style={{ margin: 0, fontSize: 12.5, color: "#8a96a8", lineHeight: 1.8 }}>
              {sec.content}
            </p>
          )}
          {sec.items && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {sec.items.map((item, j) => (
                <div key={j} style={{ display: "flex", gap: 14, padding: "10px 14px", background: "#070d15", borderRadius: 6, border: "1px solid #141e2e" }}>
                  <div style={{ flexShrink: 0, width: 4, borderRadius: 2, background: sec.color + "60", alignSelf: "stretch" }} />
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 700, color: "#c0c8d4", marginBottom: 3, fontFamily: mono }}>{item.name}</div>
                    <div style={{ fontSize: 12, color: "#6b7a8e", lineHeight: 1.6 }}>{item.desc}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
 
      {/* Footer note */}
      <div style={{ textAlign: "center", fontSize: 10, color: "#3a4a5e", fontFamily: mono, padding: "12px 0" }}>
        ⚠ This dashboard is for research purposes only. Outputs should not replace operational engineering decisions.
      </div>
    </div>
  );
}
 
// ═══════════════════════════════════════════════════════════════
// SHARED CSV PARSER
// ═══════════════════════════════════════════════════════════════
function parseCSV(text) {
  // Proper CSV parser: handles quoted fields containing commas, newlines, escaped quotes
  const rows = [];
  let i = 0;
  const len = text.length;

  function parseField() {
    if (i >= len) return "";
    if (text[i] === '"') {
      i++;
      let val = "";
      while (i < len) {
        if (text[i] === '"') {
          if (i + 1 < len && text[i + 1] === '"') { val += '"'; i += 2; }
          else { i++; break; }
        } else { val += text[i]; i++; }
      }
      return val;
    }
    let val = "";
    while (i < len && text[i] !== ',' && text[i] !== '\n' && text[i] !== '\r') { val += text[i]; i++; }
    return val.trim();
  }

  function parseLine() {
    const fields = [];
    while (i < len) {
      fields.push(parseField());
      if (i >= len || text[i] === '\n' || text[i] === '\r') {
        if (i < len && text[i] === '\r') i++;
        if (i < len && text[i] === '\n') i++;
        break;
      }
      if (text[i] === ',') i++;
    }
    return fields;
  }

  if (text.charCodeAt(0) === 0xFEFF) i = 1; // skip BOM
  const headers = parseLine().map(h => h.trim());
  if (headers.length === 0) return [];

  while (i < len) {
    if (text[i] === '\n' || text[i] === '\r') { i++; continue; }
    const values = parseLine();
    if (values.length === 0 || (values.length === 1 && values[0] === "")) continue;
    const obj = {};
    headers.forEach((k, idx) => {
      const x = values[idx] ?? "";
      const n = Number(x);
      obj[k] = isNaN(n) || x === "" ? x : n;
    });
    rows.push(obj);
  }
  return rows;
}
 
// ═══════════════════════════════════════════════════════════════
// FORECAST TIMELINE SCRUBBER
// ═══════════════════════════════════════════════════════════════
function ForecastTimeline({ dates, selected, onSelect, isMobile, mode }) {
  if (!dates || dates.length === 0) return null;

  const today = new Date().toISOString().slice(0, 10);

  // Classify each date
  const items = dates.map(d => {
    const isPast = d < today;
    const isToday = d === today;
    const isFuture = d > today;
    return { date: d, isPast, isToday, isFuture };
  });

  const selectedIdx = dates.indexOf(selected);

  // Format date label: "Mon 07" style
  const fmtLabel = (d) => {
    try {
      const dt = new Date(d + "T00:00:00");
      const day = dt.toLocaleDateString("en-US", { weekday: "short" });
      const num = dt.getDate();
      return { day, num: String(num).padStart(2, "0") };
    } catch { return { day: "—", num: d.slice(-2) }; }
  };

  // Find the index of the first future/today date for the divider
  const todayIdx = items.findIndex(it => it.isToday || it.isFuture);

  return (
    <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 4 : 8, minWidth: 0, flex: 1 }}>
      {!isMobile && (
        <span style={{ fontSize: 8, color: "#4a5a6e", fontFamily: mono, textTransform: "uppercase", letterSpacing: 1, flexShrink: 0, marginRight: 4 }}>
          Timeline
        </span>
      )}

      <div style={{
        display: "flex",
        alignItems: "stretch",
        flex: 1,
        minWidth: 0,
        background: "#070d15",
        borderRadius: 8,
        border: "1px solid #141e2e",
        padding: isMobile ? "2px 2px" : "3px 6px",
        gap: 0,
        position: "relative",
        overflow: "hidden",
      }}>
        {items.map((it, i) => {
          const { day, num } = fmtLabel(it.date);
          const isActive = it.date === selected;
          const showDivider = todayIdx > 0 && i === todayIdx;

          // Colors
          let tickColor = "#3a4a5e";     // past default
          let labelColor = "#3a4a5e";
          let bgColor = "transparent";

          const stormAccent = "#ff7a2d";
          const liveAccent  = "#5eaaff";
          const accent = mode === "storm" ? stormAccent : liveAccent;

          if (it.isToday) {
            tickColor = mode === "storm" ? stormAccent : "#3ddc84";
            labelColor = mode === "storm" ? stormAccent : "#3ddc84";
          } else if (it.isFuture) {
            tickColor = accent;
            labelColor = mode === "storm" ? stormAccent : "#5a7a9e";
          }

          if (isActive) {
            bgColor = it.isPast
              ? "rgba(122, 146, 176, 0.12)"
              : it.isToday
                ? "rgba(61, 220, 132, 0.12)"
                : mode === "storm" ? "rgba(255, 122, 45, 0.15)" : "rgba(94, 170, 255, 0.15)";
            labelColor = it.isPast ? "#7a92b0" : it.isToday ? (mode === "storm" ? "#ff7a2d" : "#3ddc84") : (mode === "storm" ? "#ff7a2d" : "#5eaaff");
          }

          return (
            <div key={it.date} style={{ display: "flex", alignItems: "stretch", flex: 1, minWidth: 0 }}>
              {/* "TODAY" divider line */}
              {showDivider && (
                <div style={{
                  width: 1,
                  alignSelf: "stretch",
                  background: "linear-gradient(180deg, transparent, #3ddc84, transparent)",
                  flexShrink: 0,
                  margin: "0 2px",
                  position: "relative",
                }}>
                  <span style={{
                    position: "absolute",
                    top: -10,
                    left: "50%",
                    transform: "translateX(-50%)",
                    fontSize: 6,
                    fontFamily: mono,
                    color: "#3ddc84",
                    letterSpacing: 0.8,
                    whiteSpace: "nowrap",
                    textTransform: "uppercase",
                    fontWeight: 700,
                  }}>now</span>
                </div>
              )}

              <button
                onClick={() => onSelect(it.date)}
                title={it.date}
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 1,
                  padding: isMobile ? "2px 1px 2px" : "3px 2px 3px",
                  background: bgColor,
                  border: "none",
                  borderRadius: 5,
                  cursor: "pointer",
                  position: "relative",
                  transition: "background 0.2s",
                }}
              >
                {/* Weekday */}
                <span style={{
                  fontSize: isMobile ? 7 : 8,
                  fontFamily: mono,
                  fontWeight: 500,
                  color: isActive ? labelColor : (it.isPast ? "#2a3545" : "#3a4a5e"),
                  letterSpacing: 0.3,
                  lineHeight: 1,
                  textTransform: "uppercase",
                }}>
                  {isMobile ? day.charAt(0) : day}
                </span>

                {/* Day number */}
                <span style={{
                  fontSize: isMobile ? 11 : 13,
                  fontFamily: mono,
                  fontWeight: isActive ? 800 : 600,
                  color: isActive ? labelColor : (it.isPast ? "#2e3e50" : tickColor),
                  lineHeight: 1.1,
                }}>
                  {num}
                </span>

                {/* Dot indicator for today */}
                {it.isToday && (
                  <div style={{
                    width: 4,
                    height: 4,
                    borderRadius: "50%",
                    background: "#3ddc84",
                    boxShadow: "0 0 6px #3ddc8470",
                    marginTop: 1,
                  }} />
                )}

                {/* Selection underline */}
                {isActive && (
                  <div style={{
                    position: "absolute",
                    bottom: 1,
                    left: "20%",
                    right: "20%",
                    height: 2,
                    borderRadius: 1,
                    background: labelColor,
                    boxShadow: `0 0 8px ${labelColor}60`,
                  }} />
                )}

                {/* Past/Future zone indicator bar (bottom edge) */}
                <div style={{
                  position: "absolute",
                  bottom: 0,
                  left: 0,
                  right: 0,
                  height: 1,
                  background: it.isPast
                    ? "rgba(122, 146, 176, 0.15)"
                    : it.isToday
                      ? "rgba(61, 220, 132, 0.3)"
                      : "rgba(94, 170, 255, 0.15)",
                }} />
              </button>
            </div>
          );
        })}
      </div>

      {/* Legend */}
      {!isMobile && (
        <div style={{ display: "flex", flexDirection: "column", gap: 2, flexShrink: 0, marginLeft: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <div style={{ width: 6, height: 2, borderRadius: 1, background: "#7a92b0" }} />
            <span style={{ fontSize: 7, fontFamily: mono, color: "#4a5a6e", letterSpacing: 0.3 }}>PAST</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <div style={{ width: 6, height: 2, borderRadius: 1, background: "#5eaaff" }} />
            <span style={{ fontSize: 7, fontFamily: mono, color: "#4a5a6e", letterSpacing: 0.3 }}>FORECAST</span>
          </div>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// ROOT APP
// ═══════════════════════════════════════════════════════════════
const TABS = [
  { id: "map", label: "Risk Map", icon: "◉" },
  { id: "analytics", label: "Analytics", icon: "◫" },
  { id: "weather", label: "Weather & Hazards", icon: "⚡" },
  { id: "methodology", label: "Methodology", icon: "◧" },
];
 
export default function App() {
  const [tab, setTab] = useState("map");
  const [allData, setAllData] = useState([]);
  const [dates, setDates] = useState([]);
  const [selDate, setSelDate] = useState(null);
  const [selected, setSelected] = useState(null);
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("loading");
  const [time, setTime] = useState(new Date());
  const [historyData, setHistoryData] = useState([]);
  // ── Storm demo mode ──────────────────────────────────────
  const [mode,           setMode]           = useState("live"); // "live" | "storm"
  const [stormAllData,   setStormAllData]   = useState([]);
  const [stormDates,     setStormDates]     = useState([]);
  const [stormAvailable, setStormAvailable] = useState(false);;
  const [modelRunTs, setModelRunTs] = useState(null);
  const isMobile = useIsMobile();
 
  // Load historical disturbance dataset from public/history.csv
  useEffect(() => {
    (async () => {
      try {
        const r = await fetch(assetUrl("history.csv"));
        if (!r.ok) { console.warn("history.csv not found:", r.status); return; }
        const parsed = parseCSV(await r.text());
        console.log(`history.csv loaded: ${parsed.length} rows` + (parsed.length > 0 ? `, columns: ${Object.keys(parsed[0]).join(", ")}` : ""));
        setHistoryData(parsed);
      } catch (e) { console.error("history.csv load error:", e); }
    })();
  }, []);

  // Load static storm data from public/data/storm/
  useEffect(() => {
    (async () => {
      try {
        const m = await fetch(assetUrl("data/storm/manifest.json"));
        if (!m.ok) { console.log("Storm manifest not found:", m.status); return; }
        const manifest = await m.json();
        console.log("Storm manifest loaded:", manifest);

        // static.json is optional — storm files already contain merged metadata
        let sm = {};
        try {
          const st = await (await fetch(assetUrl("data/static.json"))).json();
          st.forEach(s => { sm[s.station_name] = s; });
        } catch (e) { console.warn("data/static.json not available, using storm data as-is"); }

        const all = [];
        for (const d of manifest.dates) {
          try {
            const dr = await (await fetch(assetUrl(`data/storm/${d}.json`))).json();
            dr.forEach(r => {
              all.push({ ...sm[r.station_name], ...r, date: r.forecast_date || r.date || d });
            });
            console.log(`Storm ${d}: ${dr.length} stations loaded`);
          } catch (e) { console.warn(`Storm date ${d} missing`, e); }
        }
        console.log(`Storm total: ${all.length} rows, setting stormAvailable=${all.length > 0}`);
        setStormAllData(all);
        setStormDates(manifest.dates);
        setStormAvailable(all.length > 0);
      } catch (e) { console.error("Storm load failed:", e); }
    })();
  }, []); 
  useEffect(() => {
    (async () => {
      
      // Try split format first
      try {
        const m = await fetch(assetUrl("data/manifest.json"));
        if (m.ok) {
          const manifest = await m.json();
          const st = await (await fetch(assetUrl("data/static.json"))).json();
          const sm = {};
          st.forEach(s => { sm[s.station_name] = s; });
          const all = [];
          for (const d of manifest.dates) {
            const dr = await (await fetch(assetUrl(`data/${d}.json`))).json();
            dr.forEach(r => { all.push({ ...sm[r.station_name], ...r, date: r.forecast_date || r.date || d }); });
          }
          setAllData(all);
          setDates(manifest.dates);
          setSelDate(manifest.dates[manifest.dates.length - 1]);
          if (manifest.model_run) setModelRunTs(manifest.model_run);
          setSource("split");
          return;
        }
      } catch (e) {}
      // Fall back to combined file
      try {
        const r = await fetch("/substations.json");
        if (!r.ok) throw 0;
        const j = await r.json();
        j.forEach(r => { if (!r.date && r.forecast_date) r.date = r.forecast_date; });
        setAllData(j);
        const ds = [...new Set(j.map(r => r.date))].filter(Boolean).sort();
        setDates(ds);
        setSelDate(ds.length > 0 ? ds[ds.length - 1] : null);
        setSource("json");
      } catch (e) { setSource("empty"); }
    })();
  }, []);
 
  useEffect(() => { const iv = setInterval(() => setTime(new Date()), 1000); return () => clearInterval(iv); }, []);
 
  const data = useMemo(() => {
    const src = mode === "storm" ? stormAllData : allData;
    if (!selDate || !src.length) {
    const byS = {};
    src.forEach(r => { const k = r.station_name; if (!byS[k] || (r.date > (byS[k].date || ""))) byS[k] = r; });
    return Object.values(byS);
    }
    const f = src.filter(r => r.date === selDate);
    if (f.length > 0) return f;
    const byS = {};
    src.forEach(r => { const k = r.station_name; if (!byS[k] || r.date > byS[k].date) byS[k] = r; });
    return Object.values(byS);
    }, [allData, stormAllData, selDate, mode]);

 
  const handleSelect = useCallback(s => setSelected(s), []);
  const handleClose = useCallback(() => setSelected(null), []);
 
  const handleModeSwitch = useCallback((newMode) => {
    setMode(newMode);
    if (newMode === "storm") {
    setSelDate(stormDates.length ? stormDates[stormDates.length - 1] : null);
    } else {
    setSelDate(dates.length ? dates[dates.length - 1] : null);
    }
    }, [stormDates, dates]);
    // Live: last 5 past days + up to 3 future days  |  Storm: all 4 Jan 28-31 dates
    const visibleDates = useMemo(() => {
    if (mode === "storm") return stormDates;
    const pastCutoff   = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    const futureCutoff = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    return dates.filter(d => d >= pastCutoff && d <= futureCutoff);
    }, [mode, dates, stormDates]);
  const hiN = data.filter(s => s.risk_class?.toLowerCase() === "high").length;
  const elN = data.filter(s => s.risk_class?.toLowerCase() === "elevated").length;
  const modelRun = modelRunTs || (dates.length > 0 ? dates[dates.length - 1] : "—");
 
  if (source === "loading") return (
    <div style={{ width: "100%", height: "100vh", background: "#070d15", display: "flex", alignItems: "center", justifyContent: "center", color: "#4a5a6e", fontFamily: mono }}>
      Loading…
    </div>
  );
 
  return (
    <div style={{ width: "100%", minHeight: "100vh", background: "#070d15", color: "#dde4ec", fontFamily: "'Inter','Segoe UI',sans-serif", display: "flex", flexDirection: "column" }}>
      <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700&family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
 
      {/* Header */}
      <header data-tour="header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: isMobile ? "8px 12px" : "10px 20px", borderBottom: "1px solid #141e2e", background: "#0a1018", flexShrink: 0, flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 8 : 14 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ width: 7, height: 7, borderRadius: "50%", background: "#3ddc84", boxShadow: "0 0 8px #3ddc8470" }} />
            <span style={{ fontWeight: 800, fontSize: isMobile ? 14 : 17, color: "#e4eaf0" }}>GRID</span>
            <span style={{ fontWeight: 400, fontSize: isMobile ? 14 : 17, color: "#4a5a6e" }}>SENTINEL</span>
          </div>
          {!isMobile && (
            <span style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono, background: "#0a1018", padding: "2px 8px", borderRadius: 3, border: "1px solid #1a2a3d" }}>
              Last Model Run: {modelRun}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 6 : 10, flexWrap: "nowrap", flex: 1, minWidth: 0 }}>
          {stormAvailable && (
            <div data-tour="storm-toggle" style={{
                display: "flex", background: "#0d1520",
                border: "1px solid #1a2a3d", borderRadius: 6,
                overflow: "hidden", flexShrink: 0,
              }}>
              <button
                onClick={() => handleModeSwitch("live")}
                style={{
                  padding: isMobile ? "3px 8px" : "4px 12px", fontSize: 9, fontFamily: mono, fontWeight: 700,
                  cursor: "pointer", border: "none", borderRight: "1px solid #1a2a3d",
                  background: mode === "live" ? "#5eaaff18" : "transparent",
                  color:      mode === "live" ? "#5eaaff"   : "#4a5a6e",
                  transition: "background 0.15s, color 0.15s", whiteSpace: "nowrap",
                }}
              >📡 {!isMobile && "LIVE"}</button>
              <button
                onClick={() => handleModeSwitch("storm")}
                style={{
                  padding: isMobile ? "3px 8px" : "4px 12px", fontSize: 9, fontFamily: mono, fontWeight: 700,
                  cursor: "pointer", border: "none",
                  background: mode === "storm" ? "#ff7a2d18" : "transparent",
                  color:      mode === "storm" ? "#ff7a2d"   : "#4a5a6e",
                  transition: "background 0.15s, color 0.15s", whiteSpace: "nowrap",
                }}
              >⛈ {!isMobile && "STORM KIRSTIN"}</button>
            </div>
          )}
          <ForecastTimeline dates={visibleDates} selected={selDate} onSelect={setSelDate} isMobile={isMobile} mode={mode} />
          <div style={{ padding: "3px 10px", borderRadius: 5, background: (hiN > 0 || elN > 0) ? "#ff2d2d10" : "#141e2e", border: (hiN > 0 || elN > 0) ? "1px solid #ff2d2d25" : "1px solid #1a2a3d", fontSize: isMobile ? 9 : 10, fontFamily: mono, color: (hiN > 0 || elN > 0) ? "#ff6b6b" : "#3a4a5e", whiteSpace: "nowrap", flexShrink: 0, minWidth: isMobile ? "auto" : 160, textAlign: "center" }}>
            ◈ {hiN} HIGH · {elN} ELEVATED
          </div>
          {!isMobile && <span style={{ fontSize: 10, color: "#4a5a6e", fontFamily: mono, flexShrink: 0 }}>{time.toLocaleTimeString("pt-PT")}</span>}
        </div>
      </header>

      
 
      {/* Nav */}
      <nav style={{ display: "flex", flexDirection: isMobile ? "column" : "row", gap: 0, padding: isMobile ? "0" : "0 20px", borderBottom: "1px solid #141e2e", background: "#0a1018", flexShrink: 0 }}>
        <div style={{ display: "flex", gap: 0, overflowX: "auto", padding: isMobile ? "0 8px" : 0, alignItems: "center", flex: isMobile ? "none" : 1 }}>
          {TABS.map(t => (
            <button key={t.id} data-tour={`nav-${t.id}`} onClick={() => setTab(t.id)} style={{ padding: isMobile ? "8px 12px" : "10px 18px", background: "none", border: "none", borderBottom: tab === t.id ? "2px solid #5eaaff" : "2px solid transparent", color: tab === t.id ? "#e4eaf0" : "#4a5a6e", fontSize: isMobile ? 10 : 11, fontWeight: 600, cursor: "pointer", display: "flex", alignItems: "center", gap: 7, whiteSpace: "nowrap", flexShrink: 0 }}>
              <span style={{ fontSize: 13 }}>{t.icon}</span>{isMobile ? t.label.split(" ")[0] : t.label}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: isMobile ? "6px 8px" : 0, borderTop: isMobile ? "1px solid #141e2e" : "none", marginLeft: isMobile ? 0 : "auto" }}>
          <div data-tour="search-bar" style={{ position: "relative", flex: isMobile ? 1 : "none" }}>
            <input type="text" placeholder="Search substation…" value={search} onChange={e => setSearch(e.target.value)} style={{ background: "#0a1018", border: "1px solid #1a2a3d", borderRadius: 6, padding: "6px 12px 6px 30px", color: "#dde4ec", fontSize: 11, fontFamily: mono, width: isMobile ? "100%" : 200, outline: "none" }} />
            <span style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", fontSize: 12, color: "#4a5a6e" }}>🔍</span>
          </div>
          
        </div>
      </nav>
 
      {/* Main content */}
      <main style={{ flex: 1, padding: tab === "methodology" ? (isMobile ? "12px 10px" : "20px 24px") : (isMobile ? 8 : 16), overflow: tab === "methodology" ? "auto" : "visible" }}>
        {tab === "methodology" ? (
          <MethodologyView />
        ) : data.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: 400, gap: 16, color: "#4a5a6e" }}>
            <div style={{ fontSize: 48 }}>📂</div>
            <div>No data — add substations.json to public/</div>
          </div>
        ) : (
          <>
            {tab === "map" && <RiskMapView data={data} searchTerm={search} allData={allData} />}
            {tab === "analytics" && <AnalyticsView data={data} historyData={historyData} />}
            {tab === "weather" && <WeatherView data={data} allData={allData} dates={dates} selDate={selDate} onSelect={handleSelect} searchTerm={search} />}
          </>
        )}
      </main>
 
      {/* Popup — rendered via portal, always on top */}
      {selected && <SubstationPopup station={selected} onClose={handleClose} allData={allData} />}
 
      {/* Footer */}
      <footer style={{ padding: isMobile ? "8px 12px" : "12px 24px", borderTop: "1px solid #141e2e", background: "#0a1018", display: "flex", flexDirection: isMobile ? "column" : "row", justifyContent: "space-between", alignItems: isMobile ? "flex-start" : "center", flexWrap: "wrap", gap: isMobile ? 2 : 8, flexShrink: 0 }}>
        <div style={{ fontSize: isMobile ? 8 : 10, color: "#3a4a5e", fontFamily: mono }}>Grid Sentinel PT · Substation Disturbance Risk</div>
        <div style={{ fontSize: isMobile ? 8 : 10, color: "#3a4a5e", fontFamily: mono }}>Data: E-REDES · IPMA · Copernicus ERA5 · OSM · Open-Meteo</div>
        <div style={{ fontSize: isMobile ? 8 : 10, color: "#3a4a5e", fontFamily: mono, width: isMobile ? "auto" : "100%", textAlign: isMobile ? "left" : "center", marginTop: 2 }}>Collaboration: Católica School of Business and Economics · Contact: s-tbajramaj@ucp.pt</div>
      </footer>

      {/* Onboarding tour for new visitors */}
      <OnboardingTour />
 
      <style>{`
        @keyframes pulse-bg{0%,100%{opacity:1}50%{opacity:.65}}
        *{box-sizing:border-box;margin:0}
        ::-webkit-scrollbar{width:5px;height:5px}
        ::-webkit-scrollbar-track{background:#070d15}
        ::-webkit-scrollbar-thumb{background:#1a2a3d;border-radius:3px}
        input::placeholder{color:#3a4a5e}
        @media(max-width:767px){
          .leaflet-control-zoom{display:none!important}
          nav{-webkit-overflow-scrolling:touch}
        }
      `}</style>
    </div>
  );
}