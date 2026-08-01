import type { NormalizedStatus, TrackingProvider, TrackingSnapshot } from "../types.js";
import { toIso } from "../time.js";

const API_BASE = "https://api.easypost.com/v2";

/**
 * EasyPost tracker status -> NormalizedStatus. One table, no scattered
 * conditionals. §6
 *
 * `available_for_pickup` is deliberately mapped to `in_transit` rather than
 * `exception`: it is often a normal held-at-facility state, and treating it as
 * an exception would page the operator on every pickup notice. If the parcel
 * really is stuck there, the stall rules catch it within 72h.
 */
export const EASYPOST_STATUS_MAP: Record<string, NormalizedStatus> = {
  unknown: "unknown",
  pre_transit: "pre_transit",
  in_transit: "in_transit",
  out_for_delivery: "out_for_delivery",
  delivered: "delivered",
  available_for_pickup: "in_transit",
  return_to_sender: "returned",
  failure: "exception",
  cancelled: "exception",
  error: "unknown",
};

/**
 * Printify carrier code -> EasyPost carrier string. EasyPost auto-detects when
 * the carrier is omitted, but TBA numbers are ambiguous enough that naming
 * `AmazonShipping` explicitly is worth it.
 */
export const CARRIER_MAP: Record<string, string> = {
  AMAZON: "AmazonShipping",
  "AMAZON LOGISTICS": "AmazonShipping",
  "AMAZON SHIPPING": "AmazonShipping",
  AMAZONSHIPPING: "AmazonShipping",
  AMZL: "AmazonShipping",
  USPS: "USPS",
  UPS: "UPS",
  UPSMI: "UPSMailInnovations",
  FEDEX: "FedEx",
  DHL: "DHLExpress",
  DHLGM: "DHLGlobalMail",
  "DHL ECOMMERCE": "DHLeCommerce",
  ONTRAC: "OnTrac",
  LASERSHIP: "LaserShipOnTrac",
  APC: "APC",
  ASENDIA: "AsendiaUsa",
  DPD: "DPD",
  EVRI: "Evri",
  HERMES: "Evri",
  ROYALMAIL: "RoyalMail",
  "ROYAL MAIL": "RoyalMail",
  CANADAPOST: "CanadaPost",
  "CANADA POST": "CanadaPost",
};

export function easypostCarrier(carrierCode: string | null | undefined): string | undefined {
  if (!carrierCode) return undefined;
  return CARRIER_MAP[carrierCode.trim().toUpperCase()];
}

interface EasyPostTrackingDetail {
  datetime?: string;
  message?: string;
  description?: string;
  status?: string;
  tracking_location?: {
    city?: string | null;
    state?: string | null;
    country?: string | null;
    zip?: string | null;
  } | null;
}

interface EasyPostTracker {
  id?: string;
  status?: string;
  status_detail?: string;
  est_delivery_date?: string | null;
  tracking_details?: EasyPostTrackingDetail[];
}

export function formatLocation(detail: EasyPostTrackingDetail | undefined): string | null {
  const loc = detail?.tracking_location;
  if (!loc) return null;
  const parts = [loc.city, loc.state, loc.country].filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * The most recent scan by timestamp. EasyPost returns `tracking_details`
 * oldest-first, but not every carrier feed is well ordered, so sort rather
 * than trust the tail.
 */
export function latestDetail(
  details: EasyPostTrackingDetail[] | undefined,
): EasyPostTrackingDetail | undefined {
  const dated = (details ?? [])
    .map((d) => ({ d, iso: toIso(d.datetime ?? null) }))
    .filter((x): x is { d: EasyPostTrackingDetail; iso: string } => x.iso !== null)
    .sort((a, b) => a.iso.localeCompare(b.iso));
  return dated.at(-1)?.d ?? (details ?? []).at(-1);
}

export function toSnapshot(tracker: EasyPostTracker): TrackingSnapshot {
  const detail = latestDetail(tracker.tracking_details);
  return {
    status: EASYPOST_STATUS_MAP[tracker.status ?? "unknown"] ?? "unknown",
    lastScanAt: toIso(detail?.datetime ?? null),
    lastScanText: detail?.message ?? detail?.description ?? tracker.status_detail ?? null,
    lastScanLocation: formatLocation(detail),
    estDelivery: toIso(tracker.est_delivery_date ?? null),
    providerRef: tracker.id ?? null,
    raw: tracker,
  };
}

export class EasyPostProvider implements TrackingProvider {
  readonly name = "easypost";

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private authHeader(): string {
    return `Basic ${btoa(`${this.apiKey}:`)}`;
  }

  private async call(path: string, init?: RequestInit): Promise<unknown> {
    const res = await this.fetchImpl(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: this.authHeader(),
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`EasyPost ${path} -> ${res.status} ${await res.text().catch(() => "")}`);
    }
    return res.json();
  }

  /** Creating a tracker *is* registration. Trackers are billable, so the id is
   *  returned for the caller to persist and reuse. */
  async register(trackingNumber: string, carrierCode?: string | null): Promise<string | null> {
    const tracker = (await this.call("/trackers", {
      method: "POST",
      body: JSON.stringify({
        tracker: { tracking_code: trackingNumber, carrier: easypostCarrier(carrierCode) },
      }),
    })) as EasyPostTracker;
    return tracker.id ?? null;
  }

  async fetch(trackingNumber: string, providerRef?: string | null): Promise<TrackingSnapshot> {
    if (providerRef) {
      return toSnapshot((await this.call(`/trackers/${providerRef}`)) as EasyPostTracker);
    }
    // No handle yet: look for an existing tracker before creating a new one, so
    // a lost provider_ref does not quietly double-bill.
    const found = (await this.call(
      `/trackers?tracking_code=${encodeURIComponent(trackingNumber)}&page_size=1`,
    )) as { trackers?: EasyPostTracker[] };
    const existing = found.trackers?.[0];
    if (existing) return toSnapshot(existing);

    const created = (await this.call("/trackers", {
      method: "POST",
      body: JSON.stringify({ tracker: { tracking_code: trackingNumber } }),
    })) as EasyPostTracker;
    return toSnapshot(created);
  }
}
