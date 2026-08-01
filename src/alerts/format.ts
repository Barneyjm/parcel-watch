import type { Alert, ParcelRecord, SummaryAlert } from "../types.js";

const SEVERITY_EMOJI: Record<Alert["severity"], string> = {
  high: "🚨",
  medium: "⚠️",
  low: "🧹",
};

/** Fallback carrier deep links for when Printify did not supply a URL. */
const CARRIER_URLS: Record<string, (t: string) => string> = {
  AMAZON: (t) => `https://track.amazon.com/tracking/${t}`,
  AMZL: (t) => `https://track.amazon.com/tracking/${t}`,
  USPS: (t) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${t}`,
  UPS: (t) => `https://www.ups.com/track?tracknum=${t}`,
  FEDEX: (t) => `https://www.fedex.com/fedextrack/?trknbr=${t}`,
  DHL: (t) => `https://www.dhl.com/en/express/tracking.html?AWB=${t}`,
};

export function trackingLink(record: ParcelRecord): string {
  if (record.tracking_url) return record.tracking_url;
  const builder = CARRIER_URLS[(record.carrier_code ?? "").trim().toUpperCase()];
  if (builder) return builder(record.tracking_number);
  return `https://www.google.com/search?q=${encodeURIComponent(record.tracking_number)}`;
}

function days(value: number | null): string {
  if (value === null) return "unknown";
  return `${Math.round(value * 10) / 10}d`;
}

export function orderLabel(record: ParcelRecord): string {
  const order = record.external_order_id ?? `printify:${record.printify_order_id}`;
  return record.buyer_first_name ? `${order} (${record.buyer_first_name})` : order;
}

export function subjectLine(alert: Alert): string {
  return `${SEVERITY_EMOJI[alert.severity]} ${alert.ruleId} — order ${orderLabel(alert.parcel)} — ${alert.parcel.tracking_number}`;
}

/** Everything §8 requires, so the operator can act without a second lookup. */
export function plainTextBody(alert: Alert): string {
  const p = alert.parcel;
  const lines = [
    subjectLine(alert),
    "",
    `Rule:            ${alert.ruleId} (${alert.severity})`,
    `Why:             ${alert.reason}`,
    "",
    `Etsy order:      ${p.external_order_id ?? "unknown"}`,
    `Buyer:           ${p.buyer_first_name ?? "unknown"}`,
    `SKUs:            ${p.skus.length > 0 ? p.skus.join(", ") : "unknown"}`,
    `Tracking:        ${p.tracking_number} (${p.carrier_code ?? "carrier unknown"})`,
    `Carrier page:    ${trackingLink(p)}`,
    "",
    `Shipped:         ${p.shipped_at ?? "unknown"} (${days(alert.daysSinceShip)} ago)`,
    `Last scan:       ${p.last_scan_at ?? "never"} (${days(alert.daysSinceLastScan)} ago)`,
    `Last scan text:  ${p.last_scan_text ?? "none"}`,
    `Last location:   ${p.last_scan_location ?? "unknown"}`,
    `Est. delivery:   ${p.est_delivery ?? "unknown"}`,
    `Status:          ${p.last_status}`,
    "",
    `Do this:         ${alert.suggestedAction}`,
    "",
    `Printify order:  ${p.printify_order_id}`,
  ];
  return lines.join("\n");
}

export function htmlBody(alert: Alert): string {
  const escape = (s: string) =>
    s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string);
  return `<pre style="font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace">${escape(
    plainTextBody(alert),
  )}</pre>`;
}

export function summaryText(summary: SummaryAlert): string {
  const lines = [
    `🚨 parcel-watch: ${summary.suppressed} alerts suppressed in the run at ${summary.runAt}`,
    "",
    "This many alerts at once usually means a provider outage, not that every",
    "parcel failed. Check the tracking provider before acting on any of them.",
    "",
    "First few:",
    ...summary.sample.map(
      (a) => `  - ${a.ruleId} (${a.severity}) ${a.parcel.tracking_number} order ${orderLabel(a.parcel)}`,
    ),
  ];
  return lines.join("\n");
}
