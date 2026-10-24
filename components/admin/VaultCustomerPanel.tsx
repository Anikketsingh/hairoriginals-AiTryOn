"use client";

/**
 * components/admin/VaultCustomerPanel.tsx
 *
 * The vault's drill-down, opened by clicking any tile: who the customer behind
 * that image is — name, number, CRM lead, standee — and every other photo and
 * look they've produced, grouped by try-on. Data comes from
 * app/api/admin/vault/[key]/customer (see lib/vault-customer.ts for how one
 * customer's images are gathered across their account and devices).
 *
 * Mounted with `key={generationId}` by VaultGallery, so opening a different
 * customer always starts from a clean loading state.
 */

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Loader2,
  Mail,
  MessageCircle,
  MonitorSmartphone,
  Phone,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";

/** The tile that was clicked — enough to show its image while the rest loads. */
export interface VaultPanelSeed {
  id: string;
  generationId: string;
  kind: "source" | "result";
  createdAt: string;
  url: string;
}

interface CustomerItem extends VaultPanelSeed {
  productName: string | null;
}

interface Customer {
  name: string | null;
  phone: { e164: string; display: string } | null;
  email: string | null;
  registered: boolean;
  lead: { id: string; status: string; source: string; createdAt: string } | null;
  kiosk: { name: string; location: string | null } | null;
}

interface CustomerResponse {
  customer: Customer;
  tryOns: number;
  truncated: boolean;
  items: CustomerItem[];
}

/** leads.source values, as the sales team would say them. */
const SOURCE_LABELS: Record<string, string> = {
  agent_gate: "Agent gate",
  talk_to_expert: "Talk to an expert",
  manual: "Added manually",
  registration: "Sign-up",
  guest_tryon: "Guest try-on",
  kiosk: "Standee",
};

interface TryOnGroup {
  generationId: string;
  createdAt: string;
  productName: string | null;
  images: CustomerItem[];
}

