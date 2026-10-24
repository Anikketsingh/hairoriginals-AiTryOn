/**
 * lib/vault-customer.ts
 *
 * The vault's drill-down: from any one image, who the customer behind it is
 * and every image they have produced. Backs app/api/admin/vault/[key]/customer.
 *
 * A generation is owned by a guest `session_id` and, once the customer has
 * signed in, a `user_id`. Signing in links the session to the account
 * (device_sessions.user_id, set by app/api/auth/complete) but does not
 * backfill `user_id` onto the generations made before it. So a registered
 * customer's library is everything under their user id *plus* everything under
 * every session linked to it — matching on either alone would drop their
 * guest-era photos, or the ones taken on their other devices.
 */

import { parsePhoneNumberFromString } from "libphonenumber-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import {
  imagesOfGeneration,
  VAULT_IMAGE_COLUMNS,
  type VaultGenerationRow,
  type VaultImage,
} from "@/lib/vault-images";

/**
 * Generations returned for one customer. Far above any real customer's count —
 * it exists so a pathological owner (a shared demo device, say) can't turn one
 * click into an unbounded signing job.
 */
const MAX_CUSTOMER_GENERATIONS = 200;

export interface VaultCustomer {
  /** Account name, else the name a standee visitor typed. */
  name: string | null;
  /** Account phone, else the number a standee visitor handed over. */
  phone: ContactPhone | null;
  email: string | null;
  /** Has signed in at least once, as opposed to an anonymous guest. */
  registered: boolean;
  /** Their most recent CRM lead, if one was ever opened. */
  lead: { id: string; status: string; source: string; createdAt: string } | null;
  /** The standee the clicked image was taken on, if any. */
  kiosk: { name: string; location: string | null } | null;
}

export interface ContactPhone {
  /** `+<digits>`, for tel: and WhatsApp links. */
  e164: string;
  /** Grouped for reading aloud, e.g. "+91 98765 43210". */
  display: string;
}

export interface VaultCustomerImage extends VaultImage {
  productName: string | null;
}

export interface VaultCustomerLibrary {
  customer: VaultCustomer;
  /** Newest first, each try-on's photo immediately before its look. */
  images: VaultCustomerImage[];
  /** Try-ons that left at least one stored image. */
  tryOns: number;
  /** The customer has more generations than MAX_CUSTOMER_GENERATIONS. */
  truncated: boolean;
}

interface Owner {
  userId: string | null;
  sessionIds: string[];
}

interface LeadRow {
  id: string;
  phone: string | null;
  contact_name: string | null;
  status: string;
  source: string;
  kiosk_id: string | null;
  created_at: string;
}

type CustomerGenerationRow = VaultGenerationRow & {
  products: { name: string | null } | null;
};

/**
 * Supabase Auth stores account phones as bare digits, while standee numbers
 * are stored as E.164 — normalise both so either can be dialled.
 */
function toContactPhone(raw: string | null | undefined): ContactPhone | null {
  const digits = raw?.replace(/\D/g, "");
  if (!digits) return null;
  const e164 = `+${digits}`;
  return { e164, display: parsePhoneNumberFromString(e164)?.formatInternational() ?? e164 };
}

/** The account and every device session that belong to one customer. */
async function resolveOwner(userId: string | null, sessionId: string | null): Promise<Owner> {
  let ownerId = userId;

  if (!ownerId && sessionId) {
    // A guest-era generation — the session may since have been claimed by an
    // account, which is what ties it to the customer's later try-ons.
    const { data, error } = await supabaseAdmin
      .from("device_sessions")
      .select("user_id")
      .eq("id", sessionId)
      .maybeSingle();
    if (error) throw new Error(`Failed to load session: ${error.message}`);
    ownerId = (data?.user_id as string | null) ?? null;
  }

  const sessionIds = new Set<string>(sessionId ? [sessionId] : []);
  if (ownerId) {
    const { data, error } = await supabaseAdmin
      .from("device_sessions")
      .select("id")
      .eq("user_id", ownerId);
    if (error) throw new Error(`Failed to load linked sessions: ${error.message}`);
    data?.forEach((session) => sessionIds.add(session.id as string));
  }

  return { userId: ownerId, sessionIds: [...sessionIds] };
}

