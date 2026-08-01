import type { Env } from "../config.js";
import type { ParcelRecord } from "../types.js";
import { ParcelStore } from "../store.js";
import { PrintifyClient, extractEnrichment } from "../printify.js";
import { addDays, toIso } from "../time.js";
import { SIGNATURE_HEADER, verifySignature } from "./verify.js";

/** Printify event envelope. §5, confirmed against the API reference. */
export interface PrintifyEvent {
  id?: string;
  type?: string;
  created_at?: string;
  resource?: {
    id?: string;
    type?: string;
    data?: {
      shop_id?: number;
      shipped_at?: string;
      delivered_at?: string;
      carrier?: { code?: string; tracking_number?: string; tracking_url?: string };
      skus?: string[];
    } | null;
  };
}

export const SHIPMENT_CREATED = "order:shipment:created";
export const SHIPMENT_DELIVERED = "order:shipment:delivered";

export function newRecord(partial: Partial<ParcelRecord> & { tracking_number: string }, now: Date): ParcelRecord {
  const iso = now.toISOString();
  return {
    carrier_code: null,
    tracking_url: null,
    printify_order_id: "",
    shop_id: null,
    external_order_id: null,
    buyer_first_name: null,
    skus: [],
    shipped_at: null,
    est_delivery: null,
    last_scan_at: null,
    last_scan_text: null,
    last_scan_location: null,
    last_status: "pre_transit",
    provider_ref: null,
    poll_count: 0,
    consecutive_failures: 0,
    alerts_sent: [],
    state: "open",
    delivered_at: null,
    delete_after: null,
    created_at: iso,
    updated_at: iso,
    ...partial,
  };
}

export interface WebhookResult {
  status: number;
  body: string;
  /** Work to finish after the response, via ctx.waitUntil. §5.4 */
  deferred?: () => Promise<void>;
}

/**
 * Ingest one verified event. Returns fast; the Printify API enrichment is
 * handed back as `deferred` so a slow upstream cannot cause a retry storm.
 */
export async function handleEvent(
  event: PrintifyEvent,
  env: Env,
  now: Date,
): Promise<WebhookResult> {
  const store = new ParcelStore(env.PARCELS);
  const data = event.resource?.data ?? {};
  const trackingNumber = data.carrier?.tracking_number?.trim();
  const orderId = event.resource?.id ?? "";

  if (event.type !== SHIPMENT_CREATED && event.type !== SHIPMENT_DELIVERED) {
    return { status: 200, body: `ignored ${event.type ?? "unknown"}` };
  }
  if (!trackingNumber) {
    // Nothing to key on. 200 so Printify does not retry a payload we can never
    // process, but loud in the logs.
    console.warn(`${event.type} without a tracking number; order=${orderId}`);
    return { status: 200, body: "no tracking number" };
  }

  const existing = await store.get(trackingNumber);
  const retention = Number(env.DELIVERED_RETENTION_DAYS ?? "7") || 7;

  if (event.type === SHIPMENT_DELIVERED) {
    const record = newRecord(
      {
        ...(existing ?? {}),
        tracking_number: trackingNumber,
        printify_order_id: orderId || existing?.printify_order_id || "",
        shop_id: data.shop_id ?? existing?.shop_id ?? null,
        carrier_code: data.carrier?.code ?? existing?.carrier_code ?? null,
        tracking_url: data.carrier?.tracking_url ?? existing?.tracking_url ?? null,
        last_status: "delivered",
        state: "delivered",
        delivered_at: toIso(data.delivered_at) ?? now.toISOString(),
        delete_after: addDays(now, retention),
        created_at: existing?.created_at ?? now.toISOString(),
        updated_at: now.toISOString(),
      },
      now,
    );
    await store.put(record);
    return { status: 200, body: "delivered" };
  }

  // order:shipment:created — upsert, never clobbering enrichment we already have.
  const record = newRecord(
    {
      ...(existing ?? {}),
      tracking_number: trackingNumber,
      printify_order_id: orderId || existing?.printify_order_id || "",
      shop_id: data.shop_id ?? existing?.shop_id ?? null,
      carrier_code: data.carrier?.code ?? existing?.carrier_code ?? null,
      tracking_url: data.carrier?.tracking_url ?? existing?.tracking_url ?? null,
      skus: data.skus?.length ? data.skus : (existing?.skus ?? []),
      shipped_at: toIso(data.shipped_at) ?? existing?.shipped_at ?? now.toISOString(),
      // A redelivered create for an already-delivered parcel must not reopen it.
      state: existing?.state === "delivered" ? "delivered" : (existing?.state ?? "open"),
      created_at: existing?.created_at ?? now.toISOString(),
      updated_at: now.toISOString(),
    },
    now,
  );

  await store.put(record);
  if (record.printify_order_id) {
    await store.linkOrder(record.printify_order_id, trackingNumber);
  }

  const needsEnrichment = !record.external_order_id && !!env.PRINTIFY_API_TOKEN && !!record.shop_id;
  if (!needsEnrichment) return { status: 200, body: "accepted" };

  return {
    status: 200,
    body: "accepted",
    deferred: async () => {
      try {
        const client = new PrintifyClient(env.PRINTIFY_API_TOKEN!);
        const order = await client.getOrder(record.shop_id!, record.printify_order_id);
        const enrichment = extractEnrichment(order);
        // Re-read: the poll loop may have written since the response went out.
        const current = (await store.get(trackingNumber)) ?? record;
        await store.put({
          ...current,
          external_order_id: enrichment.externalOrderId ?? current.external_order_id,
          buyer_first_name: enrichment.buyerFirstName ?? current.buyer_first_name,
          skus: current.skus.length > 0 ? current.skus : enrichment.skus,
          updated_at: new Date().toISOString(),
        });
      } catch (err) {
        // Enrichment is a nicety. Losing it must not cost us the parcel record.
        console.error(`enrichment failed for ${trackingNumber}`, err);
      }
    },
  };
}

/** Verify, parse, dispatch. §5 */
export async function handleWebhook(request: Request, env: Env, now: Date): Promise<WebhookResult> {
  const rawBody = await request.text();
  const signature = request.headers.get(SIGNATURE_HEADER);

  if (!(await verifySignature(rawBody, signature, env.PRINTIFY_WEBHOOK_SECRET))) {
    return { status: 401, body: "invalid signature" };
  }

  let event: PrintifyEvent;
  try {
    event = JSON.parse(rawBody) as PrintifyEvent;
  } catch {
    return { status: 400, body: "invalid json" };
  }

  return handleEvent(event, env, now);
}