export default function VaultCustomerPanel({
  seed,
  api,
  onClose,
  onLocked,
}: {
  seed: VaultPanelSeed;
  api: (route: string) => string;
  onClose: () => void;
  /** The unlock lapsed while the panel was open. */
  onLocked: () => void;
}) {
  const [data, setData] = useState<CustomerResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [previewId, setPreviewId] = useState(seed.id);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      try {
        const res = await fetch(
          api(`customer?generation=${encodeURIComponent(seed.generationId)}`),
          { signal: controller.signal }
        );
        if (res.status === 401) {
          onLocked();
          return;
        }
        if (!res.ok) {
          setFailed(true);
          return;
        }
        setData((await res.json()) as CustomerResponse);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    load();

    return () => controller.abort();
  }, [api, seed.generationId, onLocked]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // Consecutive items share a generation (photo, then look) — fold each pair
  // into one try-on so the before/after reads as a unit.
  const groups = useMemo(() => {
    const out: TryOnGroup[] = [];
    for (const item of data?.items ?? []) {
      const last = out[out.length - 1];
      if (last?.generationId === item.generationId) {
        last.images.push(item);
      } else {
        out.push({
          generationId: item.generationId,
          createdAt: item.createdAt,
          productName: item.productName,
          images: [item],
        });
      }
    }
    return out;
  }, [data]);

  const preview = data?.items.find((item) => item.id === previewId) ?? seed;
  const previewProduct =
    data?.items.find((item) => item.generationId === preview.generationId)?.productName ?? null;

  const customer = data?.customer;
  const whatsappDigits = customer?.phone?.e164.replace(/\D/g, "") ?? "";
  // Items are newest first, so the ends of the list bound their history.
  const lastTryOn = groups[0]?.createdAt ?? null;
  const firstTryOn = groups[groups.length - 1]?.createdAt ?? null;

  async function copyPhone() {
    if (!customer?.phone) return;
    try {
      await navigator.clipboard.writeText(customer.phone.e164);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be blocked (permissions, insecure origin); the number
      // is on screen to copy by hand.
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Customer details"
        className="flex h-full w-full max-w-2xl flex-col gap-6 overflow-y-auto border-l border-white/10 bg-[#111] p-5 sm:p-6"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-white/60">
            <UserRound className="h-4 w-4 text-amber-400" />
            Customer
          </h2>
          <button
            onClick={onClose}
            autoFocus
            aria-label="Close"
            className="rounded-lg p-2 text-white/60 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* ── Selected image ─────────────────────────────────── */}
        <figure className="flex flex-col gap-2">
          <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-black">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={preview.url}
              alt={preview.kind === "source" ? "Customer photo" : "Generated look"}
              className="mx-auto max-h-[45vh] w-full object-contain"
            />
            <KindBadge kind={preview.kind} />
          </div>
          <figcaption className="flex items-center justify-between gap-3 text-[11px] text-white/50">
            <span className="truncate">
              {new Date(preview.createdAt).toLocaleString()}
              {previewProduct && ` · ${previewProduct}`}
            </span>
            <a
              href={preview.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex shrink-0 items-center gap-1 text-white/60 hover:text-white"
            >
              <ExternalLink className="h-3 w-3" />
              Full size
            </a>
          </figcaption>
        </figure>

        {failed ? (
          <p className="flex items-center gap-2 rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-xs text-red-200">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            Couldn&apos;t load this customer. Close the panel and try again.
          </p>
        ) : !data || !customer ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-white/40">
            <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
            Looking up the customer…
          </div>
        ) : (
          <>
            {/* ── Contact ─────────────────────────────────────── */}
            <section className="flex flex-col gap-4 rounded-2xl border border-white/10 bg-white/[0.03] p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-lg font-bold text-white">
                    {customer.name || (customer.registered ? "No name on account" : "Anonymous guest")}
                  </p>
                  {customer.phone ? (
                    <p className="mt-0.5 text-sm tabular-nums text-white/70">{customer.phone.display}</p>
                  ) : (
                    <p className="mt-0.5 text-xs text-white/40">
                      No phone number captured — they haven&apos;t signed in or shared one.
                    </p>
                  )}
                  {customer.email && (
                    <p className="mt-1 flex items-center gap-1.5 text-xs text-white/50">
                      <Mail className="h-3 w-3" />
                      {customer.email}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      customer.registered
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-white/10 text-white/50"
                    }`}
                  >
                    {customer.registered ? "Registered" : "Guest"}
                  </span>
                  {customer.kiosk && (
                    <span className="rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-sky-300">
                      Standee
                    </span>
                  )}
                </div>
              </div>

              {customer.phone && (
                <div className="flex flex-wrap gap-2">
                  <a
                    href={`tel:${customer.phone.e164}`}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2.5 text-xs font-medium text-white hover:bg-white/15"
                  >
                    <Phone className="h-3.5 w-3.5" /> Call
                  </a>
                  <a
                    href={`https://wa.me/${whatsappDigits}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500/15 px-3 py-2.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25"
                  >
                    <MessageCircle className="h-3.5 w-3.5" /> WhatsApp
                  </a>
                  <button
                    onClick={copyPhone}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-xs font-medium text-white/70 hover:bg-white/10 hover:text-white"
                  >
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? "Copied" : "Copy number"}
                  </button>
                </div>
              )}

              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-3">
                <Fact label="Try-ons" value={data.tryOns.toLocaleString()} />
                <Fact label="Images" value={data.items.length.toLocaleString()} />
                <Fact
                  label="Lead status"
                  value={customer.lead ? customer.lead.status : "No lead yet"}
                  capitalize={!!customer.lead}
                />
                {firstTryOn && (
                  <Fact label="First try-on" value={new Date(firstTryOn).toLocaleDateString()} />
                )}
                {lastTryOn && (
                  <Fact label="Last try-on" value={new Date(lastTryOn).toLocaleDateString()} />
                )}
                {customer.lead && (
                  <Fact
                    label="Came from"
                    value={SOURCE_LABELS[customer.lead.source] ?? customer.lead.source}
                  />
                )}
              </dl>

              {customer.kiosk && (
                <p className="flex items-center gap-1.5 text-[11px] text-white/40">
                  <MonitorSmartphone className="h-3 w-3" />
                  {customer.kiosk.name}
                  {customer.kiosk.location ? ` — ${customer.kiosk.location}` : ""}
                </p>
              )}
            </section>

            {/* ── Every image ─────────────────────────────────── */}
            <section className="flex flex-col gap-3">
              <h3 className="text-[10px] uppercase tracking-wide text-white/40">
                All their images ({data.items.length.toLocaleString()})
              </h3>

              <div className="flex flex-col gap-3">
                {groups.map((group) => (
                  <div
                    key={group.generationId}
                    className="flex flex-col gap-2 rounded-xl border border-white/8 bg-white/[0.02] p-2.5"
                  >
                    <div className="flex items-center justify-between gap-3 px-0.5 text-[11px] text-white/50">
                      <span className="truncate">{/* No product: an uploaded style image, or a since-deleted product. */}
                      {group.productName ?? "Untitled style"}</span>
                      <span className="shrink-0">{new Date(group.createdAt).toLocaleString()}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {group.images.map((item) => (
                        <button
                          key={item.id}
                          onClick={() => setPreviewId(item.id)}
                          aria-label={`Show ${item.kind === "source" ? "customer photo" : "generated look"}`}
                          aria-pressed={item.id === preview.id}
                          className={`relative aspect-square overflow-hidden rounded-lg border bg-white/5 transition-all ${
                            item.id === preview.id
                              ? "border-amber-400 ring-2 ring-amber-400/40"
                              : "border-white/10 hover:border-white/30"
                          }`}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={item.url}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full object-cover"
                          />
                          <KindBadge kind={item.kind} />
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              {data.truncated && (
                <p className="text-[11px] text-white/40">
                  Showing their most recent try-ons only.
                </p>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function KindBadge({ kind }: { kind: "source" | "result" }) {
  return (
    <span
      className={`absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider backdrop-blur-sm ${
        kind === "source" ? "bg-black/60 text-white/70" : "bg-amber-400/80 text-black"
      }`}
    >
      {kind === "source" ? <UserRound className="h-2.5 w-2.5" /> : <Sparkles className="h-2.5 w-2.5" />}
      {kind === "source" ? "Photo" : "Look"}
    </span>
  );
}

function Fact({
  label,
  value,
  capitalize = false,
}: {
  label: string;
  value: string;
  capitalize?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-wide text-white/40">{label}</dt>
      <dd className={`mt-0.5 truncate font-medium text-white/80 ${capitalize ? "capitalize" : ""}`}>
        {value}
      </dd>
    </div>
  );
}
