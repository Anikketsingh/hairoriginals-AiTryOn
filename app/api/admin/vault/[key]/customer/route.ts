/**
 * GET /api/admin/vault/[key]/customer?generation=<id>
 *
 * The customer behind one vault image: their contact details (name, phone,
 * email, CRM lead, standee) and every photo and look they've produced, newest
 * first, with short-lived signed URLs. Owner-only and password-gated, exactly
 * like the gallery — see lib/vault.ts. How a customer's images are gathered
 * across their account and devices is in lib/vault-customer.ts.
 */

export const runtime = "nodejs"; // node:crypto, via lib/vault.ts
export const dynamic = "force-dynamic";

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { refreshVaultUnlock, requireVaultAccess, VAULT_COOKIE } from "@/lib/vault";
import { fetchVaultCustomer } from "@/lib/vault-customer";
import { signVaultImages } from "@/lib/vault-images";

/** Same lifetime as the gallery's, for the same reason. */
const SIGNED_URL_TTL_SECONDS = 30 * 60;

const generationIdSchema = z.string().uuid();

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ key: string }> }
) {
  const { key } = await params;
  const admin = await requireVaultAccess(key, request.cookies.get(VAULT_COOKIE)?.value);
  if (admin instanceof NextResponse) return admin;

  const parsed = generationIdSchema.safeParse(request.nextUrl.searchParams.get("generation"));
  if (!parsed.success) {
    return NextResponse.json({ error: "A valid generation id is required." }, { status: 400 });
  }

  try {
    const library = await fetchVaultCustomer(parsed.data);
    if (!library) {
      return NextResponse.json({ error: "Image not found." }, { status: 404 });
    }

    const urlById = await signVaultImages(library.images, SIGNED_URL_TTL_SECONDS);

    return refreshVaultUnlock(
      NextResponse.json(
        {
          customer: library.customer,
          tryOns: library.tryOns,
          truncated: library.truncated,
          items: library.images
            .filter((image) => urlById.has(image.id))
            .map((image) => ({
              id: image.id,
              generationId: image.generationId,
              kind: image.kind,
              createdAt: image.createdAt,
              productName: image.productName,
              url: urlById.get(image.id)!,
            })),
        },
        { headers: { "Cache-Control": "no-store" } }
      ),
      admin
    );
  } catch (err) {
    console.error("[vault] customer lookup failed:", err);
    return NextResponse.json({ error: "Failed to load this customer." }, { status: 500 });
  }
}
