/** Normalized vocabulary every tracking provider is mapped onto. §6 */
export type NormalizedStatus =
  | "pre_transit"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "exception"
  | "returned"
  | "unknown";

export type ParcelState = "open" | "alerted" | "delivered" | "closed_stale";

/** KV value at `parcel:{tracking_number}`. §4 */
export interface ParcelRecord {
  tracking_number: string;
  carrier_code: string | null;
  /** Carrier page for the parcel. Printify supplies this on the webhook. */
  tracking_url: string | null;
  printify_order_id: string;
  shop_id: number | null;
  /** The Etsy order number, resolved from the Printify order. */
  external_order_id: string | null;
  buyer_first_name: string | null;
  skus: string[];
  shipped_at: string | null;
  est_delivery: string | null;
  last_scan_at: string | null;
  last_scan_text: string | null;
  last_scan_location: string | null;
  last_status: NormalizedStatus;
  /** Provider-side handle (e.g. an EasyPost tracker id) so we register once. */
  provider_ref: string | null;
  poll_count: number;
  /** Consecutive provider fetch failures. Reset on any success. §9 */
  consecutive_failures: number;
  alerts_sent: string[];
  state: ParcelState;
  delivered_at: string | null;
  /** ISO timestamp after which the record is purged by the poll loop. */
  delete_after: string | null;
  created_at: string;
  updated_at: string;
}

/** Stored alongside the KV value so the poll loop can skip closed parcels
 *  without reading every record body. */
export interface ParcelMeta {
  state: ParcelState;
  delete_after: string | null;
}

export interface TrackingSnapshot {
  status: NormalizedStatus;
  lastScanAt: string | null;
  lastScanText: string | null;
  lastScanLocation: string | null;
  estDelivery: string | null;
  /** Provider handle to reuse on the next poll, if the provider issues one. */
  providerRef?: string | null;
  raw: unknown;
}

export interface TrackingProvider {
  readonly name: string;
  /** Idempotent. Returns a provider handle when the provider issues one. */
  register(trackingNumber: string, carrierCode?: string | null): Promise<string | null>;
  fetch(trackingNumber: string, providerRef?: string | null): Promise<TrackingSnapshot>;
}

export type Severity = "low" | "medium" | "high";

export interface Alert {
  ruleId: string;
  severity: Severity;
  parcel: ParcelRecord;
  /** Human-readable one-liner describing why the rule fired. */
  reason: string;
  suggestedAction: string;
  daysSinceShip: number | null;
  daysSinceLastScan: number | null;
}

export interface SummaryAlert {
  kind: "summary";
  suppressed: number;
  sample: Alert[];
  runAt: string;
}

export interface AlertSink {
  readonly name: string;
  send(alert: Alert): Promise<void>;
  sendSummary(summary: SummaryAlert): Promise<void>;
}
