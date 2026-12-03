"use client";

/**
 * components/AttributionCapture.tsx
 *
 * Records how the visitor arrived (utm_*, campaign/ad ids, click ids, referrer,
 * landing URL) into the first- and last-touch cookies read by lib/attribution.ts. Mounted
 * once in the customer layout; renders nothing.
 *
 * Why the URL is read during render rather than in the effect: React runs child
 * effects before parent effects, and the step-sync effect in
 * app/(customer)/page.tsx rewrites the URL via pushState. A layout-level effect
 * would therefore run *after* the funnel had already replaced the landing URL.
 * Reading in a useState initializer captures it on the very first render pass,
 * before any effect anywhere has run.
 */

import { useState } from "react";
import { captureClientAttribution, parseAttribution } from "@/lib/attribution";

/**
 * The cookie write also happens in the initializer, not an effect. The server
 * mirrors these cookies onto the visitor's device session (lib/attribution-store.ts)
 * from the very first API call — useSession's POST /api/sessions, fired from
 * an effect. An effect here would run after it (parent effects run last), so
 * a brand-new visitor's session would be created without its campaign. The
 * write is idempotent, so React re-running the initializer is harmless.
 */
export default function AttributionCapture() {
  useState(() => {
    if (typeof window === "undefined") return null;
    const landing = parseAttribution(window.location.search, document.referrer, window.location.href);
    captureClientAttribution(landing);
    return null;
  });

  return null;
}
