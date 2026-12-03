"use client";

/**
 * components/admin/MarketingTrendChart.tsx
 *
 * Daily line chart for the marketing report: one line per top group (top 5 by
 * visitors, the rest folded into "All others"). Plain SVG — no chart library
 * in this project. Dark admin surface only.
 *
 * Palette: the dark-mode categorical steps from the dataviz reference palette
 * (validated: CVD ΔE ≥ 10.7, normal-vision ΔE ≥ 21.1, ≥ 3:1 on #0f0f0f).
 * Colors are assigned per entity by the page (colorFor), so a line keeps its
 * color when filters or dates change the set.
 */

import { useMemo, useRef, useState, useEffect } from "react";

export const SERIES_COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b"] as const;
export const OTHER_COLOR = "#8a8a8a";

export interface TrendSeries {
  key: string;
  label: string;
  color: string;
  values: number[]; // aligned with `days`
}

interface Props {
  days: string[]; // YYYY-MM-DD, ascending
  series: TrendSeries[];
  metricLabel: string;
}

const HEIGHT = 260;
const M = { top: 12, right: 16, bottom: 28, left: 44 };

function niceMax(v: number): number {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * pow;
}

function fmtDay(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

export default function MarketingTrendChart({ days, series, metricLabel }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(320, entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const innerW = width - M.left - M.right;
  const innerH = HEIGHT - M.top - M.bottom;

  const yMax = useMemo(
    () => niceMax(Math.max(1, ...series.flatMap((s) => s.values))),
    [series]
  );
  const x = (i: number) => M.left + (days.length <= 1 ? innerW / 2 : (i / (days.length - 1)) * innerW);
  const y = (v: number) => M.top + innerH - (v / yMax) * innerH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(yMax * t));
  const xEvery = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(innerW / 80))));

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const i = days.length <= 1 ? 0 : Math.round((px / rect.width) * (days.length - 1));
    setHover(Math.min(days.length - 1, Math.max(0, i)));
  };

  const hoverRows =
    hover === null
      ? []
      : series
          .map((s) => ({ ...s, v: s.values[hover] ?? 0 }))
          .sort((a, b) => b.v - a.v);
  const tipLeft = hover === null ? 0 : x(hover);
  const tipOnLeft = tipLeft > width * 0.6;

  return (
    <div className="flex flex-col gap-3">
      {/* Legend: identity is never color-alone */}
      <ul className="flex flex-wrap gap-x-4 gap-y-1.5" aria-label="Series">
        {series.map((s) => (
          <li key={s.key} className="flex items-center gap-1.5 text-[11px] text-white/70">
            <span className="inline-block h-[2px] w-4 rounded" style={{ background: s.color }} aria-hidden />
            <span className="truncate max-w-[220px]" title={s.label}>{s.label}</span>
          </li>
        ))}
      </ul>

      <div ref={wrapRef} className="relative w-full">
        {days.length === 0 ? (
          <div className="py-16 text-center text-xs text-white/40">No visitors in this range.</div>
        ) : (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`Daily ${metricLabel} by group`}
          className="block"
        >
          {/* recessive grid + y axis labels */}
          {yTicks.map((t) => (
            <g key={t}>
              <line x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} stroke="rgba(255,255,255,0.06)" />
              <text x={M.left - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10} fill="rgba(255,255,255,0.4)">
                {t.toLocaleString()}
              </text>
            </g>
          ))}
          {days.map((d, i) =>
            i % xEvery === 0 ? (
              <text key={d} x={x(i)} y={HEIGHT - 8} textAnchor="middle" fontSize={10} fill="rgba(255,255,255,0.4)">
                {fmtDay(d)}
              </text>
            ) : null
          )}

          {series.map((s) => (
            <path
              key={s.key}
              d={s.values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("")}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}

          {hover !== null && (
            <g pointerEvents="none">
              <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + innerH} stroke="rgba(255,255,255,0.25)" />
              {series.map((s) => (
                <circle
                  key={s.key}
                  cx={x(hover)}
                  cy={y(s.values[hover] ?? 0)}
                  r={4}
                  fill={s.color}
                  stroke="#0f0f0f"
                  strokeWidth={2}
                />
              ))}
            </g>
          )}

          {/* hit target larger than the marks */}
          <rect
            x={M.left}
            y={M.top}
            width={innerW}
            height={innerH}
            fill="transparent"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
        )}

        {hover !== null && days[hover] && (
          <div
            className="pointer-events-none absolute top-2 z-10 min-w-[180px] rounded-lg border border-white/10 bg-[#161616] px-3 py-2 shadow-xl"
            style={tipOnLeft ? { right: width - tipLeft + 12 } : { left: tipLeft + 12 }}
          >
            <div className="mb-1 text-[11px] font-semibold text-white">{fmtDay(days[hover])}</div>
            {hoverRows.map((r) => (
              <div key={r.key} className="flex items-center justify-between gap-4 text-[11px]">
                <span className="flex min-w-0 items-center gap-1.5 text-white/70">
                  <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: r.color }} />
                  <span className="truncate max-w-[160px]">{r.label}</span>
                </span>
                <span className="font-semibold tabular-nums text-white">{r.v.toLocaleString()}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
