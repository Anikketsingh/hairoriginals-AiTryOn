"use client";

/**
 * Admin → Funnel & Marketing Analytics
 *
 * Cohort view: pick a date range, and the page follows the visitors whose FIRST
 * visit fell in it — how many tried on, signed in, showed buying intent, were
 * contacted and converted — whenever those later steps happened. Every rate is
 * therefore a true share of the same people, and can be broken down by any
 * marketing dimension (channel, utm_*, ad ids, landing page, partner salon,
 * standee). Data: GET /api/admin/analytics → marketing_report() RPC.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  Info,
  Loader2,
  X,
} from "lucide-react";
import MarketingTrendChart, {
  OTHER_COLOR,
  SERIES_COLORS,
  type TrendSeries,
} from "@/components/admin/MarketingTrendChart";
import {
  CHANNEL_LABELS,
  DIMENSIONS,
  DIMENSION_LABELS,
  DRILL_NEXT,
  pct,
  rowLabel,
  type Dimension,
  type FilterDimension,
  type MarketingReport,
  type ReportRow,
} from "@/lib/marketing";

// ── helpers ──────────────────────────────────────────────────────────────────

const TZ = "Asia/Kolkata";
/** Below this many visitors a rate is noise — shown muted with a warning. */
const LOW_SAMPLE = 30;

function ymd(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function presetRange(days: number | null): { from: string; to: string } {
  if (days === null) return { from: "", to: "" };
  const now = new Date();
  return { from: ymd(new Date(now.getTime() - (days - 1) * 86400000)), to: ymd(now) };
}

function fmtPct(v: number | null, digits = 1): string {
  return v === null ? "—" : `${v.toFixed(digits)}%`;
}

function fmtDuration(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return "—";
  if (min < 1) return "< 1 min";
  if (min < 90) return `${Math.round(min)} min`;
  if (min < 60 * 36) return `${(min / 60).toFixed(1)} h`;
  return `${(min / 1440).toFixed(1)} days`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: TZ });
}

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10);
}

type Filters = Partial<Record<FilterDimension, string>>;

/** Quick tabs over the most-used dimensions; `filters` scopes the tab. */
const TABS: { label: string; group: Dimension; scope?: Filters }[] = [
  { label: "Channel", group: "channel" },
  { label: "Source / Medium", group: "source_medium" },
  { label: "Campaign", group: "campaign" },
  { label: "Ad / Content", group: "content" },
  { label: "Ad ID", group: "ad_id" },
  { label: "Landing page", group: "landing_path" },
  { label: "Referring site", group: "referrer" },
  { label: "Partner salons", group: "partner", scope: { channel: "partner" } },
  { label: "Standees", group: "kiosk", scope: { channel: "standee" } },
];

type SortKey =
  | "k"
  | "visitors"
  | "tried_on"
  | "try_rate"
  | "signed_in"
  | "signin_rate"
  | "intent"
  | "contacted"
  | "converted"
  | "conv_rate";

function sortValue(r: ReportRow, key: SortKey): number | string {
  switch (key) {
    case "k": return r.k.toLowerCase();
    case "try_rate": return pct(r.tried_on, r.visitors) ?? -1;
    case "signin_rate": return pct(r.signed_in, r.visitors) ?? -1;
    case "conv_rate": return pct(r.converted, r.signed_in) ?? -1;
    default: return r[key];
  }
}

const TREND_METRICS = [
  { key: "visitors", label: "Visitors" },
  { key: "tried_on", label: "Tried on" },
  { key: "signed_in", label: "Signed in" },
  { key: "intent", label: "Buying intent" },
  { key: "converted", label: "Converted" },
] as const;
type TrendMetric = (typeof TREND_METRICS)[number]["key"];

