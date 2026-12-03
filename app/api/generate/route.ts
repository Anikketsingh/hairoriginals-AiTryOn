import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getSessionByToken,
  getFunnelStage,
  consumeCredit,
} from "@/lib/funnel";
import { getLoginGateMessage, getAgentGateMessage, isAgentGateEnabled } from "@/lib/settings";
import { supabaseAdmin } from "@/lib/supabase/server";
import { enqueueGenerationJob } from "@/lib/jobs/runner";
import { getClientIp, checkGenerateRateLimit } from "@/lib/rate-limit";
import { recordAnalyticsEvent } from "@/lib/analytics";
import { maintenanceGuard } from "@/lib/maintenance";
import { readAttributionCookie } from "@/lib/attribution";
import { syncSessionAttributionAfter } from "@/lib/attribution-store";
import { getKioskContext, countKioskGenerationsToday } from "@/lib/kiosk-auth";
import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from "@/lib/types";

// Shape-only check — real enforcement (is this id actually attached to this
// product? is it active?) happens in the background job via
// resolveProductCustomizations, which re-reads from the DB. Capped at 8 so
// one request can't fan out into an unbounded join.
const customizationOptionIdsSchema = z.array(z.string().uuid()).max(8);

// Max invocation duration for the after()-scheduled background job (the Gemini
// call + one retry). Capped at 60 because the app runs on Vercel's Hobby plan,
// whose ceiling is 60s — a higher value (we previously set 120) is silently
// clamped there. NOTE: a slow Gemini call (up to ~90s, see
// GEMINI_CALL_TIMEOUT_MS in generation-queue.ts) can still exceed 60s and be
// killed on Hobby; the real fix for that is Vercel Pro (300s) or moving
// generation to a durable queue/worker.
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const closed = await maintenanceGuard(request);
    if (closed) return closed;

    const formData = await request.formData();

    // ── Extract inputs ──────────────────────────────────────────
    const personImage = formData.get("personImage") as File | null;
    const productImage = formData.get("productImage") as File | null;
    const sessionToken = formData.get("sessionToken") as string | null;
    const productId = formData.get("productId") as string | null;
    // Dev-only demo flag — the background job only honors it outside
    // production (see DEMO_MODE_ALLOWED in lib/generation-queue.ts).
    const demo = formData.get("demo") === "true";

    // Hair Colour / Hair Length selections — absent, empty, or unparseable
    // JSON fails open to "no customization" so this field can never break
    // the existing generate flow. A parseable-but-wrong-shaped array (bad
    // types, too many entries) is a real client bug, so that gets a 400.
    const customizationOptionIdsRaw = formData.get("customizationOptionIds") as string | null;
    let customizationOptionIds: string[] = [];
    if (customizationOptionIdsRaw && customizationOptionIdsRaw.trim() !== "") {
      let parsedJson: unknown;
      let isParseable = true;
      try {
        parsedJson = JSON.parse(customizationOptionIdsRaw);
      } catch {
        isParseable = false;
      }
      if (isParseable) {
        const result = customizationOptionIdsSchema.safeParse(parsedJson);
        if (!result.success) {
          return NextResponse.json(
            { error: "customizationOptionIds must be an array of up to 8 UUIDs." },
            { status: 400 }
          );
        }
        customizationOptionIds = result.data;
      }
    }

    if (!personImage || !productImage) {
      return NextResponse.json(
        { error: "Both person image and product image are required." },
        { status: 400 }
      );
    }

    // ── Validate file types ────────────────────────────────────
    const allowedTypes = ["image/png", "image/jpeg", "image/webp"];
    if (!allowedTypes.includes(personImage.type)) {
      return NextResponse.json(
        { error: `Invalid person image type: ${personImage.type}. Use PNG, JPEG, or WEBP.` },
        { status: 400 }
      );
    }
    if (!allowedTypes.includes(productImage.type)) {
      return NextResponse.json(
        { error: `Invalid product image type: ${productImage.type}. Use PNG, JPEG, or WEBP.` },
        { status: 400 }
      );
    }

    // ── Validate file sizes ────────────────────────────────────
    if (personImage.size > MAX_FILE_SIZE_BYTES) {
      return NextResponse.json(
        { error: `Person image exceeds the ${MAX_FILE_SIZE_MB}MB limit. Please use a smaller image.` },
        { status: 400 }
      );
    }
    if (productImage.size > MAX_FILE_SIZE_BYTES) {
      return NextResponse.json(
        { error: `Product image exceeds the ${MAX_FILE_SIZE_MB}MB limit. Please use a smaller image.` },
        { status: 400 }
      );
    }

    // ── Funnel gate check ──────────────────────────────────────
    let sessionId: string | null = null;
    let userId: string | null = null;
    let kioskId: string | null = null;

    if (sessionToken) {
      const session = await getSessionByToken(sessionToken);
      if (session) {
        sessionId = session.id;
        userId = session.user_id;
        kioskId = session.kiosk_id;
      }
    }

    // ── Kiosk visitor sessions: only usable from their own standee ──
    // A kiosk session carries kiosk_visitor credits; binding it to the
    // standee's device cookie stops its token being replayed from elsewhere.
    if (kioskId) {
      const kiosk = await getKioskContext(request);
      if (!kiosk || kiosk.id !== kioskId) {
        return NextResponse.json(
          { error: "This device is not registered as a kiosk.", code: "kiosk_unregistered" },
          { status: 401 }
        );
      }
      const usedToday = await countKioskGenerationsToday(kiosk.id);
      if (usedToday >= kiosk.config.dailyGenerationCap) {
        return NextResponse.json(
          { error: "This kiosk has reached its try-on limit for today.", code: "kiosk_daily_cap" },
          { status: 429 }
        );
      }
    }

    // ── Rate limit — per session once one exists, else per IP ─
    const rateLimitKey = sessionId ?? getClientIp(request);
    const allowed = await checkGenerateRateLimit(rateLimitKey);
    if (!allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please slow down and try again shortly." },
        { status: 429 }
      );
    }

    // Resolve funnel stage. Guests are always capped; the stage-3 agent gate
    // for signed-in users can be switched off from the admin dashboard
    // (agent_gate_enabled) without a deploy, restoring unlimited generations
    // for anyone who has signed in.
    const agentGateEnabled = await isAgentGateEnabled();
    const capEnforced = !userId || agentGateEnabled;

    const stage = sessionId
      ? await getFunnelStage(sessionId, userId)
      : 1;

    if (stage === 1) {
      await recordAnalyticsEvent("gate_shown", { gate: "login" }, sessionId, userId);
      const message = await getLoginGateMessage();
      return NextResponse.json(
        { gate: "login", message, stage: 1 },
        { status: 402 }
      );
    }

    if (stage === 3 && capEnforced) {
      await recordAnalyticsEvent("gate_shown", { gate: "agent" }, sessionId, userId);
      const message = await getAgentGateMessage();
      return NextResponse.json(
        { gate: "agent", message, stage: 3 },
        { status: 402 }
      );
    }

    // Every capped request (guests always, signed-in users unless the agent
    // gate is disabled) must atomically consume a credit before queueing.
    let creditId: string | null = null;
    if (capEnforced) {
      creditId = sessionId ? await consumeCredit(sessionId, userId) : null;
      if (!creditId) {
        // Exhausted (or a race lost against a concurrent request) — gate on
        // identity: guests re-hit the login gate, signed-in users the agent gate.
        const message = userId ? await getAgentGateMessage() : await getLoginGateMessage();
        return NextResponse.json(
          { gate: userId ? "agent" : "login", message, stage: userId ? 3 : 1 },
          { status: 402 }
        );
      }
    }

    // ── Create initial generation record (status: pending) ────
    // The `model` column is resolved and validated against the allowlist in
    // lib/generation-queue.ts once the job actually runs, and written there.
    const { data: generationRow, error: insertError } = await supabaseAdmin
      .from("generations")
      .insert({
        session_id: sessionId,
        user_id: userId,
        credit_id: creditId,
        product_id: productId || null,
        kiosk_id: kioskId,
        status: "pending",
      })
      .select("id")
      .single();

    if (insertError || !generationRow) {
      console.error("[/api/generate] Failed to insert generation job:", insertError?.message);
      return NextResponse.json(
        { error: "Failed to create generation job." },
        { status: 500 }
      );
    }

    // ── Convert images to base64 for background task ──────────
    const personBuffer = await personImage.arrayBuffer();
    const personBase64 = Buffer.from(personBuffer).toString("base64");

    const productBuffer = await productImage.arrayBuffer();
    const productBase64 = Buffer.from(productBuffer).toString("base64");

    // ── Schedule background processing (survives past this response — see
    //    lib/jobs/runner.ts for why this replaced a bare fire-and-forget call)
    enqueueGenerationJob({
      generationId: generationRow.id,
      sessionId,
      personBase64,
      personType: personImage.type,
      productBase64,
      productType: productImage.type,
      customizationOptionIds,
      // Read here, not in the job: the job runs after this response is sent and
      // has no request of its own to pull the cookie off.
      attribution: readAttributionCookie(request),
      kioskId,
      demo,
    });

    await recordAnalyticsEvent("generate_started", { productId: productId || null }, sessionId, userId);
    syncSessionAttributionAfter(request, sessionId);

    // ── Return job ID immediately ──────────────────────────────
    return NextResponse.json(
      { jobId: generationRow.id, status: "pending" },
      { status: 202 }
    );
  } catch (err: unknown) {
    console.error("[/api/generate] Unexpected error:", err);
    const message =
      err instanceof Error ? err.message : "An unexpected error occurred.";
    return NextResponse.json(
      { error: `Generation submission failed: ${message}` },
      { status: 500 }
    );
  }
}
