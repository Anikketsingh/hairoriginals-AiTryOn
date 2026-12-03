/**
 * lib/attribution.ts
 *
 * First-touch marketing attribution — how a visitor found the try-on app.
 *
 * The params only exist on the landing URL, but the lead they belong to may not
 * be created for days (a guest tries on, leaves, comes back, signs in). We store
 * nothing in our own database, so the value has to survive client-side in the
 * meantime: a first-party cookie, which the browser then replays on every
 * request to our API for free — including /api/generate, the highest-volume
 * lead path. From there it rides the existing integration_events outbox out to
 * the CRM (see lib/webhooks/crm-payload.ts), and is mirrored onto the visitor's
 * device_sessions row (lib/attribution-store.ts) for the admin marketing report.
 *
 * Two cookies:
 *   ho_attr       first touch (with the upgrade rules in shouldReplace) — what
 *                 the CRM receives and what the report credits by default.
 *   ho_attr_last  most recent non-direct arrival — the report's "last touch"
 *                 model. Never sent to the CRM.
 *
 * Isomorphic: the parse/serialize helpers run in both places, and each side has
 * its own read/write accessors. Follows the NextRequest cookie convention
 * already used in lib/device-cookie.ts (the `next/server` import is type-only,
 * so this file still bundles for the browser).
 */

import type { NextRequest, NextResponse } from "next/server";

export const ATTR_COOKIE = "ho_attr";
export const LAST_ATTR_COOKIE = "ho_attr_last";

/** 90 days — matches Meta's click-attribution window. */
const MAX_AGE_SECONDS = 60 * 60 * 24 * 90;

/**
 * When the stored touch carries no campaign data (a direct or organic arrival)
 * and the visitor later clicks an ad, let the ad win. Strict first-touch would
 * permanently credit anyone who ever browsed organically to "direct", making
 * every subsequent ad click invisible to the CRM. Set to false for strict
 * first-touch.
 */
const ALLOW_PAID_UPGRADE = true;

/**
 * utm_source on the QR codes and links that HO Connect (HairOriginals' salon
 * partner app) gives each partner. Those links also carry
 * utm_campaign=<partner code> (e.g. HOC00042) and utm_content=<salon name>.
 * Must match TRYON_UTM_SOURCE in HO Connect's packages/shared/src/tryon.ts.
 */
export const PARTNER_UTM_SOURCE = "ho_connect";

/** Did this visit come from an HO Connect partner's QR code or link? */
export function isPartnerReferral(attr: Attribution | null | undefined): boolean {
  return attr?.utm_source === PARTNER_UTM_SOURCE;
}

/** Query params we lift off the landing URL, in payload order. */
export const PARAM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "campaign_id",
  "ad_id",
  "adset_id",
  "fbclid",
  "gclid",
  "ttclid",
  "msclkid",
] as const;

export type AttributionParam = (typeof PARAM_KEYS)[number];

export interface Attribution extends Partial<Record<AttributionParam, string>> {
  /** Full landing URL including query string, hash stripped. */
  landing_url?: string;
  /** Just the path portion, for grouping (e.g. "/"). */
  landing_path?: string;
  /** document.referrer at landing — "" for a direct hit, so absent here. */
  referrer?: string;
  landed_at: string;
  /**
   * True when the arrival carried at least one campaign or click identifier
   * (i.e. a tagged marketing link rather than a bare direct/organic visit).
   * Drives the upgrade rule above.
   */
  paid: boolean;
}

/** A single param value longer than this is a mistake or an attack — clamp it. */
const MAX_VALUE_LENGTH = 500;
/** Keep the serialized cookie well inside the 4 KB per-cookie browser limit. */
const MAX_COOKIE_BYTES = 3500;

function clamp(value: string): string {
  return value.slice(0, MAX_VALUE_LENGTH);
}

/**
 * Build an Attribution from a landing URL's parts. Pure — no globals — so both
 * the browser capture and the tests can call it.
 */
export function parseAttribution(search: string, referrer: string, url: string): Attribution {
  const params = new URLSearchParams(search);

  const attr: Attribution = { landed_at: new Date().toISOString(), paid: false };

  for (const key of PARAM_KEYS) {
    const raw = params.get(key);
    if (raw && raw.trim()) {
      attr[key] = clamp(raw.trim());
      attr.paid = true;
    }
  }

  // Hash carries the funnel step (see app/(customer)/page.tsx), not attribution.
  const hashIndex = url.indexOf("#");
  const cleanUrl = hashIndex === -1 ? url : url.slice(0, hashIndex);
  if (cleanUrl) attr.landing_url = clamp(cleanUrl);

  try {
    attr.landing_path = new URL(cleanUrl).pathname;
  } catch {
    // Relative or malformed URL — the full string is still useful on its own.
  }

  if (referrer && referrer.trim()) attr.referrer = clamp(referrer.trim());

  return attr;
}

/**
 * Should `next` replace what we already stored? First-touch wins, except that:
 * - a campaign-tagged arrival may upgrade an untagged one (see ALLOW_PAID_UPGRADE);
 * - a partner salon's QR beats any earlier non-partner touch. Scanning it is a
 *   deliberate, in-person referral, and the salon is paid on these leads, so
 *   an ad the customer clicked weeks ago must not take the credit. Between two
 *   partners the first keeps it, as in HO Connect itself.
 */
