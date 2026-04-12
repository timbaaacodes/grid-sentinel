#!/usr/bin/env node
/**
 * patch_app.js — Apply all Grid Sentinel App.jsx fixes
 *
 * Usage:  node patch_app.js src/App.jsx
 *
 * Applies:
 *   1. Replace naive parseCSV with proper quoted-field parser
 *   2. Add error logging to history.csv fetch
 *   3. Remove dead MOCK_METEOALARM constant + commented code
 *   4. Fix expires display for ISO timestamps from real MeteoAlarm feed
 *   5. Add empty-state message when no warnings are active
 */

const fs = require("fs");
const fpath = process.argv[2] || "src/App.jsx";

if (!fs.existsSync(fpath)) {
  console.error("File not found: " + fpath);
  process.exit(1);
}

let code = fs.readFileSync(fpath, "utf-8");
let fixes = 0;

// ═══ FIX 1: Replace naive parseCSV ═══
var oldCSV = 'function parseCSV(text) {\n' +
  '  const lines = text.trim().split("\\n");\n' +
  '  if (lines.length < 2) return [];\n' +
  '  const h = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, \'\'));\n' +
  '  return lines.slice(1).map(l => {\n' +
  '    const v = l.split(",").map(v => v.trim().replace(/^"|"$/g, \'\'));\n' +
  '    const o = {};\n' +
  '    h.forEach((k, i) => { const x = v[i]; const n = Number(x); o[k] = isNaN(n) || x === "" ? x : n; });\n' +
  '    return o;\n' +
  '  });\n' +
  '}';

var newCSV = 'function parseCSV(text) {\n' +
  '  // Proper CSV parser: handles quoted fields containing commas, newlines, escaped quotes\n' +
  '  const rows = [];\n' +
  '  let i = 0;\n' +
  '  const len = text.length;\n' +
  '\n' +
  '  function parseField() {\n' +
  '    if (i >= len) return "";\n' +
  '    if (text[i] === \'"\') {\n' +
  '      i++;\n' +
  '      let val = "";\n' +
  '      while (i < len) {\n' +
  '        if (text[i] === \'"\') {\n' +
  '          if (i + 1 < len && text[i + 1] === \'"\') { val += \'"\'; i += 2; }\n' +
  '          else { i++; break; }\n' +
  '        } else { val += text[i]; i++; }\n' +
  '      }\n' +
  '      return val;\n' +
  '    }\n' +
  '    let val = "";\n' +
  '    while (i < len && text[i] !== \',\' && text[i] !== \'\\n\' && text[i] !== \'\\r\') { val += text[i]; i++; }\n' +
  '    return val.trim();\n' +
  '  }\n' +
  '\n' +
  '  function parseLine() {\n' +
  '    const fields = [];\n' +
  '    while (i < len) {\n' +
  '      fields.push(parseField());\n' +
  '      if (i >= len || text[i] === \'\\n\' || text[i] === \'\\r\') {\n' +
  '        if (i < len && text[i] === \'\\r\') i++;\n' +
  '        if (i < len && text[i] === \'\\n\') i++;\n' +
  '        break;\n' +
  '      }\n' +
  '      if (text[i] === \',\') i++;\n' +
  '    }\n' +
  '    return fields;\n' +
  '  }\n' +
  '\n' +
  '  if (text.charCodeAt(0) === 0xFEFF) i = 1; // skip BOM\n' +
  '  const headers = parseLine().map(h => h.trim());\n' +
  '  if (headers.length === 0) return [];\n' +
  '\n' +
  '  while (i < len) {\n' +
  '    if (text[i] === \'\\n\' || text[i] === \'\\r\') { i++; continue; }\n' +
  '    const values = parseLine();\n' +
  '    if (values.length === 0 || (values.length === 1 && values[0] === "")) continue;\n' +
  '    const obj = {};\n' +
  '    headers.forEach((k, idx) => {\n' +
  '      const x = values[idx] ?? "";\n' +
  '      const n = Number(x);\n' +
  '      obj[k] = isNaN(n) || x === "" ? x : n;\n' +
  '    });\n' +
  '    rows.push(obj);\n' +
  '  }\n' +
  '  return rows;\n' +
  '}';

if (code.includes(oldCSV)) {
  code = code.replace(oldCSV, newCSV);
  console.log("✓ Fix 1: parseCSV replaced with proper quoted-field parser");
  fixes++;
} else {
  console.log("✗ Fix 1: Could not find parseCSV — may already be patched");
}

// ═══ FIX 2: Add error logging to history.csv fetch ═══
var oldFetch = '      try {\n' +
  '        const r = await fetch(assetUrl("history.csv"));\n' +
  '        if (!r.ok) return;\n' +
  '        setHistoryData(parseCSV(await r.text()));\n' +
  '      } catch (e) {}';

