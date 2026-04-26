import { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";

// ═══════════════════════════════════════════════════════════════
// ONBOARDING TOUR — Spotlight-guided introduction for new users
// ═══════════════════════════════════════════════════════════════
//
// Usage:
//   1. Add data-tour="step-id" attributes to elements in App.jsx
//   2. Import and render <OnboardingTour /> inside your App component
//   3. First-time visitors see the tour; returning visitors don't
//
// localStorage key: "gs_tour_completed"
// ═══════════════════════════════════════════════════════════════

const STORAGE_KEY = "gs_tour_completed";
const mono = "'JetBrains Mono',monospace";

// ── Tour step definitions ────────────────────────────────────────
// Each step targets an element via data-tour="<target>"
const STEPS = [
  {
    target: "header",
    title: "Welcome to Grid Sentinel PT ⚡",
    description:
      "This dashboard monitors substation disturbance risk across the Portuguese electrical grid. " +
       "Here in the header you can select forecast dates, switch between Live and Storm replay modes, and see active MeteoAlarm alerts.",
    position: "bottom",
  },
  {
    target: "nav-map",
    title: "◉ Risk Map",
    description:
      "View all substations on an interactive map of Portugal, color-coded by risk class. " +
      "Click any marker to see detailed disturbance risk, supply areas, and weather data.",
    position: "bottom",
  },
  {
    target: "nav-analytics",
    title: "◫ Analytics",
    description:
      "Explore KPIs, risk distribution charts, disturbance probability rankings, and a " +
      "criticality-vs-disturbance scatter plot across the entire network.",
    position: "bottom",
  },
  {
    target: "nav-weather",
    title: "⚡ Weather & Hazards",
    description:
      "Monitor real-time weather conditions and 9 natural hazard layers (flood, wildfire, earthquake, etc.) " +
      "aggregated across all substations with spatial risk flags.",
    position: "bottom",
  },
  {
    target: "nav-methodology",
    title: "◧ Methodology",
    description:
      "Read about the data sources, feature engineering, the underlying ensemble model, " +
      "and validation approach behind the risk predictions.",
    position: "bottom",
  },
  {
    target: "storm-toggle",
    title: "⛈ Storm Replay Mode",
    description:
      "Switch between Live mode (today's forecast) and Storm mode — a replay of " +
      "Storm Kristin (Jan 28–31 2026), one of the most severe Atlantic storms to " +
      "hit Portugal in recent years. See how the model would have predicted risk " +
      "across the grid during a real extreme weather event.",
    position: "bottom",
  },
  {
    target: "search-bar",
    title: "🔍 Search Substations",
    description:
      "Quickly find any substation by name or installation code. " +
      "Results filter across all views in real time.",
    position: "bottom-left",
  },
];

// ── Spotlight Overlay ────────────────────────────────────────────
function SpotlightOverlay({ rect, onClick }) {
  if (!rect) return null;

  const pad = 8;
  const r = 10;
  const x = rect.left - pad;
  const y = rect.top - pad;
  const w = rect.width + pad * 2;
  const h = rect.height + pad * 2;

  return (
    <div
      onClick={onClick}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 99998,
        cursor: "default",
      }}
    >
      <svg
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0 }}
      >
        <defs>
          <mask id="gs-spotlight-mask">
            <rect width="100%" height="100%" fill="white" />
            <rect
              x={x}
              y={y}
              width={w}
              height={h}
              rx={r}
              ry={r}
              fill="black"
            />
          </mask>
        </defs>
        <rect
          width="100%"
          height="100%"
          fill="rgba(4, 8, 14, 0.82)"
          mask="url(#gs-spotlight-mask)"
        />
      </svg>

      {/* Magnifier ring around the spotlight */}
      <div
        style={{
          position: "fixed",
          left: x - 2,
          top: y - 2,
          width: w + 4,
          height: h + 4,
          borderRadius: r + 2,
          border: "2px solid #5eaaff",
          boxShadow:
            "0 0 20px rgba(94,170,255,0.25), inset 0 0 20px rgba(94,170,255,0.08)",
          pointerEvents: "none",
          transition: "all 0.35s cubic-bezier(0.4, 0, 0.2, 1)",
        }}
      />

      {/* Pulse ring animation */}
      <div
        style={{
          position: "fixed",
          left: x - 6,
          top: y - 6,
          width: w + 12,
          height: h + 12,
          borderRadius: r + 6,
          border: "1px solid rgba(94,170,255,0.3)",
          pointerEvents: "none",
          animation: "gs-tour-pulse 2s ease-in-out infinite",
        }}
      />
    </div>
  );
}

