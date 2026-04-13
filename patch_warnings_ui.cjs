#!/usr/bin/env node
/**
 * patch_warnings_ui.cjs
 *
 * Usage:  node patch_warnings_ui.cjs src/App.jsx
 *
 * Applies:
 *   1. Fix Last Model Run date (use latest date, not earliest)
 *   2. MeteoAlarm warnings: clean up title (strip severity words + "Portugal"),
 *      move region to second row with dash separator
 */

var fs = require("fs");
var fpath = process.argv[2] || "src/App.jsx";

if (!fs.existsSync(fpath)) {
  console.error("File not found: " + fpath);
  process.exit(1);
}

var code = fs.readFileSync(fpath, "utf-8");
var fixes = 0;

// ═══ FIX 1: Model run date — use latest date, not earliest ═══
var oldModelRun = 'const modelRun = modelRunTs || (dates.length > 0 ? dates[0] : "\u2014");';
var newModelRun = 'const modelRun = modelRunTs || (dates.length > 0 ? dates[dates.length - 1] : "\u2014");';

if (code.includes(oldModelRun)) {
  code = code.replace(oldModelRun, newModelRun);
  console.log("\u2713 Fix 1: Last Model Run now uses latest date instead of earliest");
  fixes++;
} else {
  console.log("\u2717 Fix 1: Could not find modelRun line");
}

// ═══ FIX 2: MeteoAlarm warning card — clean title + restructure layout ═══
// Find the existing warning card rendering inside the meteoAlarms.map
var oldCard = '            <div key={w.id} style={{\n' +
  '              display: "flex", alignItems: "center", gap: 10, padding: "8px 16px",\n' +
  '              borderRight: "1px solid #141e2e", minWidth: 220, flexShrink: 0,\n' +
  '            }}>\n' +
  '              <div style={{\n' +
  '                width: 10, height: 10, borderRadius: "50%", flexShrink: 0,\n' +
  '                background: SEVERITY_COLORS[w.severity],\n' +
  '                boxShadow: `0 0 8px ${SEVERITY_COLORS[w.severity]}60`,\n' +
  '              }} />\n' +
  '              <div style={{ flex: 1, minWidth: 0 }}>\n' +
  '                <div style={{ fontSize: 10, fontWeight: 600, color: "#dde4ec", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{w.title}</div>\n';

var newCard = '            <div key={w.id} style={{\n' +
  '              display: "flex", alignItems: "center", gap: 10, padding: "8px 16px",\n' +
  '              borderRight: "1px solid #141e2e", minWidth: 220, flexShrink: 0,\n' +
  '            }}>\n' +
  '              <div style={{\n' +
  '                width: 10, height: 10, borderRadius: "50%", flexShrink: 0,\n' +
  '                background: SEVERITY_COLORS[w.severity],\n' +
  '                boxShadow: `0 0 8px ${SEVERITY_COLORS[w.severity]}60`,\n' +
  '              }} />\n' +
  '              <div style={{ flex: 1, minWidth: 0 }}>\n' +
  '                <div style={{ fontSize: 10, fontWeight: 600, color: "#dde4ec", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{(w.title || "").replace(/\\b(yellow|orange|red|extreme|severe|moderate)\\b/gi, "").replace(/^\\s*[-\u2014\u2013:]+\\s*/, "").replace(/\\s{2,}/g, " ").trim()}</div>\n';

if (code.includes(oldCard)) {
  code = code.replace(oldCard, newCard);
  console.log("\u2713 Fix 2a: Warning title now strips severity words");
  fixes++;
} else {
  console.log("\u2717 Fix 2a: Could not find warning card title block");
}

// Now fix the second row: region + expires
// The expires line was already patched by the previous patch to handle ISO timestamps.
// We need to find whichever version is present.

// Try the ISO-patched version first
var oldSecondRowISO = '                <div style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono }}>' +
  '{w.region}{w.expires ? ` \u00b7 until ${(() => { try { const d = new Date(w.expires); return isNaN(d.getTime()) ? w.expires : d.toLocaleString("pt-PT", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return w.expires; } })()}` : ""}</div>';

var newSecondRow = '                <div style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono }}>' +
  '{(() => { const r = (w.region || "").replace(/\\bPortugal\\b/gi, "").replace(/,\\s*,/g, ",").replace(/^[,\\s]+|[,\\s]+$/g, "").trim(); ' +
  'const exp = w.expires ? (() => { try { const d = new Date(w.expires); return isNaN(d.getTime()) ? "" : d.toLocaleString("pt-PT", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return ""; } })() : ""; ' +
  'const parts = [r, exp ? "until " + exp : ""].filter(Boolean); ' +
  'return parts.join(" \u2014 "); })()}</div>';

if (code.includes(oldSecondRowISO)) {
  code = code.replace(oldSecondRowISO, newSecondRow);
  console.log("\u2713 Fix 2b: Region cleaned (no Portugal), joined with dash, expires on same line");
  fixes++;
} else {
  // Try the original unpatched version as fallback
  var oldSecondRowOrig = '                <div style={{ fontSize: 9, color: "#4a5a6e", fontFamily: mono }}>{w.region} \u00b7 until {w.expires.split(" ")[1]}</div>';
  if (code.includes(oldSecondRowOrig)) {
    code = code.replace(oldSecondRowOrig, newSecondRow);
    console.log("\u2713 Fix 2b: Region cleaned (no Portugal), joined with dash, expires reformatted");
    fixes++;
  } else {
    console.log("\u2717 Fix 2b: Could not find second row (region/expires) line");
  }
}

// Write
fs.writeFileSync(fpath, code, "utf-8");
console.log("\nDone: " + fixes + " fix(es) applied to " + fpath);
