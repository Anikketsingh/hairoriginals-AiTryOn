/**
 * lib/marketing.ts
 *
 * Shared vocabulary for the marketing / funnel report: the dimensions it can
 * group by, channel labels, and the shape returned by the marketing_report()
 * RPC (supabase/migrations/20261203000001_marketing_attribution.sql).
 * Browser-safe — imported by both the admin page and its API route.
 */

export const DIMENSIONS = [
  "channel",
  "source",
  "medium",
  "source_medium",
  "campaign",
  "content",
  "term",
  "campaign_id",
  "adset_id",
  "ad_id",
  "landing_path",
  "referrer",
  "partner",
  "kiosk",
] as const;

export type Dimension = (typeof DIMENSIONS)[number];

/** Dimensions that can also be used as drill-down filters. */
export const FILTER_DIMENSIONS = DIMENSIONS.filter(
  (d): d is Exclude<Dimension, "source_medium" | "partner"> => d !== "source_medium" && d !== "partner"
);
export type FilterDimension = (typeof FILTER_DIMENSIONS)[number];

export const DIMENSION_LABELS: Record<Dimension, string> = {
  channel: "Channel",
  source: "Source (utm_source)",
  medium: "Medium (utm_medium)",
  source_medium: "Source / Medium",
  campaign: "Campaign (utm_campaign)",
  content: "Ad / Content (utm_content)",
  term: "Keyword (utm_term)",
  campaign_id: "Meta campaign ID",
  adset_id: "Ad set ID",
  ad_id: "Ad ID",
  landing_path: "Landing page",
  referrer: "Referring site",
  partner: "Partner salon",
  kiosk: "Standee",
};

/** Clicking a row drills one level down this path. */
export const DRILL_NEXT: Partial<Record<Dimension, Dimension>> = {
  channel: "source",
  source: "campaign",
  medium: "campaign",
  campaign: "content",
  content: "ad_id",
  campaign_id: "adset_id",
  adset_id: "ad_id",
};

export const CHANNEL_LABELS: Record<string, string> = {
  paid_social: "Paid social (Meta / Instagram ads)",
  paid_search: "Paid search (Google ads)",
  paid_other: "Paid – other",
  organic_social: "Organic social",
  organic_search: "Organic search",
  influencer: "Influencer",
  email: "Email",
  messaging: "WhatsApp / SMS",
  partner: "HO Connect partner salon",
  standee: "In-store standee",
  brand_site: "HairOriginals website",
  referral: "Other websites",
  offline: "QR / print / offline",
  other_campaign: "Other tagged campaign",
  direct: "Direct (no source)",
  not_tracked: "Not tracked (before attribution)",
};

export interface FunnelCounts {
  visitors: number;
  tried_on: number;
  tryons: number;
  signed_in: number;
  intent: number;
  leads: number;
  contacted: number;
  qualified: number;
  converted: number;
  lost: number;
}

export interface ReportRow extends FunnelCounts {
  k: string;
  backfilled: number;
}

export interface TrendPoint {
  day: string;
  k: string;
  visitors: number;
  tried_on: number;
  signed_in: number;
  intent: number;
  converted: number;
}

export interface MarketingReport {
  totals: FunnelCounts & { tracked: number; backfilled: number; untracked: number };
  timing: {
    median_min_to_tryon: number | null;
    median_min_to_signin: number | null;
    median_min_tryon_to_signin: number | null;
    avg_tryons_per_trier: number | null;
    returned_later: number;
    tried_on: number;
  };
  rows: ReportRow[];
  row_count: number;
  trend: TrendPoint[];
  products: {
    product_id: string;
    name: string | null;
    tryons: number;
    people: number;
    signed_in: number;
    converted: number;
  }[];
  tracking_since: string | null;
}

/** Human label for a grouped value. */
export function rowLabel(dimension: Dimension, key: string): string {
  if (key === "(other)") return "All others";
  if (dimension === "channel") return CHANNEL_LABELS[key] ?? key;
  if (key === "(none)") return "(not set)";
  return key;
}

/** a / b as a percentage, or null when b is 0. */
export function pct(a: number, b: number): number | null {
  return b > 0 ? (a / b) * 100 : null;
}