// ── Tooltip ──────────────────────────────────────────────────────
function Tooltip({ rect, step, stepIndex, totalSteps, onNext, onPrev, onSkip }) {
  const tooltipRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useEffect(() => {
    if (!rect || !tooltipRef.current) return;
    const tt = tooltipRef.current.getBoundingClientRect();
    const pad = 16;
    let top, left;

    // Position based on step preference
    const position = step.position || "bottom";

    if (position.startsWith("bottom")) {
      top = rect.bottom + pad + 8;
    } else {
      top = rect.top - tt.height - pad - 8;
    }

    if (position.includes("left")) {
      left = rect.right - tt.width;
    } else {
      left = rect.left + rect.width / 2 - tt.width / 2;
    }

    // Clamp to viewport
    left = Math.max(12, Math.min(left, window.innerWidth - tt.width - 12));
    top = Math.max(12, Math.min(top, window.innerHeight - tt.height - 12));

    setPos({ top, left });
  }, [rect, step]);

  return (
    <div
      ref={tooltipRef}
      style={{
        position: "fixed",
        top: pos.top,
        left: pos.left,
        zIndex: 99999,
        width: 340,
        background: "linear-gradient(135deg, #0d1520 0%, #111d2e 100%)",
        border: "1px solid #1e3050",
        borderRadius: 12,
        padding: "20px 22px 16px",
        boxShadow:
          "0 16px 48px rgba(0,0,0,0.5), 0 0 0 1px rgba(94,170,255,0.08)",
        transition: "top 0.35s cubic-bezier(0.4,0,0.2,1), left 0.35s cubic-bezier(0.4,0,0.2,1)",
        animation: "gs-tour-fadein 0.3s ease-out",
      }}
    >
      {/* Step counter */}
      <div
        style={{
          fontSize: 9,
          fontFamily: mono,
          color: "#5eaaff",
          textTransform: "uppercase",
          letterSpacing: 1.5,
          marginBottom: 8,
        }}
      >
        Step {stepIndex + 1} of {totalSteps}
      </div>

      {/* Title */}
      <div
        style={{
          fontSize: 15,
          fontWeight: 700,
          color: "#e4eaf0",
          marginBottom: 8,
          letterSpacing: -0.3,
        }}
      >
        {step.title}
      </div>

      {/* Description */}
      <p
        style={{
          fontSize: 12.5,
          color: "#8a96a8",
          lineHeight: 1.7,
          margin: "0 0 18px 0",
        }}
      >
        {step.description}
      </p>

      {/* Progress bar */}
      <div
        style={{
          height: 3,
          background: "#141e2e",
          borderRadius: 2,
          marginBottom: 14,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${((stepIndex + 1) / totalSteps) * 100}%`,
            background: "linear-gradient(90deg, #5eaaff, #3ddc84)",
            borderRadius: 2,
            transition: "width 0.4s ease",
          }}
        />
      </div>

      {/* Controls */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <button
          onClick={onSkip}
          style={{
            background: "none",
            border: "none",
            color: "#4a5a6e",
            fontSize: 11,
            fontFamily: mono,
            cursor: "pointer",
            padding: "4px 0",
          }}
        >
          Skip tour
        </button>

        <div style={{ display: "flex", gap: 8 }}>
          {stepIndex > 0 && (
            <button
              onClick={onPrev}
              style={{
                background: "#141e2e",
                border: "1px solid #1e3050",
                borderRadius: 7,
                padding: "7px 16px",
                color: "#8a96a8",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: mono,
              }}
            >
              ← Back
            </button>
          )}
          <button
            onClick={onNext}
            style={{
              background: stepIndex === totalSteps - 1
                ? "linear-gradient(135deg, #3ddc84, #2bb86e)"
                : "linear-gradient(135deg, #5eaaff, #4090e0)",
              border: "none",
              borderRadius: 7,
              padding: "7px 20px",
              color: "#fff",
              fontSize: 11,
              fontWeight: 700,
              cursor: "pointer",
              fontFamily: mono,
              letterSpacing: 0.3,
            }}
          >
            {stepIndex === totalSteps - 1 ? "Get started ✓" : "Next →"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Welcome splash (Step 0, before targeting elements) ───────────
function WelcomeSplash({ onStart, onSkip }) {
  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 99999,
        background: "rgba(4, 8, 14, 0.88)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        animation: "gs-tour-fadein 0.4s ease-out",
      }}
    >
      <div
        style={{
          background: "linear-gradient(135deg, #0d1520 0%, #111d2e 100%)",
          border: "1px solid #1e3050",
          borderRadius: 16,
          padding: "36px 40px 28px",
          maxWidth: 420,
          textAlign: "center",
          boxShadow: "0 24px 64px rgba(0,0,0,0.6)",
        }}
      >
        <div style={{ fontSize: 42, marginBottom: 12 }}>⚡</div>
        <h2
          style={{
            fontSize: 20,
            fontWeight: 800,
            color: "#e4eaf0",
            margin: "0 0 8px 0",
            letterSpacing: -0.5,
          }}
        >
          Welcome to Grid Sentinel
        </h2>
        <p
          style={{
            fontSize: 13,
            color: "#6b7a8e",
            lineHeight: 1.7,
            margin: "0 0 24px 0",
          }}
        >
          Monitor substation disturbance risk across Portugal's electrical grid with
          real-time weather data, hazard analysis, and ML-powered predictions.
        </p>
        <p
          style={{
            fontSize: 11,
            color: "#4a5a6e",
            fontFamily: mono,
            margin: "0 0 24px 0",
          }}
        >
          Take a quick tour? (~30 seconds)
        </p>
        <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
          <button
            onClick={onSkip}
            style={{
              background: "#141e2e",
              border: "1px solid #1e3050",
              borderRadius: 8,
              padding: "10px 22px",
              color: "#6b7a8e",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: mono,
            }}
          >
            Skip
          </button>
          <button
            onClick={onStart}
            style={{
              background: "linear-gradient(135deg, #5eaaff, #4090e0)",
              border: "none",
              borderRadius: 8,
              padding: "10px 28px",
              color: "#fff",
              fontSize: 12,
              fontWeight: 700,
              cursor: "pointer",
              fontFamily: mono,
              letterSpacing: 0.3,
            }}
          >
            Show me around →
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

// ═══════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ═══════════════════════════════════════════════════════════════
export default function OnboardingTour() {
  const [phase, setPhase] = useState("loading"); // loading | welcome | touring | done
  const [stepIndex, setStepIndex] = useState(0);
  const [targetRect, setTargetRect] = useState(null);

  // Check localStorage on mount
  useEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY)) {
        setPhase("done");
      } else {
        // Small delay so the app renders first
        const t = setTimeout(() => setPhase("welcome"), 800);
        return () => clearTimeout(t);
      }
    } catch {
      // localStorage blocked (private browsing, etc.) — skip tour
      setPhase("done");
    }
  }, []);

  // Find and track the current target element
  useEffect(() => {
    if (phase !== "touring") return;

    const step = STEPS[stepIndex];
    const findTarget = () => {
      const el = document.querySelector(`[data-tour="${step.target}"]`);
      if (!el) {
        // Element not present (e.g. storm toggle hidden) — skip this step
        setStepIndex(i => Math.min(i + 1, STEPS.length - 1));
        return;
      }
      if (el) {
        const r = el.getBoundingClientRect();
        setTargetRect(r);        // Scroll into view if needed
        if (r.top < 0 || r.bottom > window.innerHeight) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          // Re-measure after scroll
          setTimeout(() => setTargetRect(el.getBoundingClientRect()), 400);
        }
      }
    };

    findTarget();

    // Re-measure on resize / scroll
    window.addEventListener("resize", findTarget);
    window.addEventListener("scroll", findTarget, true);
    return () => {
      window.removeEventListener("resize", findTarget);
      window.removeEventListener("scroll", findTarget, true);
    };
  }, [phase, stepIndex]);

  const completeTour = useCallback(() => {
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {}
    setPhase("done");
  }, []);

  const handleNext = useCallback(() => {
    if (stepIndex < STEPS.length - 1) {
      setStepIndex((i) => i + 1);
    } else {
      completeTour();
    }
  }, [stepIndex, completeTour]);

  const handlePrev = useCallback(() => {
    setStepIndex((i) => Math.max(0, i - 1));
  }, []);

  // ── Render ───────────────────────────────────────────────────
  if (phase === "done" || phase === "loading") return null;

  if (phase === "welcome") {
    return (
      <WelcomeSplash
        onStart={() => setPhase("touring")}
        onSkip={completeTour}
      />
    );
  }

  // phase === "touring"
  const step = STEPS[stepIndex];

  return createPortal(
    <>
      {/* Global animations */}
      <style>{`
        @keyframes gs-tour-fadein {
          from { opacity: 0; transform: translateY(6px); }
          to   { opacity: 1; transform: translateY(0); }
        }
        @keyframes gs-tour-pulse {
          0%, 100% { opacity: 0.4; transform: scale(1); }
          50%      { opacity: 0;   transform: scale(1.08); }
        }
      `}</style>

      <SpotlightOverlay rect={targetRect} onClick={() => {}} />

      {targetRect && (
        <Tooltip
          rect={targetRect}
          step={step}
          stepIndex={stepIndex}
          totalSteps={STEPS.length}
          onNext={handleNext}
          onPrev={handlePrev}
          onSkip={completeTour}
        />
      )}
    </>,
    document.body
  );
}

// ── Utility: Reset tour (call from console or a settings menu) ──
// window.__resetGridSentinelTour = () => { localStorage.removeItem("gs_tour_completed"); location.reload(); };
