/**
 * lib/attribution-store.ts
 *
 * Mirrors the visitor's attribution cookies (lib/attribution.ts) onto their
 * device_sessions row, so the admin marketing report can tie every visit,
 * try-on, sign-in and lead back to the campaign that brought it in.
 *
 * The browser decides what the touches are (first-touch rules, last-touch
 * rule); the server only copies them. That keeps the database and the CRM —
 * which receives the same ho_attr cookie — in agreement.
 *
 * Called on the requests every visitor makes (session create/status, generate,
 * sign-in). Each call is a single conditional UPDATE that matches no row when
 * the stored touches are already current, so the common case costs one
 * indexed no-op write and no read.
 */

import type { NextRequest } from "next/server";
import { after } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/server";
import { readAttributionTouches, type Attribution } from "@/lib/attribution";

/** PostgREST `or` filter values containing `.` or `:` must be double-quoted. */
function q(value: string): string {
  return `"${value.replace(/"/g, "")}"`;
}

export async function syncSessionAttribution(
  sessionId: string,
  touches: { first: Attribution | null; last: Attribution | null }
): Promise<void> {
  const { first } = touches;
  if (!first) return; // never overwrite stored attribution with nothing
  const last = touches.last ?? first;

  try {
    const { error } = await supabaseAdmin
      .from("device_sessions")
      .update({
        first_touch: first,
        last_touch: last,
        first_touch_at: first.landed_at,
        last_touch_at: last.landed_at,
      })
      .eq("id", sessionId)
      .or(
        [
          "first_touch_at.is.null",
          "last_touch_at.is.null",
          `first_touch_at.neq.${q(first.landed_at)}`,
          `last_touch_at.neq.${q(last.landed_at)}`,
        ].join(",")
      );
    if (error) console.error("[attribution-store] sync failed:", error.message);
  } catch (err) {
    console.error("[attribution-store] sync failed:", err);
  }
}

/**
 * Read the cookies now (the request is gone by the time `after` runs) and
 * write once the response has been sent. Never delays or fails the request.
 */
export function syncSessionAttributionAfter(request: NextRequest, sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const touches = readAttributionTouches(request);
  if (!touches.first) return;
  after(() => syncSessionAttribution(sessionId, touches));
}
