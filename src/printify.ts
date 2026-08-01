import { toIso } from "./time.js";

const API_BASE = "https://api.printify.com";

/** The slice of the Printify order object we care about. §5.2 */
export interface PrintifyOrder {
  id: string;
  address_to?: { first_name?: string; last_name?: string };
  line_items?: { metadata?: { sku?: string }; fulfilled_at?: string; status?: string }[];
  metadata?: {
    order_type?: string;
    shop_order_id?: number | string;
    shop_order_label?: string;
    shop_fulfilled_at?: string;
  };
  shipments?: { carrier?: string; number?: string; url?: string; delivered_at?: string }[];
  created_at?: string;
}

export interface OrderEnrichment {
  externalOrderId: string | null;
  buyerFirstName: string | null;
  skus: string[];
}

export class PrintifyClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${API_BASE}${path}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "User-Agent": "parcel-watch/0.1",
      },
    });
    if (!res.ok) {
      throw new Error(`Printify ${path} -> ${res.status} ${await res.text().catch(() => "")}`);
    }
    return (await res.json()) as T;
  }

  getOrder(shopId: number | string, orderId: string): Promise<PrintifyOrder> {
    return this.request<PrintifyOrder>(`/v1/shops/${shopId}/orders/${orderId}.json`);
  }

  /** One page of orders, newest first. Used by the backfill script. §12.6 */
  listOrders(shopId: number | string, page = 1, limit = 50): Promise<{ data: PrintifyOrder[] }> {
    return this.request<{ data: PrintifyOrder[] }>(
      `/v1/shops/${shopId}/orders.json?page=${page}&limit=${limit}`,
    );
  }
}

/**
 * `metadata.shop_order_label` is the storefront's own order number — the Etsy
 * order number for an Etsy-connected shop — which is what the operator needs
 * in the alert. Fall back to `shop_order_id` when the label is absent.
 */
export function extractEnrichment(order: PrintifyOrder): OrderEnrichment {
  const label = order.metadata?.shop_order_label?.trim();
  const id = order.metadata?.shop_order_id;
  const externalOrderId = label || (id !== undefined && id !== null ? String(id) : null);

  const skus = (order.line_items ?? [])
    .map((item) => item.metadata?.sku)
    .filter((sku): sku is string => typeof sku === "string" && sku.length > 0);

  return {
    externalOrderId: externalOrderId || null,
    buyerFirstName: order.address_to?.first_name?.trim() || null,
    skus: [...new Set(skus)],
  };
}

/** Shipment rows off a Printify order, for the backfill. */
export function extractShipments(order: PrintifyOrder) {
  return (order.shipments ?? [])
    .filter((s) => typeof s.number === "string" && s.number.length > 0)
    .map((s) => ({
      trackingNumber: s.number as string,
      carrierCode: s.carrier ?? null,
      trackingUrl: s.url ?? null,
      deliveredAt: toIso(s.delivered_at ?? null),
    }));
}

/**
 * The order object has no top-level ship date, so approximate it from the
 * latest line-item fulfilment, falling back to the shop's fulfilment stamp.
 * Only used by the backfill; live parcels get `shipped_at` off the webhook.
 */
export function extractShippedAt(order: PrintifyOrder): string | null {
  const fulfilled = (order.line_items ?? [])
    .map((item) => toIso(item.fulfilled_at ?? null))
    .filter((iso): iso is string => iso !== null)
    .sort();
  return fulfilled.at(-1) ?? toIso(order.metadata?.shop_fulfilled_at ?? null);
}