var newFetch = '      try {\n' +
  '        const r = await fetch(assetUrl("history.csv"));\n' +
  '        if (!r.ok) { console.warn("history.csv not found:", r.status); return; }\n' +
  '        const parsed = parseCSV(await r.text());\n' +
  '        console.log(`history.csv loaded: ${parsed.length} rows` + (parsed.length > 0 ? `, columns: ${Object.keys(parsed[0]).join(", ")}` : ""));\n' +
  '        setHistoryData(parsed);\n' +
  '      } catch (e) { console.error("history.csv load error:", e); }';

if (code.includes(oldFetch)) {
  code = code.replace(oldFetch, newFetch);
  console.log("✓ Fix 2: history.csv fetch now has error logging");
  fixes++;
} else {
  console.log("✗ Fix 2: Could not find history fetch block");
}

// ═══ FIX 3: Remove dead MOCK_METEOALARM constant ═══
var oldMockBlock = '// ── METEOALARM MOCK DATA ─────────────────────────────────────────\n' +
  '// function WeatherView({ data, allData, dates, onSelect, searchTerm }) {\n' +
  '//   const [meteoAlarms, setMeteoAlarms] = useState([]);\n' +
  '//   useEffect(() => {\n' +
  '//     fetch(assetUrl("data/meteoalarm.json"))\n' +
  '//       .then(r => r.ok ? r.json() : [])\n' +
  '//       .then(setMeteoAlarms)\n' +
  '//       .catch(() => setMeteoAlarms([]));\n' +
  '//   }, []);\n' +
  '  const SEVERITY_COLORS = { red: "#ff2d2d", orange: "#ff7a2d", yellow: "#ffc42d" };';

if (code.includes(oldMockBlock)) {
  code = code.replace(
    oldMockBlock,
    'const SEVERITY_COLORS = { red: "#ff2d2d", orange: "#ff7a2d", yellow: "#ffc42d" };'
  );
  console.log("✓ Fix 3a: Dead commented-out MOCK_METEOALARM block removed");
  fixes++;
}

// Also remove the MOCK_METEOALARM array itself if present
var mockArrayRe = /const MOCK_METEOALARM = \[[\s\S]*?\];\n?/;
if (mockArrayRe.test(code)) {
  code = code.replace(mockArrayRe, "");
  console.log("✓ Fix 3b: MOCK_METEOALARM array constant removed");
  fixes++;
}

// ═══ FIX 4: Fix expires display for ISO timestamps ═══
// Build search/replace strings without template literals to avoid escaping issues
var oldExpires = '{w.region} \u00b7 until {w.expires.split(" ")[1]}';
var newExpires = '{w.region}{w.expires ? ` \u00b7 until ${(() => { try { const d = new Date(w.expires); return isNaN(d.getTime()) ? w.expires : d.toLocaleString("pt-PT", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return w.expires; } })()}` : ""}';

if (code.includes(oldExpires)) {
  code = code.replace(oldExpires, newExpires);
  console.log("✓ Fix 4: Expires field now handles ISO timestamps");
  fixes++;
} else {
  console.log("✗ Fix 4: Could not find expires display line");
}

// ═══ FIX 5: Add empty-state for MeteoAlarm banner ═══
var emptyState = '\n          {meteoAlarms.length === 0 && (\n' +
  '            <div style={{ padding: "8px 16px", fontSize: 10, color: "#3a4a5e", fontFamily: mono, fontStyle: "italic" }}>\n' +
  '              No active warnings for mainland Portugal\n' +
  '            </div>\n' +
  '          )}';

// Find the meteoAlarms.map block and insert after its closing
var mapMarker = '{meteoAlarms.map(w => (';
var mapIdx = code.indexOf(mapMarker);
if (mapIdx !== -1) {
  // Walk forward from the map call, counting parens to find the end of .map(...)
  var searchStart = mapIdx + mapMarker.length;
  var depth = 1; // we're inside the ( of .map(
  var j = searchStart;
  while (j < code.length && depth > 0) {
    var ch = code[j];
    // Skip string literals
    if (ch === '"' || ch === "'" || ch === '`') {
      var quote = ch;
      j++;
      while (j < code.length && code[j] !== quote) {
        if (code[j] === '\\') j++; // skip escaped char
        j++;
      }
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
    }
    j++;
  }
  // j is now right after the closing } that matches the opening { of {meteoAlarms.map
  // Insert empty state right after
  code = code.slice(0, j) + emptyState + code.slice(j);
  console.log("✓ Fix 5: MeteoAlarm empty-state message added");
  fixes++;
} else {
  console.log("✗ Fix 5: Could not find meteoAlarms.map");
}

// Write
fs.writeFileSync(fpath, code, "utf-8");
console.log("\nDone: " + fixes + " fix(es) applied to " + fpath);