export function shouldReplace(existing: Attribution | null, next: Attribution): boolean {
  if (!existing) return true;
  if (isPartnerReferral(next)) return !isPartnerReferral(existing);
  return ALLOW_PAID_UPGRADE && !existing.paid && next.paid;
}

/**
 * Should this arrival become the last touch? Any tagged link, or a referral
 * from another site. A bare reload or a click from one of our own pages is
 * not a new marketing touch, so it never overwrites the last one.
 */
export function isMarketingTouch(attr: Attribution, currentHost: string): boolean {
  if (attr.paid) return true;
  if (!attr.referrer) return false;
  try {
    return new URL(attr.referrer).host !== currentHost;
  } catch {
    return false;
  }
}

/**
 * Rebuild an Attribution from untrusted JSON (a cookie the visitor can edit),
 * keeping only known keys as clamped strings. Null if it has no valid
 * landed_at — that timestamp is what the server keys its writes on.
 */
export function sanitizeAttribution(raw: unknown): Attribution | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const landedAt = typeof src.landed_at === "string" ? Date.parse(src.landed_at) : NaN;
  if (!Number.isFinite(landedAt)) return null;

  const out: Attribution = { landed_at: new Date(landedAt).toISOString(), paid: false };
  for (const key of PARAM_KEYS) {
    const value = src[key];
    if (typeof value === "string" && value.trim()) {
      out[key] = clamp(value.trim());
      out.paid = true;
    }
  }
  for (const key of ["landing_url", "landing_path", "referrer"] as const) {
    const value = src[key];
    if (typeof value === "string" && value.trim()) out[key] = clamp(value.trim());
  }
  return out;
}

/** Serialize for the cookie jar, or null if it can't be made to fit. */
export function serializeAttribution(attr: Attribution): string | null {
  let encoded = encodeURIComponent(JSON.stringify(attr));
  if (encoded.length <= MAX_COOKIE_BYTES) return encoded;

  // Too big for one cookie. Shed the two free-text fields — the campaign ids
  // are the part the CRM actually reports on.
  const trimmed: Attribution = { ...attr };
  delete trimmed.referrer;
  encoded = encodeURIComponent(JSON.stringify(trimmed));
  if (encoded.length <= MAX_COOKIE_BYTES) return encoded;

  delete trimmed.landing_url;
  encoded = encodeURIComponent(JSON.stringify(trimmed));
  return encoded.length <= MAX_COOKIE_BYTES ? encoded : null;
}

/** Parse a raw cookie value. Never throws — a corrupt cookie reads as absent. */
export function deserializeAttribution(raw: string | null | undefined): Attribution | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Attribution;
  } catch {
    return null;
  }
}

// ── server ──────────────────────────────────────────────────────────────────

/** First-touch attribution for this request, or null if the visitor has none. */
export function readAttributionCookie(request: NextRequest): Attribution | null {
  return deserializeAttribution(request.cookies.get(ATTR_COOKIE)?.value);
}

/** Both touches, sanitized for storage. `first` null means nothing to store. */
export function readAttributionTouches(request: NextRequest): {
  first: Attribution | null;
  last: Attribution | null;
} {
  return {
    first: sanitizeAttribution(readAttributionCookie(request)),
    last: sanitizeAttribution(deserializeAttribution(request.cookies.get(LAST_ATTR_COOKIE)?.value)),
  };
}

/**
 * Not used today — the browser writes this cookie, because document.referrer is
 * only available there. Kept as the counterpart to lib/device-cookie.ts for the
 * day a server-side capture point (proxy.ts) is added.
 */
export function setAttributionCookie(response: NextResponse, attr: Attribution): void {
  const value = serializeAttribution(attr);
  if (!value) return;
  response.cookies.set(ATTR_COOKIE, value, {
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  });
}

// ── browser ─────────────────────────────────────────────────────────────────

export function readClientAttribution(): Attribution | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${ATTR_COOKIE}=([^;]*)`));
  return deserializeAttribution(match?.[1]);
}

/**
 * Not httpOnly: this is written by page JS (document.referrer has no server-side
 * equivalent we trust), and it is marketing provenance rather than a credential
 * — nothing is authorized on the strength of it.
 */
export function writeClientAttribution(attr: Attribution, name: string = ATTR_COOKIE): void {
  if (typeof document === "undefined") return;
  const value = serializeAttribution(attr);
  if (!value) return;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${name}=${value}; Max-Age=${MAX_AGE_SECONDS}; Path=/; SameSite=Lax${secure}`;
}

/**
 * Record this page load's arrival in both cookies. Synchronous on purpose:
 * AttributionCapture calls it during the first render, so the cookies exist
 * before any effect (useSession's POST /api/sessions among them) sends a
 * request that the server mirrors them from.
 */
export function captureClientAttribution(landing: Attribution): void {
  if (typeof window === "undefined") return;
  if (shouldReplace(readClientAttribution(), landing)) writeClientAttribution(landing);
  if (isMarketingTouch(landing, window.location.host)) writeClientAttribution(landing, LAST_ATTR_COOKIE);
}
