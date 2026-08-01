/**
 * §12.6 backfill. Loads currently open parcels from the Printify orders API so
 * day one has coverage rather than only parcels that ship after deploy.
 *
 *   PRINTIFY_API_TOKEN=... PRINTIFY_SHOP_ID=815256 \
 *     npx vite-node scripts/backfill.ts --pages 5 > parcels.ndjson
 *
 * Emits one `wrangler kv key put` argument set per line, plus an NDJSON dump on
 * stderr for inspection. It deliberately does not write to KV itself — review
 * the output, then pipe it:
 *
 *   npx vite-node scripts/backfill.ts | sh
 */
import {
  PrintifyClient,
  extractEnrichment,
  extractShipments,
  extractShippedAt,
} from "../src/printify.js";
import type { ParcelRecord } from "../src/types.js";

const token = process.env.PRINTIFY_API_TOKEN;
const shopId = process.env.PRINTIFY_SHOP_ID;
const namespace = process.env.KV_NAMESPACE_ID ?? "<KV_NAMESPACE_ID>";

if (!token || !shopId) {
  console.error("Set PRINTIFY_API_TOKEN and PRINTIFY_SHOP_ID.");
  process.exit(1);
}

const pagesArg = process.argv.indexOf("--pages");
const pages = pagesArg > -1 ? Number(process.argv[pagesArg + 1] ?? "3") : 3;

const client = new PrintifyClient(token);
const now = new Date();
const records: ParcelRecord[] = [];

for (let page = 1; page <= pages; page++) {
  const { data } = await client.listOrders(shopId, page, 50);
  if (!data?.length) break;

  for (const order of data) {
    const shipments = extractShipments(order);
    if (shipments.length === 0) continue;

    const enrichment = extractEnrichment(order);
    const shippedAt = extractShippedAt(order);

    for (const shipment of shipments) {
      // Already delivered and outside the 7-day retention window: nothing to watch.
      if (shipment.deliveredAt) continue;

      records.push({
        tracking_number: shipment.trackingNumber,
        carrier_code: shipment.carrierCode,
        tracking_url: shipment.trackingUrl,
        printify_order_id: order.id,
        shop_id: Number(shopId),
        external_order_id: enrichment.externalOrderId,
        buyer_first_name: enrichment.buyerFirstName,
        skus: enrichment.skus,
        shipped_at: shippedAt,
        est_delivery: null,
        last_scan_at: null,
        last_scan_text: null,
        last_scan_location: null,
        last_status: "unknown",
        provider_ref: null,
        poll_count: 0,
        consecutive_failures: 0,
        // Backfilled parcels are usually already past the stall thresholds. Seed
        // `alerts_sent` with the historical rules so the first cron run does not
        // dump every old parcel at once; only genuinely new failures alert.
        alerts_sent: ["never_scanned", "stalled_72h"],
        state: "open",
        delivered_at: null,
        delete_after: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      });
    }
  }
}

console.error(`# ${records.length} open parcels found`);
for (const record of records) {
  console.error(JSON.stringify(record));
  const value = JSON.stringify(record).replace(/'/g, `'\\''`);
  console.log(
    `wrangler kv key put --namespace-id ${namespace} 'parcel:${record.tracking_number}' '${value}'`,
  );
}
console.error(
  "\n# Review the NDJSON above, then re-run piping stdout to sh.\n" +
    "# Run the first cron with DRY_RUN=true and read the logs before flipping it.",
);