/** Keep each entity's color across refetches; new entities take a free slot. */
function assignColors(prev: Record<string, number>, keys: string[]): Record<string, number> {
  const next: Record<string, number> = {};
  for (const k of keys) if (k in prev) next[k] = prev[k];
  const used = new Set(Object.values(next));
  for (const k of keys) {
    if (k in next) continue;
    const free = SERIES_COLORS.findIndex((_, i) => !used.has(i));
    if (free === -1) break;
    next[k] = free;
    used.add(free);
  }
  return next;
}

// ── page ─────────────────────────────────────────────────────────────────────

export default function FunnelAnalyticsPage() {
  const [range, setRange] = useState(() => presetRange(30));
  const [preset, setPreset] = useState<number | null | "custom">(30);
  const [model, setModel] = useState<"first" | "last">("first");
  const [group, setGroup] = useState<Dimension>("channel");
  const [filters, setFilters] = useState<Filters>({});
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("visitors");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "visitors", desc: true });
  const [showHelp, setShowHelp] = useState(false);

  const [report, setReport] = useState<MarketingReport | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [colorSlots, setColorSlots] = useState<Record<string, number>>({});

  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (range.from) p.set("dateFrom", range.from);
    if (range.to) p.set("dateTo", range.to);
    p.set("model", model);
    p.set("group", group);
    for (const [k, v] of Object.entries(filters)) if (v !== undefined) p.set(`f.${k}`, v);
    return p.toString();
  }, [range, model, group, filters]);

  const loading = loadedKey !== query;

  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/admin/analytics?${query}`, { signal: ctrl.signal });
        const body = await res.json();
        if (!res.ok) {
          setError(body?.error ?? "Failed to load analytics.");
        } else {
          const data = body as MarketingReport;
          setError(null);
          setReport(data);
          const keys = [...new Set(data.trend.map((p) => p.k))].filter((k) => k !== "(other)");
          setColorSlots((prev) => assignColors(prev, keys));
        }
        setLoadedKey(query);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setError("Failed to load analytics.");
          setLoadedKey(query);
        }
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [query]);

  const applyPreset = useCallback((days: number | null) => {
    setPreset(days);
    setRange(presetRange(days));
  }, []);

  const selectTab = useCallback((tab: (typeof TABS)[number]) => {
    setGroup(tab.group);
    // Leaving a scoped tab (partner/standee) drops its scope filter.
    setFilters((prev) => {
      const next: Filters = { ...prev };
      for (const t of TABS) if (t.scope && t !== tab) for (const k of Object.keys(t.scope) as FilterDimension[]) {
        if (next[k] === t.scope[k]) delete next[k];
      }
      return { ...next, ...(tab.scope ?? {}) };
    });
  }, []);

  const drill = useCallback(
    (row: ReportRow) => {
      const nextGroup = DRILL_NEXT[group];
      if (!nextGroup || group === "source_medium" || group === "partner") return;
      setFilters((prev) => ({ ...prev, [group as FilterDimension]: row.k }));
      setGroup(nextGroup);
    },
    [group]
  );

  const removeFilter = useCallback((dim: FilterDimension) => {
    setFilters((prev) => {
      const next = { ...prev };
      delete next[dim];
      return next;
    });
  }, []);

  const sortedRows = useMemo(() => {
    const rows = [...(report?.rows ?? [])];
    rows.sort((a, b) => {
      const va = sortValue(a, sort.key);
      const vb = sortValue(b, sort.key);
      const cmp = va < vb ? -1 : va > vb ? 1 : 0;
      return sort.desc ? -cmp : cmp;
    });
    return rows;
  }, [report, sort]);

  const trend = useMemo(() => {
    if (!report || report.trend.length === 0) return { days: [] as string[], series: [] as TrendSeries[] };
    const allDays = report.trend.map((p) => p.day).sort();
    const start = range.from || allDays[0];
    const end = range.to || allDays[allDays.length - 1];
    const days: string[] = [];
    for (let d = start; d <= end && days.length < 800; d = addDays(d, 1)) days.push(d);
    const index = new Map(days.map((d, i) => [d, i]));

    const byKey = new Map<string, number[]>();
    for (const p of report.trend) {
      const i = index.get(p.day);
      if (i === undefined) continue;
      if (!byKey.has(p.k)) byKey.set(p.k, new Array(days.length).fill(0));
      byKey.get(p.k)![i] += p[trendMetric];
    }
    const totals = new Map(report.rows.map((r) => [r.k, r.visitors]));
    const keys = [...byKey.keys()].sort((a, b) => {
      if (a === "(other)") return 1;
      if (b === "(other)") return -1;
      return (totals.get(b) ?? 0) - (totals.get(a) ?? 0);
    });
    const series: TrendSeries[] = keys.map((k) => ({
      key: k,
      label: rowLabel(group, k),
      color: k === "(other)" ? OTHER_COLOR : SERIES_COLORS[colorSlots[k] ?? 0],
      values: byKey.get(k)!,
    }));
    return { days, series };
  }, [report, range, trendMetric, group, colorSlots]);

  const exportCsv = () => {
    window.location.href = `/api/admin/analytics?${query}&format=csv`;
  };

  const t = report?.totals;
  const stages = t
    ? [
        {
          name: "Visitors",
          count: t.visitors,
          prev: null as number | null,
          desc: "New devices/browsers whose first visit falls in the date range. This is the cohort every other number follows.",
        },
        {
          name: "Tried on",
          count: t.tried_on,
          prev: t.visitors,
          desc: `Visitors with at least one completed try-on (${t.tryons.toLocaleString()} try-ons in total — one person can do several).`,
        },
        {
          name: "Signed in",
          count: t.signed_in,
          prev: t.tried_on,
          desc: "Visitors who verified their phone number by OTP on that device.",
        },
        {
          name: "Contacted",
          count: t.contacted,
          prev: t.signed_in,
          desc: "Visitors whose CRM lead has been moved past 'New' by the sales team (contacted, qualified, converted or lost).",
        },
        {
          name: "Converted",
          count: t.converted,
          prev: t.contacted,
          desc: "Visitors whose CRM lead is marked 'Converted'. Only as accurate as agents keep lead statuses.",
        },
      ]
    : [];

  const trackedShare = t ? pct(t.tracked + t.backfilled, t.visitors) : null;
  const filterEntries = Object.entries(filters) as [FilterDimension, string][];
  const canDrill = !!DRILL_NEXT[group] && group !== "source_medium" && group !== "partner";

  return (
    <div className="flex flex-col gap-6 sm:gap-8 max-w-6xl">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight">Funnel &amp; Marketing Analytics</h1>
          <p className="text-xs text-white/50 mt-1 max-w-2xl">
            Follows the visitors who <strong className="text-white/70">first arrived</strong> in the selected dates and shows
            how far each campaign, ad and source took them. All rates are shares of the same people.
          </p>
        </div>
        <button
          onClick={() => setShowHelp((v) => !v)}
          className="flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-2 text-[11px] text-white/60 hover:text-white"
        >
          <Info className="h-3.5 w-3.5" /> How these numbers work
        </button>
      </div>

      {showHelp && <HowItWorks />}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.03] p-1">
          {([7, 30, 90, null] as const).map((d) => (
            <button
              key={String(d)}
              onClick={() => applyPreset(d)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                preset === d ? "bg-amber-400/15 text-amber-300" : "text-white/50 hover:text-white"
              }`}
            >
              {d === null ? "All time" : `${d} days`}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="mkt-from" className="text-[11px] text-white/50">From</label>
          <input
            id="mkt-from"
            type="date"
            value={range.from}
            max={range.to || undefined}
            onChange={(e) => {
              setPreset("custom");
              setRange((r) => ({ ...r, from: e.target.value }));
            }}
            className="rounded-lg border border-white/10 bg-white/5 py-1.5 px-2.5 text-[11px] text-white focus:border-amber-400/50 focus:outline-none [color-scheme:dark]"
          />
          <label htmlFor="mkt-to" className="text-[11px] text-white/50">To</label>
          <input
            id="mkt-to"
            type="date"
            value={range.to}
            min={range.from || undefined}
            onChange={(e) => {
              setPreset("custom");
              setRange((r) => ({ ...r, to: e.target.value }));
            }}
            className="rounded-lg border border-white/10 bg-white/5 py-1.5 px-2.5 text-[11px] text-white focus:border-amber-400/50 focus:outline-none [color-scheme:dark]"
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-white/50">Credit</span>
          <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.03] p-1">
            {(["first", "last"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setModel(m)}
                title={
                  m === "first"
                    ? "Credit the campaign that first brought the visitor (paid clicks and partner QR scans can override an earlier direct visit). Same as the CRM."
                    : "Credit the most recent tagged link or external site the visitor arrived from."
                }
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                  model === m ? "bg-amber-400/15 text-amber-300" : "text-white/50 hover:text-white"
                }`}
              >
                {m === "first" ? "First touch" : "Last touch"}
              </button>
            ))}
          </div>
        </div>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-amber-400" aria-label="Loading" />}
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      {!report && !error && (
        <div className="flex flex-col items-center justify-center py-24 text-white/40 gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-amber-400" />
          <span className="text-xs">Computing report…</span>
        </div>
      )}

      {report && t && (
        <div className={`flex flex-col gap-6 sm:gap-8 transition-opacity ${loading ? "opacity-60" : ""}`}>
          {/* Data coverage */}
          {(t.untracked > 0 || t.backfilled > 0) && (
            <div className="flex items-start gap-3 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-4 text-xs leading-relaxed text-white/70">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <strong className="text-white">Campaign data covers {fmtPct(trackedShare, 0)} of these visitors.</strong>{" "}
                {t.untracked > 0 && (
                  <>
                    {t.untracked.toLocaleString()} arrived before campaign tracking was stored
                    {report.tracking_since ? ` (live since ${fmtDate(report.tracking_since)})` : ""} and show as
                    &ldquo;Not tracked&rdquo;.{" "}
                  </>
                )}
                {t.backfilled > 0 && (
                  <>
                    {t.backfilled.toLocaleString()} were recovered from CRM lead records. Only visitors who tried on could be
                    recovered, so for older dates the try-on rate per campaign is overstated; sign-in and conversion rates
                    are still reliable.
                  </>
                )}
              </div>
            </div>
          )}

          {/* Funnel */}
          <section className="flex flex-col gap-3">
            <SectionTitle title="Funnel" hint={filterEntries.length ? "Filtered — see breakdown below" : undefined} />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
              {stages.map((st, i) => {
                const step = st.prev === null ? null : pct(st.count, st.prev);
                const overall = pct(st.count, t.visitors);
                return (
                  <div key={st.name} className="flex flex-col gap-2 rounded-2xl border border-white/8 bg-white/[0.03] p-4">
                    <div className="flex items-center gap-2">
                      <span className="flex h-6 w-6 items-center justify-center rounded-md bg-amber-400/15 text-[10px] font-bold text-amber-300">
                        {i + 1}
                      </span>
                      <span className="text-xs font-semibold text-white">{st.name}</span>
                    </div>
                    <span className="text-2xl font-bold tabular-nums text-white">{st.count.toLocaleString()}</span>
                    <div className="h-1.5 w-full rounded-full bg-white/5">
                      <div
                        className="h-1.5 rounded-full bg-amber-400"
                        style={{ width: `${Math.max(overall ?? 0, st.count > 0 ? 1 : 0)}%` }}
                      />
                    </div>
                    <div className="flex flex-col text-[11px] leading-snug text-white/50">
                      {step !== null && (
                        <span>
                          <strong className="text-emerald-400">{fmtPct(step)}</strong> of previous step
                        </span>
                      )}
                      {i > 0 && <span>{fmtPct(overall, 2)} of visitors</span>}
                    </div>
                    <p className="mt-auto text-[10px] leading-relaxed text-white/35">{st.desc}</p>
                  </div>
                );
              })}
            </div>

            {/* Side metrics */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <Stat
                label="Showed buying intent"
                value={t.intent.toLocaleString()}
                sub={`${fmtPct(pct(t.intent, t.visitors))} of visitors`}
                hint="Clicked Book home trial or Shop this look, hit the stylist gate, asked to talk to an expert, or left contact details at a standee."
              />
              <Stat
                label="Try-ons per person"
                value={report.timing.avg_tryons_per_trier ? report.timing.avg_tryons_per_trier.toFixed(1) : "—"}
                sub="among those who tried on"
              />
              <Stat
                label="First visit → first try-on"
                value={fmtDuration(report.timing.median_min_to_tryon)}
                sub="median"
              />
              <Stat
                label="First try-on → sign-in"
                value={fmtDuration(report.timing.median_min_tryon_to_signin)}
                sub="median"
              />
              <Stat
                label="Came back another day"
                value={fmtPct(pct(report.timing.returned_later, report.timing.tried_on))}
                sub="of those who tried on, tried on again 1+ day later"
              />
            </div>
          </section>

          {/* Breakdown */}
          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <SectionTitle title="Where visitors come from" />
              <div className="flex items-center gap-2">
                <select
                  value={group}
                  onChange={(e) => setGroup(e.target.value as Dimension)}
                  className="rounded-lg border border-white/10 bg-white/5 py-1.5 px-2 text-[11px] text-white focus:outline-none [color-scheme:dark]"
                  aria-label="Group by"
                >
                  {DIMENSIONS.map((d) => (
                    <option key={d} value={d} className="bg-black">
                      Group by: {DIMENSION_LABELS[d]}
                    </option>
                  ))}
                </select>
                <button
                  onClick={exportCsv}
                  className="flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-[11px] text-white/70 hover:text-white"
                >
                  <Download className="h-3.5 w-3.5" /> CSV
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {TABS.map((tab) => (
                <button
                  key={tab.label}
                  onClick={() => selectTab(tab)}
                  className={`rounded-full border px-3 py-1 text-[11px] ${
                    group === tab.group
                      ? "border-amber-400/40 bg-amber-400/10 text-amber-300"
                      : "border-white/10 text-white/50 hover:text-white"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {filterEntries.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-white/40">Showing only:</span>
                {filterEntries.map(([dim, value]) => (
                  <span
                    key={dim}
                    className="flex items-center gap-1 rounded-full border border-white/15 bg-white/5 py-0.5 pl-2.5 pr-1 text-white/80"
                  >
                    {DIMENSION_LABELS[dim].replace(/ \(.*\)$/, "")}: <strong>{rowLabel(dim, value)}</strong>
                    <button
                      onClick={() => removeFilter(dim)}
                      className="rounded-full p-0.5 hover:bg-white/10"
                      aria-label={`Remove ${dim} filter`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                <button onClick={() => setFilters({})} className="text-white/40 hover:text-white/70">
                  Clear all
                </button>
              </div>
            )}

            <div className="overflow-x-auto rounded-2xl border border-white/8 bg-white/[0.02]">
              <table className="w-full min-w-[900px] text-left text-xs">
                <thead className="border-b border-white/8 text-[10px] uppercase tracking-wider text-white/40">
                  <tr>
                    <Th label={DIMENSION_LABELS[group]} k="k" sort={sort} setSort={setSort} align="left" />
                    <Th label="Visitors" k="visitors" sort={sort} setSort={setSort} />
                    <Th label="Tried on" k="tried_on" sort={sort} setSort={setSort} />
                    <Th label="Try-on %" k="try_rate" sort={sort} setSort={setSort} />
                    <Th label="Signed in" k="signed_in" sort={sort} setSort={setSort} />
                    <Th label="Sign-in %" k="signin_rate" sort={sort} setSort={setSort} title="Signed in ÷ visitors" />
                    <Th label="Intent" k="intent" sort={sort} setSort={setSort} />
                    <Th label="Contacted" k="contacted" sort={sort} setSort={setSort} />
                    <Th label="Converted" k="converted" sort={sort} setSort={setSort} />
                    <Th label="Conv. %" k="conv_rate" sort={sort} setSort={setSort} title="Converted ÷ signed in" />
                    <th className="px-3 py-2.5 font-semibold">Lead outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedRows.length === 0 && (
                    <tr>
                      <td colSpan={11} className="px-3 py-10 text-center text-white/40">
                        No visitors match this range and filter.
                      </td>
                    </tr>
                  )}
                  {sortedRows.map((r) => {
                    const low = r.visitors < LOW_SAMPLE;
                    const rateCls = low ? "text-white/30" : "text-white/80";
                    return (
                      <tr
                        key={r.k}
                        onClick={canDrill ? () => drill(r) : undefined}
                        className={`border-b border-white/5 last:border-0 ${
                          canDrill ? "cursor-pointer hover:bg-white/[0.04]" : ""
                        }`}
                      >
                        <td className="max-w-[280px] px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            {group === "channel" && colorSlots[r.k] !== undefined && (
                              <span
                                className="inline-block h-2 w-2 shrink-0 rounded-full"
                                style={{ background: SERIES_COLORS[colorSlots[r.k]] }}
                                aria-hidden
                              />
                            )}
                            <span className="truncate font-medium text-white" title={r.k}>
                              {rowLabel(group, r.k)}
                            </span>
                            {canDrill && <ChevronRight className="h-3 w-3 shrink-0 text-white/30" />}
                          </div>
                          {low && <div className="text-[10px] text-white/30">small sample — rates unreliable</div>}
                        </td>
                        <Td>{r.visitors.toLocaleString()}</Td>
                        <Td>{r.tried_on.toLocaleString()}</Td>
                        <Td className={rateCls}>{fmtPct(pct(r.tried_on, r.visitors))}</Td>
                        <Td>{r.signed_in.toLocaleString()}</Td>
                        <Td className={rateCls}>{fmtPct(pct(r.signed_in, r.visitors))}</Td>
                        <Td>{r.intent.toLocaleString()}</Td>
                        <Td>{r.contacted.toLocaleString()}</Td>
                        <Td>{r.converted.toLocaleString()}</Td>
                        <Td className={rateCls}>{fmtPct(pct(r.converted, r.signed_in))}</Td>
                        <td className="px-3 py-2.5">
                          <OutcomeBar row={r} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-white/35">
              <span>
                {canDrill ? "Click a row to drill down. " : ""}
                {report.row_count > report.rows.length
                  ? `Showing the top ${report.rows.length} of ${report.row_count} rows — CSV has all.`
                  : `${report.row_count} rows.`}
              </span>
              <OutcomeLegend />
            </div>
          </section>

          {/* Trend */}
          <section className="flex flex-col gap-3 rounded-2xl border border-white/8 bg-white/[0.02] p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SectionTitle
                title={`Daily ${TREND_METRICS.find((m) => m.key === trendMetric)?.label.toLowerCase()} by ${DIMENSION_LABELS[
                  group
                ]
                  .replace(/ \(.*\)$/, "")
                  .toLowerCase()}`}
                hint="By day of first visit. Top 5 shown, the rest grouped."
              />
              <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.03] p-1">
                {TREND_METRICS.map((m) => (
                  <button
                    key={m.key}
                    onClick={() => setTrendMetric(m.key)}
                    className={`rounded-md px-2 py-1 text-[11px] ${
                      trendMetric === m.key ? "bg-white/10 text-white" : "text-white/50 hover:text-white"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
            <MarketingTrendChart
              days={trend.days}
              series={trend.series}
              metricLabel={TREND_METRICS.find((m) => m.key === trendMetric)?.label ?? ""}
            />
          </section>

          {/* Products */}
          <section className="flex flex-col gap-3">
            <SectionTitle
              title="Most tried products"
              hint={filterEntries.length ? "For the filtered visitors above" : "For all visitors in range — filter by a campaign to compare"}
            />
            <div className="overflow-x-auto rounded-2xl border border-white/8 bg-white/[0.02]">
              <table className="w-full min-w-[600px] text-left text-xs">
                <thead className="border-b border-white/8 text-[10px] uppercase tracking-wider text-white/40">
                  <tr>
                    <th className="px-3 py-2.5 font-semibold">Product</th>
                    <th className="px-3 py-2.5 text-right font-semibold">People who tried it</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Try-ons</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Of them signed in</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Of them converted</th>
                  </tr>
                </thead>
                <tbody>
                  {report.products.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-3 py-8 text-center text-white/40">No catalogue try-ons.</td>
                    </tr>
                  )}
                  {report.products.map((p) => (
                    <tr key={p.product_id} className="border-b border-white/5 last:border-0">
                      <td className="px-3 py-2.5 font-medium text-white">{p.name ?? "Deleted product"}</td>
                      <Td>{p.people.toLocaleString()}</Td>
                      <Td>{p.tryons.toLocaleString()}</Td>
                      <Td>
                        {p.signed_in.toLocaleString()}{" "}
                        <span className="text-white/40">({fmtPct(pct(p.signed_in, p.people), 0)})</span>
                      </Td>
                      <Td>
                        {p.converted.toLocaleString()}{" "}
                        <span className="text-white/40">({fmtPct(pct(p.converted, p.people), 1)})</span>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

// ── small components ─────────────────────────────────────────────────────────

function SectionTitle({ title, hint }: { title: string; hint?: string }) {
  return (
    <div>
      <h2 className="text-xs font-bold uppercase tracking-wider text-white">{title}</h2>
      {hint && <p className="mt-0.5 text-[11px] text-white/40">{hint}</p>}
    </div>
  );
}

function Stat({ label, value, sub, hint }: { label: string; value: string; sub?: string; hint?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-white/8 bg-white/[0.02] p-3" title={hint}>
      <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-white/40">
        {label}
        {hint && <Info className="h-3 w-3" />}
      </span>
      <span className="text-lg font-bold tabular-nums text-white">{value}</span>
      {sub && <span className="text-[10px] leading-snug text-white/40">{sub}</span>}
    </div>
  );
}

function Th({
  label,
  k,
  sort,
  setSort,
  align = "right",
  title,
}: {
  label: string;
  k: SortKey;
  sort: { key: SortKey; desc: boolean };
  setSort: (s: { key: SortKey; desc: boolean }) => void;
  align?: "left" | "right";
  title?: string;
}) {
  const active = sort.key === k;
  return (
    <th className={`px-3 py-2.5 font-semibold ${align === "right" ? "text-right" : ""}`} title={title}>
      <button
        onClick={() => setSort({ key: k, desc: active ? !sort.desc : k !== "k" })}
        className={`inline-flex items-center gap-0.5 uppercase tracking-wider ${active ? "text-amber-300" : "hover:text-white/70"}`}
      >
        {label}
        {active && <ChevronDown className={`h-3 w-3 ${sort.desc ? "" : "rotate-180"}`} />}
      </button>
    </th>
  );
}

function Td({ children, className = "text-white/80" }: { children: React.ReactNode; className?: string }) {
  return <td className={`px-3 py-2.5 text-right tabular-nums ${className}`}>{children}</td>;
}

/** Lead status mix: converted / qualified / contacted / lost / still new. */
const OUTCOME = [
  { key: "converted", label: "Converted", color: "#00a888" },
  { key: "qualified", label: "Qualified", color: "#338ced" },
  { key: "contacted", label: "Contacted", color: "#d28e05" },
  { key: "lost", label: "Lost", color: "#e24d8b" },
  { key: "new", label: "Not contacted yet", color: "rgba(255,255,255,0.15)" },
] as const;

function outcomeParts(r: ReportRow): Record<(typeof OUTCOME)[number]["key"], number> {
  return {
    converted: r.converted,
    qualified: r.qualified - r.converted,
    contacted: r.contacted - r.qualified - r.lost,
    lost: r.lost,
    new: r.leads - r.contacted,
  };
}

function OutcomeBar({ row }: { row: ReportRow }) {
  if (row.leads === 0) return <span className="text-[10px] text-white/25">no leads</span>;
  const parts = outcomeParts(row);
  const tip = OUTCOME.map((o) => `${o.label}: ${parts[o.key]}`).join(" · ");
  return (
    <div className="flex h-2 w-28 gap-[2px] overflow-hidden rounded-full" title={`${row.leads} leads — ${tip}`}>
      {OUTCOME.map((o) =>
        parts[o.key] > 0 ? (
          <div key={o.key} style={{ flexGrow: parts[o.key], background: o.color }} className="h-full first:rounded-l-full last:rounded-r-full" />
        ) : null
      )}
    </div>
  );
}

function OutcomeLegend() {
  return (
    <span className="flex flex-wrap items-center gap-3">
      Lead outcome:
      {OUTCOME.map((o) => (
        <span key={o.key} className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-full" style={{ background: o.color }} />
          {o.label}
        </span>
      ))}
    </span>
  );
}

function HowItWorks() {
  return (
    <div className="grid gap-4 rounded-2xl border border-white/8 bg-white/[0.03] p-5 text-[11px] leading-relaxed text-white/60 sm:grid-cols-2">
      <div>
        <h3 className="mb-1 text-xs font-semibold text-white">Cohort counting</h3>
        <p>
          The date range picks <em>who</em> is counted: everyone whose first visit (new device/browser) falls in it. Their
          later try-ons, sign-ins and CRM outcomes count even if they happen after the range ends — so recent ranges keep
          growing for a few days, and a campaign is judged on everyone it brought in.
        </p>
      </div>
      <div>
        <h3 className="mb-1 text-xs font-semibold text-white">Attribution</h3>
        <p>
          <strong className="text-white/80">First touch</strong> credits the link that first brought the visitor (utm_*,
          ad ids, click ids, referrer). A later paid-ad click replaces an untagged first visit, and a partner salon QR scan
          beats any earlier touch — the same rule the CRM uses. <strong className="text-white/80">Last touch</strong> credits
          the most recent tagged link or external site instead.
        </p>
      </div>
      <div>
        <h3 className="mb-1 text-xs font-semibold text-white">Channels</h3>
        <p>
          Tagged links are grouped by utm_source / utm_medium (e.g. medium <code>paid</code> + source <code>facebook</code> →
          Paid social; <code>ho_connect</code> → Partner salon). Untagged visits are grouped by referring site: Google → Organic
          search, Instagram/Facebook → Organic social, WhatsApp → WhatsApp/SMS, no referrer → Direct. Standee sessions are
          always &ldquo;In-store standee&rdquo;.
        </p>
      </div>
      <div>
        <h3 className="mb-1 text-xs font-semibold text-white">Limits</h3>
        <p>
          A visitor is one device/browser: the same person on phone and laptop counts twice. Visitors from before campaign
          tracking was stored show as &ldquo;Not tracked&rdquo;, except those recovered from CRM leads. Contacted/converted
          depend on agents updating lead status in the CRM. Rates on fewer than {LOW_SAMPLE} visitors are greyed out.
        </p>
      </div>
      <div className="sm:col-span-2 text-white/40">
        Channel keys: {Object.values(CHANNEL_LABELS).join(" · ")}
      </div>
    </div>
  );
}