/**
 * OR filter matching rows owned by this customer. The ids interpolated here
 * all came out of our own uuid columns, never from the request.
 */
function ownerFilter({ userId, sessionIds }: Owner): string {
  const clauses: string[] = [];
  if (userId) clauses.push(`user_id.eq.${userId}`);
  if (sessionIds.length > 0) clauses.push(`session_id.in.(${sessionIds.join(",")})`);
  return clauses.join(",");
}

/**
 * The customer behind one generation and their whole library, or null when
 * the generation doesn't exist.
 */
export async function fetchVaultCustomer(
  generationId: string
): Promise<VaultCustomerLibrary | null> {
  const { data: generation, error } = await supabaseAdmin
    .from("generations")
    .select("user_id, session_id, kiosk_id")
    .eq("id", generationId)
    .maybeSingle();

  if (error) throw new Error(`Failed to load generation: ${error.message}`);
  if (!generation) return null;

  const owner = await resolveOwner(generation.user_id, generation.session_id);
  // generations_has_owner guarantees at least one of the two ids, so this is
  // never empty in practice; fall back to the one generation rather than
  // sending PostgREST an empty filter.
  const filter = ownerFilter(owner) || `id.eq.${generationId}`;

  const [userResult, leadsResult, generationsResult] = await Promise.all([
    owner.userId
      ? supabaseAdmin
          .from("users")
          .select("name, phone, email")
          .eq("id", owner.userId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabaseAdmin
      .from("leads")
      .select("id, phone, contact_name, status, source, kiosk_id, created_at")
      .or(filter)
      .order("created_at", { ascending: false }),
    supabaseAdmin
      .from("generations")
      .select(`${VAULT_IMAGE_COLUMNS}, products(name)`, { count: "exact" })
      .or(filter)
      .order("created_at", { ascending: false })
      .limit(MAX_CUSTOMER_GENERATIONS),
  ]);

  for (const result of [userResult, leadsResult, generationsResult]) {
    if (result.error) throw new Error(`Failed to load customer: ${result.error.message}`);
  }

  const user = userResult.data as { name: string | null; phone: string | null; email: string | null } | null;
  const leads = (leadsResult.data ?? []) as LeadRow[];
  const rows = (generationsResult.data ?? []) as unknown as CustomerGenerationRow[];

  const kioskId = (generation.kiosk_id as string | null) ?? leads[0]?.kiosk_id ?? null;
  const { data: kiosk } = kioskId
    ? await supabaseAdmin.from("kiosks").select("name, location").eq("id", kioskId).maybeSingle()
    : { data: null };

  // Images are filtered here rather than in the query: rows whose uploads
  // failed simply yield none.
  const images = rows.flatMap((row) =>
    imagesOfGeneration(row, "all").map((image) => ({
      ...image,
      productName: row.products?.name ?? null,
    }))
  );

  return {
    customer: {
      name: user?.name || leads.find((lead) => lead.contact_name)?.contact_name || null,
      phone: toContactPhone(user?.phone || leads.find((lead) => lead.phone)?.phone),
      email: user?.email ?? null,
      registered: user !== null,
      lead: leads[0]
        ? {
            id: leads[0].id,
            status: leads[0].status,
            source: leads[0].source,
            createdAt: leads[0].created_at,
          }
        : null,
      kiosk: kiosk
        ? { name: kiosk.name as string, location: (kiosk.location as string | null) ?? null }
        : null,
    },
    images,
    tryOns: new Set(images.map((image) => image.generationId)).size,
    truncated: (generationsResult.count ?? 0) > rows.length,
  };
}
