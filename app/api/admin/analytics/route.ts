/**
 * GET /api/admin/analytics
 *
 * Cohort funnel + marketing attribution report. Thin wrapper over the
 * marketing_report() RPC (supabase/migrations/20261203000001_marketing_attribution.sql),
 * which does all aggregation in Postgres.
 *
 * Query:
 *   dateFrom, dateTo   YYYY-MM-DD in REPORTING_TIMEZONE — the cohort is the
 *                      visitors whose FIRST visit falls in this range
 *   model              first | last   (attribution model, default first)
 *   group              a Dimension    (default channel)
 *   f.<dimension>      drill-down filters, e.g. f.channel=paid_social
 *   format=csv         download the grouped rows as CSV
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/admin-auth";
import { endOfDayIso, REPORTING_TIMEZONE, startOfDayIso } from "@/lib/date-range";
import {
  DIMENSIONS,
  DIMENSION_LABELS,
  FILTER_DIMENSIONS,
  pct,
  rowLabel,
  type MarketingReport,
} from "@/lib/marketing";

const querySchema = z.object({
  model: z.enum(["first", "last"]).default("first"),
  group: z.enum(DIMENSIONS).default("channel"),
});

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  // Neutralise spreadsheet formula injection from attacker-controlled UTM values.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function rate(a: number, b: number): string {
  const v = pct(a, b);
  return v === null ? "" : v.toFixed(1);
}

export async function GET(request: NextRequest) {
  const admin = await requireAdmin(["super_admin", "content_manager"]);
  if (admin instanceof NextResponse) return admin;

  try {
    const params = new URL(request.url).searchParams;
    const parsed = querySchema.safeParse({
      model: params.get("model") || undefined,
      group: params.get("group") || undefined,
    });
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid model or group." }, { status: 400 });
    }
    const { model, group } = parsed.data;

    const filters: Record<string, string> = {};
    for (const dim of FILTER_DIMENSIONS) {
      const value = params.get(`f.${dim}`);
      if (value !== null && value.length <= 500) filters[dim] = value;
    }

    const isCsv = params.get("format") === "csv";

    const { data, error } = await supabaseAdmin.rpc("marketing_report", {
      p_from: startOfDayIso(params.get("dateFrom")?.trim()),
      p_to: endOfDayIso(params.get("dateTo")?.trim()),
      p_model: model,
      p_group: group,
      p_filters: filters,
      p_tz: REPORTING_TIMEZONE,
      p_limit: isCsv ? 5000 : 300,
    });

    if (error) {
      console.error("[/api/admin/analytics] RPC error:", error.message);
      const missing = /marketing_report|function .* does not exist/i.test(error.message);
      return NextResponse.json(
        {
          error: missing
            ? "The marketing report isn't installed yet. Apply migration 20261203000001_marketing_attribution.sql."
            : "Failed to compute the marketing report.",
        },
        { status: 500 }
      );
    }

    const report = data as MarketingReport;

    if (!isCsv) return NextResponse.json(report);

    const header = [
      DIMENSION_LABELS[group],
      "Visitors",
      "Tried on",
      "Try-on rate %",
      "Total try-ons",
      "Signed in",
      "Sign-in rate % (of visitors)",
      "Sign-in rate % (of tried on)",
      "Buying intent",
      "Leads",
      "Contacted",
      "Qualified",
      "Converted",
      "Lost",
      "Conversion % (of signed in)",
      "Conversion % (of visitors)",
    ];
    const lines = [header.map(csvCell).join(",")];
    for (const r of report.rows) {
      lines.push(
        [
          rowLabel(group, r.k),
          r.visitors,
          r.tried_on,
          rate(r.tried_on, r.visitors),
          r.tryons,
          r.signed_in,
          rate(r.signed_in, r.visitors),
          rate(r.signed_in, r.tried_on),
          r.intent,
          r.leads,
          r.contacted,
          r.qualified,
          r.converted,
          r.lost,
          rate(r.converted, r.signed_in),
          rate(r.converted, r.visitors),
        ]
          .map(csvCell)
          .join(",")
      );
    }

    const stamp = new Date().toISOString().slice(0, 10);
    return new NextResponse(lines.join("\n"), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="marketing-${group}-${model}-touch-${stamp}.csv"`,
      },
    });
  } catch (err) {
    console.error("[/api/admin/analytics] Error:", err);
    return NextResponse.json({ error: "Failed to compute the marketing report." }, { status: 500 });
  }
}
